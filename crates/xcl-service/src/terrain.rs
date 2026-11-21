//! 存档地形：按 chunk 读出「地表壳」方块，供编辑地图的 3D 预览用。
//!
//! 和 `paste.rs` 的区别：那边是往存档写，这边只读；而且这里不读整根柱子，
//! 每列只取地表往下 `depth` 层 —— 3D 预览要看的是「建筑站在地上什么样子」，
//! 地下几十层石头对观感没有贡献，却会让数据量翻两个数量级。
//!
//! 接口按 chunk 批量设计（不是单 chunk），原因见 [`AppState::read_terrain`]：
//! 一次拖动可能同时缺 3~5 个 chunk，逐 chunk 请求会把同一个 region 文件重复读
//! 好几遍。

use std::collections::{BTreeMap, HashMap};
use std::fs;

use fastnbt::Value;
use serde::Serialize;
use xcl_core::{AppError, ErrorCode};

use crate::paste::{
    chunk_heights, is_air, read_indices, read_palette, region_dir_for, BlockState, McaFile,
};
use crate::saves::safe_save_dir;
use crate::AppState;

/// 地表壳的最大深度。再往下对预览没意义，也防前端传个离谱的值。
pub const MAX_DEPTH: u8 = 32;

/// 单次请求最多拉多少个 chunk。前端按「蓝图范围 + 边缘余量」算，大蓝图会顶到
/// 这个上限；再往上 JSON 体积就不划算了。
pub const MAX_CHUNKS: usize = 128;

/// 一个方块。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerrainBlock {
    /// 世界坐标（绝对值，不是 chunk 内局部坐标）。
    pub x: i32,
    pub y: i32,
    pub z: i32,
    /// 形如 `minecraft:grass_block[snowy=false]`。
    pub state: String,
}

/// 一个 chunk 的地表壳。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TerrainChunk {
    pub cx: i32,
    pub cz: i32,
    /// 非空气方块（从地表往下 `depth` 层）。
    pub blocks: Vec<TerrainBlock>,
    /// 这个 chunk 还没生成 / 读不出来 —— 前端画空白，不是错误。
    pub empty: bool,
}

impl AppState {
    /// 读若干个 chunk 的地表壳。
    ///
    /// `chunks` 是 `(chunk_x, chunk_z)` 列表，按 region 分组后每个 `.mca` 只读
    /// 一次（拖动时缺的 chunk 常常挤在同一个 region 里）。读不到的 chunk 返回
    /// `empty: true` —— 预览要宽容，前沿未生成区域不该报错。
    pub fn read_terrain(
        &self,
        version_id: &str,
        folder_name: &str,
        dimension: &str,
        chunks: &[(i32, i32)],
        depth: u8,
    ) -> Result<Vec<TerrainChunk>, AppError> {
        if chunks.is_empty() {
            return Ok(Vec::new());
        }
        if chunks.len() > MAX_CHUNKS {
            return Err(AppError::new(
                ErrorCode::Validation,
                "请求的地形范围太大",
                format!("一次最多 {} 个区块，实际 {}", MAX_CHUNKS, chunks.len()),
            ));
        }
        let depth = depth.clamp(1, MAX_DEPTH) as i32;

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

        // 按 region 分组：一个 region 最多读一次文件。
        let mut by_region: BTreeMap<(i32, i32), Vec<(i32, i32)>> = BTreeMap::new();
        for &(cx, cz) in chunks {
            by_region
                .entry((cx.div_euclid(32), cz.div_euclid(32)))
                .or_default()
                .push((cx, cz));
        }

        let mut found: HashMap<(i32, i32), TerrainChunk> = HashMap::new();
        for ((rx, rz), list) in by_region {
            let path = region_root.join(format!("r.{rx}.{rz}.mca"));
            // region 文件不存在：这批 chunk 全当未生成。
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            let Ok(mca) = McaFile::from_bytes(&bytes, rx, rz) else {
                continue;
            };
            for (cx, cz) in list {
                let Some(nbt) = mca.get_chunk(cx, cz) else {
                    continue;
                };
                let Ok(chunk) = fastnbt::from_bytes::<HashMap<String, Value>>(nbt) else {
                    continue;
                };
                let blocks = chunk_shell(&chunk, cx, cz, depth);
                found.insert((cx, cz), TerrainChunk {
                    cx,
                    cz,
                    blocks,
                    empty: false,
                });
            }
        }

        // 按请求顺序输出，缺的补 empty —— 前端可以按数组位置直接用。
        Ok(chunks
            .iter()
            .map(|&(cx, cz)| {
                found.remove(&(cx, cz)).unwrap_or(TerrainChunk {
                    cx,
                    cz,
                    blocks: Vec::new(),
                    empty: true,
                })
            })
            .collect())
    }
}

/// 一个 chunk 的地表壳。
///
/// 分两遍：先用 [`chunk_heights`] 拿到 256 列的 top Y，再只解包真正用得到的
/// section（通常 1~2 个），而不是把 24 个 section 全解一遍。
fn chunk_shell(
    chunk: &HashMap<String, Value>,
    cx: i32,
    cz: i32,
    depth: i32,
) -> Vec<TerrainBlock> {
    let heights = chunk_heights(chunk);

    let mut min_top = i32::MAX;
    let mut max_top = i32::MIN;
    for h in heights.iter().flatten() {
        min_top = min_top.min(*h);
        max_top = max_top.max(*h);
    }
    if max_top == i32::MIN {
        return Vec::new();
    }

    // 需要解包的 section 区间：最浅那列往下 depth 层 ~ 最高那列。
    let from_y = min_top - depth + 1;
    let sec_lo = from_y.div_euclid(16);
    let sec_hi = max_top.div_euclid(16);

    let mut sections: HashMap<i32, (Vec<BlockState>, Vec<u32>)> = HashMap::new();
    if let Some(Value::List(list)) = chunk.get("sections") {
        for entry in list {
            let Value::Compound(sec) = entry else { continue };
            let Some(Value::Byte(section_y)) = sec.get("Y") else {
                continue;
            };
            let section_y = *section_y as i32;
            if section_y < sec_lo || section_y > sec_hi {
                continue;
            }
            let Ok(palette) = read_palette(sec) else { continue };
            let indices = read_indices(sec, palette.len());
            sections.insert(section_y, (palette, indices));
        }
    }

    let mut blocks = Vec::new();
    for (col, top) in heights.iter().enumerate() {
        let Some(top) = *top else { continue };
        let lx = (col % 16) as i32;
        let lz = (col / 16) as i32;
        for y in (top - depth + 1)..=top {
            let section_y = y.div_euclid(16);
            let ly = y.rem_euclid(16) as usize;
            let Some((palette, indices)) = sections.get(&section_y) else {
                continue;
            };
            let index = ly * 256 + (lz as usize) * 16 + (lx as usize);
            let Some(state) = indices
                .get(index)
                .and_then(|idx| palette.get(*idx as usize))
            else {
                continue;
            };
            if is_air(state.name()) {
                continue;
            }
            blocks.push(TerrainBlock {
                x: cx * 16 + lx,
                y,
                z: cz * 16 + lz,
                state: state.as_state_string(),
            });
        }
    }
    blocks
}

/// 把世界坐标范围换算成需要请求的 chunk 列表（闭区间）。前端也做同样的换算，
/// 这里只给测试和将来的后端预取用。
#[allow(dead_code)]
fn chunks_covering(x0: i32, z0: i32, x1: i32, z1: i32) -> Vec<(i32, i32)> {
    let mut out = Vec::new();
    for cz in (z0.div_euclid(16))..=(z1.div_euclid(16)) {
        for cx in (x0.div_euclid(16))..=(x1.div_euclid(16)) {
            out.push((cx, cz));
        }
    }
    out
}

/// 给测试用的 region 写入辅助：把一个 chunk 的 NBT 塞进 region 文件。
#[cfg(test)]
fn write_region(dir: &std::path::Path, chunk_x: i32, chunk_z: i32, nbt: &[u8]) {
    fs::create_dir_all(dir).unwrap();
    let rx = chunk_x.div_euclid(32);
    let rz = chunk_z.div_euclid(32);
    let path = dir.join(format!("r.{rx}.{rz}.mca"));
    let mut mca = fs::read(&path)
        .ok()
        .and_then(|bytes| McaFile::from_bytes(&bytes, rx, rz).ok())
        .unwrap_or_else(|| McaFile::empty(rx, rz));
    mca.set_chunk(chunk_x, chunk_z, nbt.to_vec());
    fs::write(&path, mca.to_bytes()).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 造一个只有一层 stone 的最小 chunk：Y=0 的 section，整层 stone。
    fn flat_chunk(chunk_x: i32, chunk_z: i32, top_y: i32) -> HashMap<String, Value> {
        let mut chunk: HashMap<String, Value> = HashMap::new();
        chunk.insert("DataVersion".to_string(), Value::Int(3955));
        chunk.insert("xPos".to_string(), Value::Int(chunk_x));
        chunk.insert("zPos".to_string(), Value::Int(chunk_z));

        let section_y = top_y.div_euclid(16);
        let local_top = top_y.rem_euclid(16) as usize;

        let stone = {
            let mut c = HashMap::new();
            c.insert("Name".to_string(), Value::String("minecraft:stone".to_string()));
            Value::Compound(c)
        };
        let air = {
            let mut c = HashMap::new();
            c.insert("Name".to_string(), Value::String("minecraft:air".to_string()));
            Value::Compound(c)
        };

        // palette = [air, stone] → 2 个入口 → bits 4，data 需要 1024 个 long。
        let mut indices = vec![0u32; 4096];
        for y in 0..=local_top {
            for i in 0..256 {
                indices[y * 256 + i] = 1;
            }
        }
        let bits = crate::paste::section_bits(2);
        let packed = crate::paste::pack_indices(&indices, bits);

        let mut bs = HashMap::new();
        bs.insert(
            "palette".to_string(),
            Value::List(vec![air, stone]),
        );
        bs.insert(
            "data".to_string(),
            Value::LongArray(fastnbt::LongArray::new(packed)),
        );

        let mut section = HashMap::new();
        section.insert("Y".to_string(), Value::Byte(section_y as i8));
        section.insert("block_states".to_string(), Value::Compound(bs));
        chunk.insert("sections".to_string(), Value::List(vec![Value::Compound(section)]));
        chunk
    }

    #[test]
    fn chunk_shell_takes_only_the_requested_depth() {
        let chunk = flat_chunk(0, 0, 5);
        let blocks = chunk_shell(&chunk, 0, 0, 3);
        // 16×16 列 × 3 层 = 768 个方块。
        assert_eq!(blocks.len(), 768);
        // 全部落在 y=3..5 之间。
        assert!(blocks.iter().all(|b| (3..=5).contains(&b.y)));
        // 世界坐标要用 chunk 偏移。
        assert!(blocks.iter().all(|b| (0..16).contains(&b.x) && (0..16).contains(&b.z)));
        assert_eq!(blocks[0].state, "minecraft:stone");
    }

    #[test]
    fn chunk_shell_skips_air_above_the_surface() {
        // 地表在 y=0，取 1 层：只应有 256 个方块。
        let chunk = flat_chunk(0, 0, 0);
        let blocks = chunk_shell(&chunk, 0, 0, 1);
        assert_eq!(blocks.len(), 256);
    }

    #[test]
    fn chunk_shell_offsets_world_coordinates() {
        let chunk = flat_chunk(3, -2, 0);
        let blocks = chunk_shell(&chunk, 3, -2, 1);
        assert!(blocks.iter().all(|b| (48..64).contains(&b.x)));
        assert!(blocks.iter().all(|b| (-32..-16).contains(&b.z)));
    }

    #[test]
    fn empty_chunk_returns_no_blocks() {
        let mut chunk: HashMap<String, Value> = HashMap::new();
        chunk.insert("DataVersion".to_string(), Value::Int(3955));
        assert!(chunk_shell(&chunk, 0, 0, 6).is_empty());
    }

    #[test]
    fn chunks_covering_spans_negative_coordinates() {
        // -1..0 落在 chunk -1 和 0 两个里，不能只用整数除法。
        let list = chunks_covering(-1, -1, 0, 0);
        assert_eq!(list.len(), 4);
        assert!(list.contains(&(-1, -1)));
        assert!(list.contains(&(0, 0)));
    }

    #[test]
    fn reads_terrain_from_a_region_file() {
        let dir = std::env::temp_dir().join(format!(
            "xcl-terrain-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let region_dir = dir.join("region");

        let nbt = fastnbt::to_bytes(&flat_chunk(1, 1, 0)).unwrap();
        write_region(&region_dir, 1, 1, &nbt);

        let rx = 1i32.div_euclid(32);
        let rz = 1i32.div_euclid(32);
        let bytes = fs::read(region_dir.join(format!("r.{rx}.{rz}.mca"))).unwrap();
        let mca = McaFile::from_bytes(&bytes, rx, rz).unwrap();
        let raw = mca.get_chunk(1, 1).expect("chunk 应能读回");
        let chunk: HashMap<String, Value> = fastnbt::from_bytes(raw).unwrap();
        let blocks = chunk_shell(&chunk, 1, 1, 2);
        // 地表在 y=0，下面没有 section，所以取了 2 层也只有 1 层有方块。
        assert_eq!(blocks.len(), 256);

        let _ = fs::remove_dir_all(&dir);
    }
}
