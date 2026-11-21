//! 蓝图写回存档：把蓝图方块合并进 region 文件的 chunk。
//!
//! NBT 用 `HashMap<String, Value>` 动态树读写（`Value` 实现了 Serialize/Deserialize，
//! 能完整 round-trip chunk 这种含 `LongArray` 的复杂结构）。
//!
//! 写回链路：蓝图方块 → 按 chunk 分组 → 逐个 chunk「读 region → 解 NBT →
//! 合并进 section 调色板 → 序列化 NBT → 写回 region」。风险点在「调色板
//! 重打包」和「跨 chunk 拆分」，都配了单测。

use std::collections::{BTreeMap, HashMap};
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use fastnbt::Value;
use flate2::read::{GzDecoder, ZlibDecoder};
use flate2::write::ZlibEncoder;
use flate2::Compression;
use serde::Serialize;
use xcl_core::{AppError, ErrorCode};

use crate::blueprint::BlueprintBlock;
use crate::saves::safe_save_dir;
use crate::AppState;

/// 从 block state 字符串解析出 (名字, 属性列表)。
/// `minecraft:oak_log[axis=y]` → ("minecraft:oak_log", [("axis", "y")])。
/// 属性按 key 排序，保证同一个 state 的表示稳定（palette 去重依赖）。
fn parse_state(state: &str) -> (String, Vec<(String, String)>) {
    let Some(open) = state.find('[') else {
        return (state.to_string(), Vec::new());
    };
    if !state.ends_with(']') {
        return (state.to_string(), Vec::new());
    }
    let name = state[..open].to_string();
    let mut props: Vec<(String, String)> = state[open + 1..state.len() - 1]
        .split(',')
        .filter(|p| !p.is_empty())
        .filter_map(|p| {
            let (k, v) = p.split_once('=')?;
            Some((k.to_string(), v.to_string()))
        })
        .collect();
    props.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
    (name, props)
}

/// chunk section 的 bits-per-block。palette 只有 1 个（或空）时不写 data 数组。
/// Minecraft 规定 bits 最小 4 —— 注意和 litematic 的最小 2 是两套规范。
pub(crate) fn section_bits(palette_len: usize) -> usize {
    if palette_len <= 1 {
        0
    } else {
        let bits = usize::BITS - (palette_len - 1).leading_zeros();
        (bits as usize).max(4)
    }
}

/// 把 palette 索引打包成 long 数组。
///
/// 位打包必须和 Minecraft `SimpleBitStorage` 一致：每个 long 只放 `floor(64 / bits)`
/// 个值（整数除法），末尾剩下的 bit 浪费、不跨 long 边界；data 长度 =
/// `ceil(volume / floor(64 / bits))`。
///
/// 这里踩过大坑：最初用的是「紧凑跨 long」写法（索引可跨边界），bits=4/8 时
/// 恰好和 MC 一致，但 bits=5/6/7 时 data 长度对不上（如 bits=5 紧凑给 320、
/// MC 要 342），section 解析失败、整个区块加载不出来。按上面的非紧凑口径才是对的。
pub(crate) fn pack_indices(indices: &[u32], bits: usize) -> Vec<i64> {
    if bits == 0 {
        return Vec::new();
    }
    let values_per_long = 64 / bits; // 整数除法，和 MC 一致
    let data_len = indices.len().div_ceil(values_per_long);
    let mut packed = vec![0i64; data_len];
    let mask = (1u64 << bits) - 1;
    for (i, &idx) in indices.iter().enumerate() {
        let long_idx = i / values_per_long;
        let offset = (i % values_per_long) * bits;
        packed[long_idx] |= (((idx as u64) & mask) << offset) as i64;
    }
    packed
}

/// 从 long 数组解出 palette 索引（`pack_indices` 的严格反向，非紧凑）。
fn unpack_indices(packed: &[i64], bits: usize, volume: usize) -> Vec<u32> {
    if bits == 0 {
        return vec![0; volume];
    }
    let values_per_long = 64 / bits;
    let mask = (1u64 << bits) - 1;
    let mut out = vec![0u32; volume];
    for (i, cell) in out.iter_mut().enumerate() {
        let long_idx = i / values_per_long;
        if long_idx >= packed.len() {
            break;
        }
        let offset = (i % values_per_long) * bits;
        *cell = (((packed[long_idx] as u64) >> offset) & mask) as u32;
    }
    out
}

/// 一个 region 文件（`r.X.Z.mca`）的内存表示。每个 chunk 存「解压后的 NBT 字节」，
/// 读时按压缩类型解压，写回时统一用 zlib（Minecraft 默认）压缩。
///
/// 文件布局：8 KiB 头（4096 字节 location table + 4096 字节 timestamp table），
/// 之后是 4 KiB 扇区对齐的 chunk 记录（4 字节长度 + 1 字节压缩类型 + 压缩数据）。
pub(crate) struct McaFile {
    chunks: Vec<Option<Vec<u8>>>,
    region_x: i32,
    region_z: i32,
}

/// chunk (cx, cz) 在 region 内的 local 索引（0..1024）。
fn local_index(cx: i32, cz: i32, rx: i32, rz: i32) -> usize {
    ((cz - rz * 32) * 32 + (cx - rx * 32)) as usize
}

impl McaFile {
    /// 一个空的 region（测试里造存档用）。
    #[cfg(test)]
    pub(crate) fn empty(region_x: i32, region_z: i32) -> Self {
        McaFile {
            chunks: vec![None; 1024],
            region_x,
            region_z,
        }
    }

    pub(crate) fn from_bytes(data: &[u8], rx: i32, rz: i32) -> Result<Self, String> {
        if data.len() < 8192 {
            return Err("region 文件太小".to_string());
        }
        let mut chunks = vec![None; 1024];
        for i in 0..1024usize {
            let off = i * 4;
            let loc_offset = ((data[off] as u32) << 16)
                | ((data[off + 1] as u32) << 8)
                | (data[off + 2] as u32);
            let sector_count = data[off + 3] as u32;
            if loc_offset < 2 || sector_count == 0 {
                continue;
            }
            let byte_offset = (loc_offset as usize) * 4096;
            if byte_offset + 5 > data.len() {
                continue;
            }
            let chunk_len = u32::from_be_bytes([
                data[byte_offset],
                data[byte_offset + 1],
                data[byte_offset + 2],
                data[byte_offset + 3],
            ]) as usize;
            if chunk_len <= 1 {
                continue;
            }
            let compression = data[byte_offset + 4];
            let start = byte_offset + 5;
            let end = start + chunk_len - 1;
            if end > data.len() {
                continue;
            }
            // 单个 chunk 坏掉不毁整个 region，跳过即可。
            if let Ok(nbt) = decompress_chunk(&data[start..end], compression) {
                chunks[i] = Some(nbt);
            }
        }
        Ok(McaFile {
            chunks,
            region_x: rx,
            region_z: rz,
        })
    }

    pub(crate) fn to_bytes(&self) -> Vec<u8> {
        let mut location_table = vec![0u8; 4096];
        let timestamp_table = vec![0u8; 4096];
        let mut data_sectors = Vec::new();
        let mut current_sector = 2u32; // 前两个扇区是头

        for (i, chunk) in self.chunks.iter().enumerate() {
            let Some(nbt) = chunk else { continue };
            let compressed = zlib_compress(nbt);
            let payload_len = compressed.len() + 1; // +1 压缩类型字节
            let total_len = 4 + payload_len;
            let sector_count = ((total_len + 4095) / 4096) as u32;

            location_table[i * 4] = (current_sector >> 16) as u8;
            location_table[i * 4 + 1] = (current_sector >> 8) as u8;
            location_table[i * 4 + 2] = current_sector as u8;
            location_table[i * 4 + 3] = sector_count as u8;

            let mut sector = Vec::with_capacity((sector_count as usize) * 4096);
            sector.extend_from_slice(&(payload_len as u32).to_be_bytes());
            sector.push(2); // zlib
            sector.extend_from_slice(&compressed);
            sector.resize((sector_count as usize) * 4096, 0);
            data_sectors.extend_from_slice(&sector);
            current_sector += sector_count;
        }

        let mut result = Vec::with_capacity(8192 + data_sectors.len());
        result.extend_from_slice(&location_table);
        result.extend_from_slice(&timestamp_table);
        result.extend_from_slice(&data_sectors);
        result
    }

    pub(crate) fn get_chunk(&self, cx: i32, cz: i32) -> Option<&[u8]> {
        let local = local_index(cx, cz, self.region_x, self.region_z);
        self.chunks.get(local)?.as_deref()
    }

    pub(crate) fn set_chunk(&mut self, cx: i32, cz: i32, nbt: Vec<u8>) {
        let local = local_index(cx, cz, self.region_x, self.region_z);
        if local < self.chunks.len() {
            self.chunks[local] = Some(nbt);
        }
    }
}

fn decompress_chunk(data: &[u8], compression: u8) -> Result<Vec<u8>, String> {
    match compression {
        1 => {
            // gzip
            let mut d = GzDecoder::new(data);
            let mut out = Vec::new();
            d.read_to_end(&mut out).map_err(|e| e.to_string())?;
            Ok(out)
        }
        2 => {
            // zlib
            let mut d = ZlibDecoder::new(data);
            let mut out = Vec::new();
            d.read_to_end(&mut out).map_err(|e| e.to_string())?;
            Ok(out)
        }
        3 => Ok(data.to_vec()), // 未压缩
        _ => Err(format!("不支持的压缩类型 {compression}")),
    }
}

fn zlib_compress(data: &[u8]) -> Vec<u8> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::default());
    encoder.write_all(data).expect("写 zlib 不会失败");
    encoder.finish().expect("zlib 完成不会失败")
}

/// 方块状态（name + 有序属性）。属性排序，保证同一状态表示稳定（palette 去重）。
#[derive(PartialEq, Eq, Clone, Debug)]
pub(crate) struct BlockState {
    name: String,
    props: Vec<(String, String)>,
}

impl BlockState {
    pub(crate) fn from_str(s: &str) -> Self {
        let (name, props) = parse_state(s);
        BlockState { name, props }
    }

    /// 名字非空就算合法（真正的合法性由游戏判定，这里只挡空串 / 只有属性的输入）。
    pub(crate) fn is_valid(&self) -> bool {
        !self.name.is_empty()
    }

    /// 反方向：还原成 `minecraft:oak_log[axis=y]` 这种 state 字符串。
    /// 属性已按 key 排序，所以同一个 state 出来的字符串稳定。
    pub(crate) fn as_state_string(&self) -> String {
        if self.props.is_empty() {
            return self.name.clone();
        }
        let joined = self
            .props
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join(",");
        format!("{}[{joined}]", self.name)
    }

    /// 方块名（不含属性），供空气判断 / 分类上色用。
    pub(crate) fn name(&self) -> &str {
        &self.name
    }

    /// 从 chunk palette 里的 compound 解析。字段名兼容 `Name`/`id`、`Properties`/`properties`。
    fn from_nbt(c: &HashMap<String, Value>) -> Self {
        let name = c
            .get("Name")
            .or_else(|| c.get("id"))
            .and_then(|v| match v {
                Value::String(s) => Some(s.clone()),
                _ => None,
            })
            .unwrap_or_default();
        let mut props = Vec::new();
        if let Some(Value::Compound(map)) = c.get("Properties").or_else(|| c.get("properties")) {
            for (k, v) in map {
                if let Value::String(s) = v {
                    props.push((k.clone(), s.clone()));
                }
            }
        }
        props.sort_by(|a, b| a.0.cmp(&b.0).then(a.1.cmp(&b.1)));
        BlockState { name, props }
    }

    /// 转成 chunk palette 的 compound。26.3（data version ≥ 5006）用 `id`/`properties`，
    /// 之前用 `Name`/`Properties`（Mojang `BlockStateFieldNamesFix`）。
    fn to_nbt(&self, data_version: i32) -> HashMap<String, Value> {
        let (name_key, props_key) = if data_version >= 5006 {
            ("id", "properties")
        } else {
            ("Name", "Properties")
        };
        let mut c = HashMap::new();
        c.insert(name_key.to_string(), Value::String(self.name.clone()));
        if !self.props.is_empty() {
            let mut props = HashMap::new();
            for (k, v) in &self.props {
                props.insert(k.clone(), Value::String(v.clone()));
            }
            c.insert(props_key.to_string(), Value::Compound(props));
        }
        c
    }
}

/// 读 section 的 palette（List<Compound>）成内部 `BlockState` 列表。
pub(crate) fn read_palette(section: &HashMap<String, Value>) -> Result<Vec<BlockState>, String> {
    let palette = section
        .get("block_states")
        .and_then(|v| match v {
            Value::Compound(c) => c.get("palette"),
            _ => None,
        })
        .and_then(|v| match v {
            Value::List(l) => Some(l),
            _ => None,
        })
        .ok_or_else(|| "section 缺 block_states.palette".to_string())?;

    let mut out = Vec::with_capacity(palette.len());
    for entry in palette {
        if let Value::Compound(c) = entry {
            out.push(BlockState::from_nbt(c));
        }
    }
    Ok(out)
}

/// 读 section 的 4096 个 palette 索引。palette 只有 1 个（或 data 缺失）时全 0。
pub(crate) fn read_indices(section: &HashMap<String, Value>, palette_len: usize) -> Vec<u32> {
    if palette_len <= 1 {
        return vec![0; 4096];
    }
    let data = section
        .get("block_states")
        .and_then(|v| match v {
            Value::Compound(c) => c.get("data"),
            _ => None,
        })
        .and_then(|v| match v {
            Value::LongArray(l) => Some(l.as_ref().to_vec()),
            _ => None,
        });
    match data {
        Some(data) => unpack_indices(&data, section_bits(palette_len), 4096),
        None => vec![0; 4096],
    }
}

/// 空气类方块（地表计算时跳过）。
pub(crate) fn is_air(name: &str) -> bool {
    matches!(
        name,
        "minecraft:air" | "minecraft:cave_air" | "minecraft:void_air"
    )
}

/// 一个 chunk 的 16×16 高度表：每列最高非空气方块的 Y（空列为 `None`）。
/// 索引 = `lz * 16 + lx`。扫描所有 section 逐列取最高，不依赖 Heightmaps
/// （我们写回后没重算它，读它可能不准）。
pub(crate) fn chunk_heights(chunk: &HashMap<String, Value>) -> [Option<i32>; 256] {
    let mut heights = [None; 256];
    let Some(Value::List(sections)) = chunk.get("sections") else {
        return heights;
    };
    for section in sections {
        let Value::Compound(sec) = section else { continue };
        let Some(Value::Byte(section_y)) = sec.get("Y") else { continue };
        let Ok(palette) = read_palette(sec) else { continue };
        let indices = read_indices(sec, palette.len());
        let base_y = (*section_y as i32) * 16;
        for (i, &idx) in indices.iter().enumerate() {
            let Some(state) = palette.get(idx as usize) else { continue };
            if is_air(&state.name) {
                continue;
            }
            let ly = (i / 256) as i32;
            let lz = (i % 256) / 16;
            let lx = i % 16;
            let y = base_y + ly;
            let col = lz * 16 + lx;
            if heights[col].map_or(true, |h| y > h) {
                heights[col] = Some(y);
            }
        }
    }
    heights
}

/// 把 palette + 索引写回 section 的 `block_states`。palette > 1 才写 data 数组。
pub(crate) fn write_block_states(
    section: &mut HashMap<String, Value>,
    palette: &[BlockState],
    indices: &[u32],
    data_version: i32,
) {
    let palette_nbt: Vec<Value> = palette
        .iter()
        .map(|s| Value::Compound(s.to_nbt(data_version)))
        .collect();
    let mut bs = HashMap::new();
    bs.insert("palette".to_string(), Value::List(palette_nbt));
    if palette.len() > 1 {
        let bits = section_bits(palette.len());
        bs.insert(
            "data".to_string(),
            Value::LongArray(fastnbt::LongArray::new(pack_indices(indices, bits))),
        );
    }
    section.insert("block_states".to_string(), Value::Compound(bs));
}

/// 找（或创建）Y 层的 section，返回可变引用。
pub(crate) fn find_or_create_section(
    sections: &mut Vec<Value>,
    y: i8,
    data_version: i32,
) -> &mut HashMap<String, Value> {
    // 先按索引找，避免 iter_mut 的借用和后面的 push 冲突。
    let found = sections.iter().enumerate().find_map(|(i, s)| {
        if let Value::Compound(c) = s {
            if matches!(c.get("Y"), Some(Value::Byte(ey)) if *ey == y) {
                return Some(i);
            }
        }
        None
    });
    if let Some(i) = found {
        if let Value::Compound(c) = &mut sections[i] {
            return c;
        }
        unreachable!("命中索引的 section 一定是 Compound");
    }

    // 新建 section：先放一个 air 调色板，缺 biomes（罕见边缘，保守版接受）。
    let air = BlockState::from_str("minecraft:air");
    let mut bs = HashMap::new();
    bs.insert(
        "palette".to_string(),
        Value::List(vec![Value::Compound(air.to_nbt(data_version))]),
    );
    let mut c = HashMap::new();
    c.insert("Y".to_string(), Value::Byte(y));
    c.insert("block_states".to_string(), Value::Compound(bs));
    sections.push(Value::Compound(c));
    match sections.last_mut() {
        Some(Value::Compound(c)) => c,
        _ => unreachable!("刚 push 的 section 一定是 Compound"),
    }
}

/// 把一组同 section 的方块合并进去，每个 section 只解包/打包一次。
fn set_blocks_in_section(
    section: &mut HashMap<String, Value>,
    blocks: &[(u8, u8, u8, BlockState)],
    data_version: i32,
) -> Result<(), String> {
    let mut palette = read_palette(section)?;
    let mut indices = read_indices(section, palette.len());

    for (lx, ly, lz, state) in blocks {
        let idx = match palette.iter().position(|s| s == state) {
            Some(i) => i,
            None => {
                palette.push(state.clone());
                palette.len() - 1
            }
        };
        let flat = (*ly as usize) * 256 + (*lz as usize) * 16 + (*lx as usize);
        indices[flat] = idx as u32;
    }

    write_block_states(section, &palette, &indices, data_version);
    Ok(())
}

/// 把蓝图方块合并进一个 chunk 的 NBT 树。`blocks` 是世界坐标 + state 字符串。
/// 返回实际写入的方块数。合并后把 `isLightOn` 置 0，让 MC 加载时重算光照。
fn merge_into_chunk(
    chunk: &mut HashMap<String, Value>,
    blocks: &[(i32, i32, i32, String)],
    chunk_x: i32,
    chunk_z: i32,
) -> Result<usize, String> {
    let data_version = match chunk.get("DataVersion") {
        Some(Value::Int(v)) => *v,
        _ => return Err("chunk 缺 DataVersion".to_string()),
    };

    // 按 section 分组，每组只合并一次。
    let mut by_section: HashMap<i8, Vec<(u8, u8, u8, BlockState)>> = HashMap::new();
    let mut count = 0usize;
    for (wx, wy, wz, state) in blocks {
        let lx = wx - chunk_x * 16;
        let lz = wz - chunk_z * 16;
        if !(0..16).contains(&lx) || !(0..16).contains(&lz) {
            continue;
        }
        let section_y = wy.div_euclid(16) as i8;
        let ly = (wy - (section_y as i32) * 16) as u8;
        by_section
            .entry(section_y)
            .or_default()
            .push((lx as u8, ly, lz as u8, BlockState::from_str(state)));
        count += 1;
    }
    if count == 0 {
        return Ok(0);
    }

    let sections = match chunk.get_mut("sections") {
        Some(Value::List(list)) => list,
        _ => return Err("chunk 缺 sections".to_string()),
    };

    for (y, section_blocks) in by_section {
        let section = find_or_create_section(sections, y, data_version);
        set_blocks_in_section(section, &section_blocks, data_version)?;
    }

    chunk.insert("isLightOn".to_string(), Value::Byte(0));
    Ok(count)
}

/// 写回结果，返回给前端展示。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PasteStats {
    pub blocks_written: usize,
    pub chunks_written: usize,
    /// 写前自动备份；自动备份关闭时为 None。
    pub backup_id: Option<String>,
}

/// 维度对应的 region 目录。逻辑和 `map.rs::region_dir` 一致：
/// 旧布局（1.21.5 前）是 `<world>/region`，1.21.6+ 是 `dimensions/<ns>/<name>/region`。
pub(crate) fn region_dir_for(world_dir: &Path, dimension: &str) -> PathBuf {
    let legacy = world_dir.join("region");
    if legacy.is_dir() {
        return legacy;
    }
    world_dir
        .join("dimensions")
        .join(dimension.replace(':', "/"))
        .join("region")
}

/// 读某个 chunk 范围（闭区间）里的最高地表 Y。按 region 分组，每个文件只读一次。
/// 读不到（region 缺失 / chunk 未生成）就跳过；全空返回 `None`。
fn max_ground_in_range(
    region_root: &Path,
    cx0: i32,
    cz0: i32,
    cx1: i32,
    cz1: i32,
) -> Option<i32> {
    let mut by_region: BTreeMap<(i32, i32), Vec<(i32, i32)>> = BTreeMap::new();
    for cz in cz0..=cz1 {
        for cx in cx0..=cx1 {
            by_region
                .entry((cx.div_euclid(32), cz.div_euclid(32)))
                .or_default()
                .push((cx, cz));
        }
    }
    let mut max: Option<i32> = None;
    for ((rx, rz), chunks) in by_region {
        let path = region_root.join(format!("r.{rx}.{rz}.mca"));
        let Ok(bytes) = fs::read(&path) else { continue };
        let Ok(mca) = McaFile::from_bytes(&bytes, rx, rz) else { continue };
        for (cx, cz) in chunks {
            if let Some(nbt) = mca.get_chunk(cx, cz) {
                if let Ok(chunk) = fastnbt::from_bytes::<HashMap<String, Value>>(nbt) {
                    for h in chunk_heights(&chunk).into_iter().flatten() {
                        max = Some(max.map_or(h, |m: i32| m.max(h)));
                    }
                }
            }
        }
    }
    max
}

impl AppState {
    /// 读某个 chunk 的 16×16 高度表（每列最高非空气方块 Y，空列 None）。
    /// 索引 = `lz * 16 + lx`。供地图悬停显示 Y、以及贴地计算用。
    pub fn map_heights(
        &self,
        version_id: &str,
        folder_name: &str,
        dimension: &str,
        chunk_x: i32,
        chunk_z: i32,
    ) -> Result<Vec<Option<i32>>, AppError> {
        let config = self.config();
        let resolution = crate::isolation::resolution_for(&self.layout, &config, version_id)?;
        let saves_dir = resolution.game_dir.join("saves");
        let world_dir = safe_save_dir(&saves_dir, folder_name)?;
        if !world_dir.is_dir() {
            return Err(AppError::not_found(
                "存档不存在",
                format!("找不到存档目录 {folder_name}"),
            ));
        }
        let region_root = region_dir_for(&world_dir, dimension);
        let rx = chunk_x.div_euclid(32);
        let rz = chunk_z.div_euclid(32);
        let path = region_root.join(format!("r.{rx}.{rz}.mca"));
        // 没这个 region 文件 / 没这个 chunk：全空，不报错（前沿地区）。
        let Ok(bytes) = fs::read(&path) else {
            return Ok(vec![None; 256]);
        };
        let mca = McaFile::from_bytes(&bytes, rx, rz)
            .map_err(|err| AppError::new(ErrorCode::Parse, "解析区域文件失败", err))?;
        let Some(nbt) = mca.get_chunk(chunk_x, chunk_z) else {
            return Ok(vec![None; 256]);
        };
        let chunk: HashMap<String, Value> = fastnbt::from_bytes(nbt)
            .map_err(|err| AppError::new(ErrorCode::Parse, "解析区块失败", err.to_string()))?;
        Ok(chunk_heights(&chunk).to_vec())
    }

    /// 把蓝图方块写回存档的 region 文件。
    ///
    /// `anchor` 是蓝图最小角对应的世界坐标，`blocks` 是蓝图内坐标 + state。
    /// 写前备份受影响的 region 文件；游戏运行中拒绝；只写已有 chunk（保守版），
    /// 蓝图落到未生成区域会整体拒绝、不写一半。
    pub fn paste_blocks(
        &self,
        version_id: &str,
        folder_name: &str,
        dimension: &str,
        anchor_x: i32,
        anchor_y: Option<i32>,
        anchor_z: i32,
        blocks: &[BlueprintBlock],
    ) -> Result<PasteStats, AppError> {
        if self.launches.active_for(version_id) {
            return Err(AppError::new(
                ErrorCode::Validation,
                "游戏运行中不能写存档",
                "写回会改动 region 文件，游戏运行时写入可能损坏存档",
            )
            .with_hint("先关闭正在运行的游戏，再回来粘贴"));
        }
        if blocks.is_empty() {
            return Err(AppError::validation("蓝图没有方块", "没有可写的内容"));
        }

        let config = self.config();
        let resolution = crate::isolation::resolution_for(&self.layout, &config, version_id)?;
        let saves_dir = resolution.game_dir.join("saves");
        let world_dir = safe_save_dir(&saves_dir, folder_name)?;
        if !world_dir.is_dir() {
            return Err(AppError::not_found(
                "存档不存在",
                format!("找不到存档目录 {folder_name}"),
            ));
        }
        let region_root = region_dir_for(&world_dir, dimension);
        if !region_root.is_dir() {
            return Err(AppError::not_found(
                "没有可写的区域",
                format!("{folder_name} 的 {dimension} 维度还没有 region 数据"),
            ));
        }

        // 蓝图最小角。
        let (min_x, min_y, min_z) = blocks.iter().fold(
            (i32::MAX, i32::MAX, i32::MAX),
            |(mx, my, mz), b| (mx.min(b.x), my.min(b.y), mz.min(b.z)),
        );
        let max_x = blocks.iter().map(|b| b.x).max().unwrap_or(min_x);
        let max_z = blocks.iter().map(|b| b.z).max().unwrap_or(min_z);

        // 高度：Some(y) 手动；None 贴地（读蓝图覆盖范围最高地表 + 1，宁悬勿埋）。
        let anchor_y = match anchor_y {
            Some(y) => y,
            None => {
                let cx0 = anchor_x.div_euclid(16);
                let cx1 = (anchor_x + (max_x - min_x)).div_euclid(16);
                let cz0 = anchor_z.div_euclid(16);
                let cz1 = (anchor_z + (max_z - min_z)).div_euclid(16);
                let ground = max_ground_in_range(&region_root, cx0, cz0, cx1, cz1);
                ground.map_or(64, |g| g + 1)
            }
        };

        let mut by_chunk: BTreeMap<(i32, i32), Vec<(i32, i32, i32, String)>> = BTreeMap::new();
        for b in blocks {
            let wx = anchor_x + (b.x - min_x);
            let wy = anchor_y + (b.y - min_y);
            let wz = anchor_z + (b.z - min_z);
            by_chunk
                .entry((wx.div_euclid(16), wz.div_euclid(16)))
                .or_default()
                .push((wx, wy, wz, b.state.clone()));
        }

        let mut by_region: BTreeMap<(i32, i32), Vec<(i32, i32)>> = BTreeMap::new();
        for (cx, cz) in by_chunk.keys() {
            by_region
                .entry((cx.div_euclid(32), cz.div_euclid(32)))
                .or_default()
                .push((*cx, *cz));
        }

        // 先整体检查：所有受影响的 chunk 都必须在 region 文件里（不创建新 chunk）。
        let mut missing: Vec<(i32, i32)> = Vec::new();
        for ((rx, rz), chunks) in &by_region {
            let path = region_root.join(format!("r.{rx}.{rz}.mca"));
            let Ok(bytes) = fs::read(&path) else {
                missing.extend(chunks.iter().copied());
                continue;
            };
            let Ok(mca) = McaFile::from_bytes(&bytes, *rx, *rz) else {
                return Err(AppError::new(
                    ErrorCode::Parse,
                    "读区域文件失败",
                    format!("r.{rx}.{rz}.mca 解析失败"),
                ));
            };
            for (cx, cz) in chunks {
                if mca.get_chunk(*cx, *cz).is_none() {
                    missing.push((*cx, *cz));
                }
            }
        }
        if !missing.is_empty() {
            missing.sort();
            let sample: Vec<String> = missing
                .iter()
                .take(5)
                .map(|(cx, cz)| format!("({cx}, {cz})"))
                .collect();
            return Err(AppError::new(
                ErrorCode::Validation,
                "蓝图落到了未生成的区域",
                format!("有 {} 个区块还没生成，无法写入", missing.len()),
            )
            .with_hint(format!(
                "把蓝图拖到已经探索过的区域再试。缺失区块示例：{}",
                sample.join("、")
            )));
        }

        // 写前一次性备份所有会改到的 region，任何一份备份失败都不写。
        let mut backup_files = Vec::with_capacity(by_region.len());
        for (rx, rz) in by_region.keys() {
            let path = region_root.join(format!("r.{rx}.{rz}.mca"));
            let rel = path
                .strip_prefix(&world_dir)
                .map_err(|_| AppError::validation("备份路径无效", path.display().to_string()))?
                .to_string_lossy()
                .replace('\\', "/");
            backup_files.push((rel, path));
        }
        let backup = self.backup_before_write(
            version_id,
            folder_name,
            &world_dir,
            backup_files,
            crate::backups::BackupReason::Paste,
        )?;

        let mut blocks_written = 0usize;
        let mut chunks_written = 0usize;
        for ((rx, rz), chunks) in &by_region {
            let path = region_root.join(format!("r.{rx}.{rz}.mca"));
            let bytes = fs::read(&path).map_err(|err| AppError::io(&err, "读区域文件失败"))?;

            let mut mca = McaFile::from_bytes(&bytes, *rx, *rz)
                .map_err(|err| AppError::new(ErrorCode::Parse, "解析区域文件失败", err))?;

            let mut dirty = false;
            for (cx, cz) in chunks {
                let Some(nbt_bytes) = mca.get_chunk(*cx, *cz).map(|s| s.to_vec()) else {
                    continue;
                };
                let Some(blocks_for_chunk) = by_chunk.get(&(*cx, *cz)) else {
                    continue;
                };
                let mut chunk: HashMap<String, Value> = fastnbt::from_bytes(&nbt_bytes)
                    .map_err(|err| AppError::new(ErrorCode::Parse, "解析区块失败", err.to_string()))?;
                let n = merge_into_chunk(&mut chunk, blocks_for_chunk, *cx, *cz)
                    .map_err(|err| AppError::new(ErrorCode::Parse, "合并方块失败", err))?;
                let new_nbt = fastnbt::to_bytes(&chunk)
                    .map_err(|err| AppError::new(ErrorCode::Parse, "序列化区块失败", err.to_string()))?;
                mca.set_chunk(*cx, *cz, new_nbt);
                blocks_written += n;
                chunks_written += 1;
                dirty = true;
            }

            if dirty {
                // 临时文件 + rename，避免写一半损坏 region。
                let out = mca.to_bytes();
                let tmp = PathBuf::from(format!("{}.tmp", path.display()));
                fs::write(&tmp, &out).map_err(|err| AppError::io(&err, "写区域文件失败"))?;
                fs::rename(&tmp, &path).map_err(|err| AppError::io(&err, "替换区域文件失败"))?;
            }
        }

        // 地图页复用着 WorldMap（内部有 chunk LRU），不清掉会继续渲染旧地形。
        self.invalidate_map_cache();

        Ok(PasteStats {
            blocks_written,
            chunks_written,
            backup_id: backup.map(|result| result.id),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_plain_and_property_states() {
        assert_eq!(parse_state("minecraft:stone"), ("minecraft:stone".to_string(), vec![]));
        assert_eq!(
            parse_state("minecraft:oak_log[axis=y]"),
            ("minecraft:oak_log".to_string(), vec![("axis".to_string(), "y".to_string())])
        );
        // 属性要按 key 排序，多属性、乱序输入也稳定。
        let (name, props) = parse_state("minecraft:redstone_wire[power=0,east=side]");
        assert_eq!(name, "minecraft:redstone_wire");
        assert_eq!(
            props,
            vec![
                ("east".to_string(), "side".to_string()),
                ("power".to_string(), "0".to_string()),
            ]
        );
    }

    #[test]
    fn section_bits_minimum_is_four() {
        assert_eq!(section_bits(0), 0);
        assert_eq!(section_bits(1), 0);
        assert_eq!(section_bits(2), 4);
        assert_eq!(section_bits(16), 4);
        assert_eq!(section_bits(17), 5);
        assert_eq!(section_bits(20), 5);
        assert_eq!(section_bits(256), 8);
    }

    #[test]
    fn pack_unpack_round_trips_all_bit_widths() {
        for bits in [2usize, 4, 5, 7, 8, 12, 16] {
            let volume = 4096usize;
            // 索引必须落在 bits 能表示的范围（palette 索引 < 2^bits）。
            let range = 1usize << bits;
            let indices: Vec<u32> = (0..volume).map(|i| (i * 7 % range) as u32).collect();
            let packed = pack_indices(&indices, bits);
            // 长度必须非紧凑：ceil(volume / floor(64/bits))，见 MC SimpleBitStorage。
            assert_eq!(packed.len(), volume.div_ceil(64 / bits), "bits={bits}");
            let back = unpack_indices(&packed, bits, volume);
            assert_eq!(indices, back, "bits={bits} round-trip");
        }
    }

    /// 锁死「data 长度必须等于 MC `SimpleBitStorage` 期望」——这是当初存档加载
    /// 失败的根因（bits=5 紧凑写法给 320、MC 要 342）。任何改动若让这组数字
    /// 变了，就是又退回了错误格式。
    #[test]
    fn packed_length_matches_minecraft_bit_storage() {
        for (bits, expected) in [(4usize, 256usize), (5, 342), (6, 410), (7, 456), (8, 512)] {
            let indices = vec![0u32; 4096];
            assert_eq!(
                pack_indices(&indices, bits).len(),
                expected,
                "bits={bits}：MC 的 SimpleBitStorage 期望 {expected} 个 long"
            );
        }
    }

    #[test]
    fn fastnbt_round_trips_chunk_with_long_array() {
        // 构造一个含 sections + palette + LongArray 的最小 chunk，验证
        // NBT 的 Value 树能完整 to_bytes → from_bytes。
        let mut root: HashMap<String, Value> = HashMap::new();
        root.insert("DataVersion".to_string(), Value::Int(3465));
        root.insert("xPos".to_string(), Value::Int(0));
        root.insert("zPos".to_string(), Value::Int(0));
        root.insert("Status".to_string(), Value::String("minecraft:full".to_string()));
        root.insert("isLightOn".to_string(), Value::Byte(0));

        let mut stone = HashMap::new();
        stone.insert("Name".to_string(), Value::String("minecraft:stone".to_string()));
        let mut dirt = HashMap::new();
        dirt.insert("Name".to_string(), Value::String("minecraft:dirt".to_string()));

        let mut bs = HashMap::new();
        bs.insert(
            "palette".to_string(),
            Value::List(vec![Value::Compound(stone), Value::Compound(dirt)]),
        );
        bs.insert(
            "data".to_string(),
            Value::LongArray(fastnbt::LongArray::new(vec![0b0100, 0b1001, -1])),
        );

        let mut section = HashMap::new();
        section.insert("Y".to_string(), Value::Byte(0));
        section.insert("block_states".to_string(), Value::Compound(bs));
        root.insert(
            "sections".to_string(),
            Value::List(vec![Value::Compound(section)]),
        );

        let bytes = fastnbt::to_bytes(&root).expect("序列化");
        let back: HashMap<String, Value> = fastnbt::from_bytes(&bytes).expect("反序列化");

        assert_eq!(back.get("DataVersion"), Some(&Value::Int(3465)));
        let Value::List(sections) = &back["sections"] else {
            panic!("sections 应该是 List");
        };
        let Value::Compound(section) = &sections[0] else {
            panic!("section 应该是 Compound");
        };
        let Value::Compound(bs) = &section["block_states"] else {
            panic!("block_states 应该是 Compound");
        };
        let Value::LongArray(data) = &bs["data"] else {
            panic!("data 应该是 LongArray");
        };
        assert_eq!(data.as_ref(), &[0b0100, 0b1001, -1]);
    }

    #[test]
    fn mca_round_trips_chunks() {
        let mut mca = McaFile {
            chunks: vec![None; 1024],
            region_x: 0,
            region_z: 0,
        };
        mca.set_chunk(0, 0, b"chunk 0 0".to_vec());
        mca.set_chunk(31, 31, b"chunk 31 31".to_vec());
        mca.set_chunk(3, 5, vec![1, 2, 3, 4, 5]);

        let bytes = mca.to_bytes();
        let back = McaFile::from_bytes(&bytes, 0, 0).expect("round-trip 解析");

        assert_eq!(back.get_chunk(0, 0), Some(&b"chunk 0 0"[..]));
        assert_eq!(back.get_chunk(31, 31), Some(&b"chunk 31 31"[..]));
        assert_eq!(back.get_chunk(3, 5), Some(&[1, 2, 3, 4, 5][..]));
        assert_eq!(back.get_chunk(10, 10), None, "没设置的位置应是 None");
    }

    /// 构造一个最小 chunk：Y=0 的 section，palette 只有 air。
    fn make_chunk() -> HashMap<String, Value> {
        let air = BlockState::from_str("minecraft:air");
        let mut bs = HashMap::new();
        bs.insert(
            "palette".to_string(),
            Value::List(vec![Value::Compound(air.to_nbt(3465))]),
        );
        let mut section = HashMap::new();
        section.insert("Y".to_string(), Value::Byte(0));
        section.insert("block_states".to_string(), Value::Compound(bs));

        let mut chunk = HashMap::new();
        chunk.insert("DataVersion".to_string(), Value::Int(3465));
        chunk.insert("xPos".to_string(), Value::Int(0));
        chunk.insert("zPos".to_string(), Value::Int(0));
        chunk.insert("Status".to_string(), Value::String("minecraft:full".to_string()));
        chunk.insert("isLightOn".to_string(), Value::Byte(1));
        chunk.insert(
            "sections".to_string(),
            Value::List(vec![Value::Compound(section)]),
        );
        chunk
    }

    /// 从合并后的 chunk 读出 (x, y, z) 处的方块名（测试辅助）。
    fn block_at(chunk: &HashMap<String, Value>, x: i32, y: i32, z: i32) -> String {
        let Value::List(sections) = &chunk["sections"] else {
            panic!("sections 不是 List");
        };
        let section_y = y.div_euclid(16) as i8;
        let section = sections
            .iter()
            .find_map(|s| match s {
                Value::Compound(c) if c.get("Y") == Some(&Value::Byte(section_y)) => Some(c),
                _ => None,
            })
            .expect("section 存在");
        let palette = read_palette(section).unwrap();
        let indices = read_indices(section, palette.len());
        let ly = (y - (section_y as i32) * 16) as usize;
        let flat = ly * 256 + (z.rem_euclid(16) as usize) * 16 + (x.rem_euclid(16) as usize);
        palette[indices[flat] as usize].name.clone()
    }

    #[test]
    fn merges_blocks_into_chunk_section() {
        let mut chunk = make_chunk();
        let blocks = vec![
            (0, 0, 0, "minecraft:stone".to_string()),
            (1, 0, 0, "minecraft:dirt".to_string()),
            (0, 0, 0, "minecraft:stone".to_string()), // 重复，应去重
        ];
        let n = merge_into_chunk(&mut chunk, &blocks, 0, 0).expect("合并");
        assert_eq!(n, 3);

        let Value::List(sections) = &chunk["sections"] else {
            panic!();
        };
        let Value::Compound(section) = &sections[0] else {
            panic!();
        };
        assert_eq!(read_palette(section).unwrap().len(), 3, "air + stone + dirt");

        assert_eq!(block_at(&chunk, 0, 0, 0), "minecraft:stone");
        assert_eq!(block_at(&chunk, 1, 0, 0), "minecraft:dirt");
        assert_eq!(block_at(&chunk, 2, 0, 0), "minecraft:air", "未设置仍是 air");
        assert_eq!(chunk.get("isLightOn"), Some(&Value::Byte(0)), "让 MC 重算光照");
    }

    #[test]
    fn merges_across_multiple_sections() {
        let mut chunk = make_chunk();
        // Y=0 和 Y=16（即 section 0 和 1）各放一个方块。
        let blocks = vec![
            (0, 0, 0, "minecraft:stone".to_string()),
            (0, 16, 0, "minecraft:gold_block".to_string()),
        ];
        merge_into_chunk(&mut chunk, &blocks, 0, 0).expect("合并");

        assert_eq!(block_at(&chunk, 0, 0, 0), "minecraft:stone");
        assert_eq!(block_at(&chunk, 0, 16, 0), "minecraft:gold_block");
    }

    #[test]
    fn block_state_round_trips_both_field_name_eras() {
        // 26.2 之前（Name/Properties）与 26.3+（id/properties）都能正确读回。
        let state = BlockState::from_str("minecraft:oak_log[axis=y]");
        for (dv, name_key) in [(3465, "Name"), (5023, "id")] {
            let nbt = state.to_nbt(dv);
            assert_eq!(nbt.get(name_key), Some(&Value::String("minecraft:oak_log".to_string())));
            let back = BlockState::from_nbt(&nbt);
            assert_eq!(back, state, "data_version {dv} round-trip");
        }
    }

    /// 造一个「真实形状」的 chunk：带 biomes、block_entities、Heightmaps。
    /// merge 只该动 sections 和 isLightOn，其他字段必须原样保留。
    fn make_full_chunk() -> HashMap<String, Value> {
        let mut chunk = make_chunk();

        // section 加 biomes（1.18+ 每 section 都有）
        let mut biomes = HashMap::new();
        biomes.insert(
            "palette".to_string(),
            Value::List(vec![Value::String("minecraft:plains".to_string())]),
        );
        let biomes_data = fastnbt::LongArray::new(vec![0i64; 64]);
        biomes.insert("data".to_string(), Value::LongArray(biomes_data));
        if let Value::List(sections) = chunk.get_mut("sections").unwrap() {
            if let Value::Compound(section) = &mut sections[0] {
                section.insert("biomes".to_string(), Value::Compound(biomes));
            }
        }

        // 顶层 block_entities（一个箱子）
        let mut chest = HashMap::new();
        chest.insert("id".to_string(), Value::String("minecraft:chest".to_string()));
        chest.insert("x".to_string(), Value::Int(1));
        chest.insert("y".to_string(), Value::Int(2));
        chest.insert("z".to_string(), Value::Int(3));
        chest.insert(
            "Items".to_string(),
            Value::List(vec![Value::Compound(HashMap::new())]),
        );
        chunk.insert(
            "block_entities".to_string(),
            Value::List(vec![Value::Compound(chest)]),
        );

        // 顶层 Heightmaps
        let mut heightmaps = HashMap::new();
        heightmaps.insert(
            "MOTION_BLOCKING".to_string(),
            Value::LongArray(fastnbt::LongArray::new(vec![1i64; 37])),
        );
        heightmaps.insert(
            "WORLD_SURFACE".to_string(),
            Value::LongArray(fastnbt::LongArray::new(vec![2i64; 37])),
        );
        chunk.insert("Heightmaps".to_string(), Value::Compound(heightmaps));

        chunk
    }

    #[test]
    fn merge_preserves_unrelated_fields() {
        let mut chunk = make_full_chunk();
        let before = chunk.clone();

        let blocks = vec![(0, 0, 0, "minecraft:stone".to_string())];
        merge_into_chunk(&mut chunk, &blocks, 0, 0).expect("合并");

        // 除了 sections 和 isLightOn，其他字段必须和合并前完全一致。
        for (k, v) in &before {
            if k == "sections" || k == "isLightOn" {
                continue;
            }
            assert_eq!(chunk.get(k), Some(v), "顶层字段 {k} 被 merge 破坏");
        }

        // section 里的 biomes 也必须保留（只动 block_states）。
        let Value::List(sections) = &chunk["sections"] else {
            panic!();
        };
        let Value::Compound(section) = &sections[0] else {
            panic!();
        };
        assert!(
            section.contains_key("biomes"),
            "section 的 biomes 应保留"
        );
    }

    /// 完整链路端到端：region 字节 → McaFile → 解 chunk → merge → 序列化 → 写回 → 再读回。
    #[test]
    fn full_paste_round_trip_through_mca() {
        // 造一个真实形状的 region：一个 chunk（含 full 结构），先序列化成 MCA 字节。
        let mut chunk = make_full_chunk();
        merge_into_chunk(
            &mut chunk,
            &[
                (0, 0, 0, "minecraft:stone".to_string()),
                (1, 0, 0, "minecraft:oak_log[axis=y]".to_string()),
                (0, 1, 0, "minecraft:dirt".to_string()),
            ],
            0,
            0,
        )
        .expect("合并");
        let nbt = fastnbt::to_bytes(&chunk).expect("序列化 chunk");

        let mut mca = McaFile {
            chunks: vec![None; 1024],
            region_x: 0,
            region_z: 0,
        };
        mca.set_chunk(0, 0, nbt);
        let region_bytes = mca.to_bytes();

        // 读回 → 解 chunk → 验证方块 + 保真字段。
        let back = McaFile::from_bytes(&region_bytes, 0, 0).expect("读回 region");
        let nbt_bytes = back.get_chunk(0, 0).expect("chunk 存在");
        let readback: HashMap<String, Value> =
            fastnbt::from_bytes(nbt_bytes).expect("解 chunk");

        assert_eq!(block_at(&readback, 0, 0, 0), "minecraft:stone");
        assert_eq!(block_at(&readback, 1, 0, 0), "minecraft:oak_log");
        assert_eq!(block_at(&readback, 0, 1, 0), "minecraft:dirt");
        // block_entities、Heightmaps 保真
        assert!(readback.contains_key("block_entities"), "block_entities 保留");
        assert!(readback.contains_key("Heightmaps"), "Heightmaps 保留");
        assert_eq!(
            readback.get("Status"),
            Some(&Value::String("minecraft:full".to_string()))
        );
    }

    /// 用真实 `.litematic` 蓝图验证：每个 state 都能被 parse_state 正确解析、
    /// 真实方块能合并进 chunk。文件不在就跳过（不判失败）。
    #[test]
    fn real_blueprint_merges_into_chunk() {
        let path = r"D:\Downloads\tudouai_am13 空客A380客机1.litematic";
        let Ok(bytes) = std::fs::read(path) else {
            eprintln!("跳过：找不到真实蓝图文件 {path}");
            return;
        };
        let bp = crate::blueprint::parse_litematic(&bytes).expect("解析真实蓝图");

        // 1) 每个 state 都要能解析出非空 name，属性 round-trip 后仍是同一状态。
        let mut bad = Vec::new();
        for b in &bp.blocks {
            let (name, props) = parse_state(&b.state);
            if name.is_empty() {
                bad.push(b.state.clone());
            }
            // 重新拼回去（name + 排序属性）必须等于原 state。
            let mut re = name.clone();
            if !props.is_empty() {
                let joined = props
                    .iter()
                    .map(|(k, v)| format!("{k}={v}"))
                    .collect::<Vec<_>>()
                    .join(",");
                re = format!("{name}[{joined}]");
            }
            if re != b.state {
                bad.push(b.state.clone());
            }
        }
        assert!(
            bad.is_empty(),
            "{} 个 state 解析异常，示例：{:?}",
            bad.len(),
            bad.iter().take(3).collect::<Vec<_>>()
        );

        // 2) 真实方块合并进合成 chunk。
        let subset: Vec<(i32, i32, i32, String)> = bp
            .blocks
            .iter()
            .take(2000)
            .map(|b| (b.x, b.y, b.z, b.state.clone()))
            .collect();
        let mut chunk = make_chunk();
        let n = merge_into_chunk(&mut chunk, &subset, 0, 0).expect("合并真实方块");
        assert!(n > 0, "真实蓝图应有非空气方块写入");
    }
}
