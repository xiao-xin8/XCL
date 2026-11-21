//! 存档地形批量编辑：按矩形范围填充 / 铲除方块。
//!
//! 和 `paste.rs`（贴蓝图）共用一套 region 读写地基，区别是这里不做坐标映射：
//! 前端给的是世界坐标闭区间，范围内每个格子都写成同一个方块（铲除 = 写空气）。
//!
//! 两件必须守住的事：
//! - 写前备份受影响的 region 文件（和 paste 同一套备份目录）；
//! - 游戏运行时拒绝（`launches.active_for`），运行中改 region 会损坏存档。

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use fastnbt::Value;
use serde::Serialize;
use xcl_core::{AppError, ErrorCode};

use crate::paste::{
    find_or_create_section, read_indices, read_palette, region_dir_for, write_block_states,
    BlockState, McaFile,
};
use crate::saves::safe_save_dir;
use crate::AppState;

/// 一次最多改多少个方块。再大就等太久，而且备份出来的 region 也很大。
pub const MAX_FILL_BLOCKS: i64 = 2_000_000;

/// 世界高度范围（1.18+）。超出这个范围的 Y 会被裁掉。
const WORLD_MIN_Y: i32 = -64;
const WORLD_MAX_Y: i32 = 320;

/// 填充结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FillStats {
    /// 实际写入的方块数。
    pub blocks_written: u64,
    /// 改了哪些 chunk。
    pub chunks_written: usize,
    /// 范围内还没生成、被跳过的 chunk 数。
    pub chunks_skipped: usize,
    /// 写前自动备份；自动备份关闭时为 None。
    pub backup_id: Option<String>,
}

impl AppState {
    /// 把世界坐标矩形范围 `min..=max` 里的每个方块都写成 `block`。
    ///
    /// `block` 是方块 state 字符串，`minecraft:air` 就是铲除。范围里的 Y 会被
    /// 裁到世界高度；未生成的 chunk 跳过（不报错，计入 `chunks_skipped`）——
    /// 矩形框到地图边缘是常事，整块拒绝太粗暴。
    pub fn fill_region(
        &self,
        version_id: &str,
        folder_name: &str,
        dimension: &str,
        min: [i32; 3],
        max: [i32; 3],
        block: &str,
    ) -> Result<FillStats, AppError> {
        if self.launches.active_for(version_id) {
            return Err(AppError::new(
                ErrorCode::Validation,
                "游戏运行中不能改存档",
                "批量编辑会改动 region 文件，游戏运行时写入可能损坏存档",
            )
            .with_hint("先关闭正在运行的游戏，再回来编辑"));
        }

        let mut min = min;
        let mut max = max;
        for axis in 0..3 {
            if min[axis] > max[axis] {
                std::mem::swap(&mut min[axis], &mut max[axis]);
            }
        }
        min[1] = min[1].max(WORLD_MIN_Y);
        max[1] = max[1].min(WORLD_MAX_Y);
        if min[1] > max[1] {
            return Err(AppError::validation("高度范围无效", "Y 超出世界高度"));
        }

        let volume = (max[0] - min[0] + 1) as i64
            * (max[1] - min[1] + 1) as i64
            * (max[2] - min[2] + 1) as i64;
        if volume > MAX_FILL_BLOCKS {
            return Err(AppError::new(
                ErrorCode::Validation,
                "选区太大",
                format!(
                    "一次最多 {} 个方块，当前 {}（{}×{}×{}）",
                    MAX_FILL_BLOCKS,
                    volume,
                    max[0] - min[0] + 1,
                    max[1] - min[1] + 1,
                    max[2] - min[2] + 1
                ),
            )
            .with_hint("把选区缩小，或者分几次改"));
        }

        let state = BlockState::from_str(block);
        if !state.is_valid() {
            return Err(AppError::validation(
                "方块类型无效",
                format!("`{block}` 不是一个方块名"),
            ));
        }

        let world_dir = self.save_world_dir(version_id, folder_name)?;
        let region_root = region_dir_for(&world_dir, dimension);

        // 按 region 分组：一个 region 只读一次、只写一次。
        let cx0 = min[0].div_euclid(16);
        let cx1 = max[0].div_euclid(16);
        let cz0 = min[2].div_euclid(16);
        let cz1 = max[2].div_euclid(16);
        let mut by_region: BTreeMap<(i32, i32), Vec<(i32, i32)>> = BTreeMap::new();
        for cz in cz0..=cz1 {
            for cx in cx0..=cx1 {
                by_region
                    .entry((cx.div_euclid(32), cz.div_euclid(32)))
                    .or_default()
                    .push((cx, cz));
            }
        }

        // 写前一次性备份会改到的 region；某份备份失败就整体不写。
        let mut backup_files = Vec::new();
        for (rx, rz) in by_region.keys() {
            let path = region_root.join(format!("r.{rx}.{rz}.mca"));
            if !path.is_file() {
                continue;
            }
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
            crate::backups::BackupReason::Terrain,
        )?;

        let mut blocks_written = 0u64;
        let mut chunks_written = 0usize;
        let mut chunks_skipped = 0usize;

        for ((rx, rz), chunks) in by_region {
            let path = region_root.join(format!("r.{rx}.{rz}.mca"));
            let Ok(bytes) = fs::read(&path) else {
                // region 文件都没有，这批 chunk 全是未生成。
                chunks_skipped += chunks.len();
                continue;
            };
            let mut mca = McaFile::from_bytes(&bytes, rx, rz)
                .map_err(|err| AppError::new(ErrorCode::Parse, "解析区域文件失败", err))?;

            let mut dirty = false;
            for (cx, cz) in chunks {
                let Some(nbt_bytes) = mca.get_chunk(cx, cz).map(|s| s.to_vec()) else {
                    chunks_skipped += 1;
                    continue;
                };
                let mut chunk: std::collections::HashMap<String, Value> =
                    fastnbt::from_bytes(&nbt_bytes).map_err(|err| {
                        AppError::new(ErrorCode::Parse, "解析区块失败", err.to_string())
                    })?;
                let written = fill_chunk(&mut chunk, cx, cz, min, max, &state)
                    .map_err(|err| AppError::new(ErrorCode::Parse, "写入方块失败", err))?;
                let new_nbt = fastnbt::to_bytes(&chunk).map_err(|err| {
                    AppError::new(ErrorCode::Parse, "序列化区块失败", err.to_string())
                })?;
                mca.set_chunk(cx, cz, new_nbt);
                blocks_written += written as u64;
                chunks_written += 1;
                dirty = true;
            }

            if dirty {
                let out = mca.to_bytes();
                let tmp = PathBuf::from(format!("{}.tmp", path.display()));
                fs::write(&tmp, &out).map_err(|err| AppError::io(&err, "写区域文件失败"))?;
                fs::rename(&tmp, &path).map_err(|err| AppError::io(&err, "替换区域文件失败"))?;
            }
        }

        // 地图页复用着 WorldMap（内部有 chunk LRU），不清掉会继续渲染旧地形。
        self.invalidate_map_cache();

        Ok(FillStats {
            blocks_written,
            chunks_written,
            chunks_skipped,
            backup_id: backup.map(|result| result.id),
        })
    }

    /// 解析「存档世界目录」，几个命令共用。
    pub(crate) fn save_world_dir(
        &self,
        version_id: &str,
        folder_name: &str,
    ) -> Result<PathBuf, AppError> {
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
        Ok(world_dir)
    }
}

/// 把一个 chunk 里落在 `min..=max` 范围的方块全写成 `state`。
///
/// 按 section 分块写（每层最多 4096 格），内存恒定；不要为整个选区铺一个 Vec。
fn fill_chunk(
    chunk: &mut std::collections::HashMap<String, Value>,
    cx: i32,
    cz: i32,
    min: [i32; 3],
    max: [i32; 3],
    state: &BlockState,
) -> Result<usize, String> {
    let data_version = match chunk.get("DataVersion") {
        Some(Value::Int(v)) => *v,
        _ => return Err("chunk 缺 DataVersion".to_string()),
    };

    // chunk 内的方块坐标范围（和选区取交集）。
    let x0 = (min[0].max(cx * 16) - cx * 16) as u8;
    let x1 = (max[0].min(cx * 16 + 15) - cx * 16) as u8;
    let z0 = (min[2].max(cz * 16) - cz * 16) as u8;
    let z1 = (max[2].min(cz * 16 + 15) - cz * 16) as u8;

    let sections = match chunk.get_mut("sections") {
        Some(Value::List(list)) => list,
        _ => return Err("chunk 缺 sections".to_string()),
    };

    let mut written = 0usize;
    let sy0 = min[1].div_euclid(16);
    let sy1 = max[1].div_euclid(16);
    for sy in sy0..=sy1 {
        let y0 = min[1].max(sy * 16);
        let y1 = max[1].min(sy * 16 + 15);
        if y0 > y1 {
            continue;
        }
        let mut cells: Vec<(u8, u8, u8)> = Vec::new();
        for y in y0..=y1 {
            let ly = (y - sy * 16) as u8;
            for z in z0..=z1 {
                for x in x0..=x1 {
                    cells.push((x, ly, z));
                }
            }
        }
        let section = find_or_create_section(sections, sy as i8, data_version);
        fill_section(section, &cells, state, data_version)?;
        written += cells.len();
    }

    chunk.insert("isLightOn".to_string(), Value::Byte(0));
    Ok(written)
}

/// 把一个 section 里的若干格写成同一个 state。整个 section 只解包 / 打包一次。
fn fill_section(
    section: &mut std::collections::HashMap<String, Value>,
    cells: &[(u8, u8, u8)],
    state: &BlockState,
    data_version: i32,
) -> Result<(), String> {
    let mut palette = read_palette(section)?;
    let mut indices = read_indices(section, palette.len());

    let idx = match palette.iter().position(|s| s == state) {
        Some(i) => i,
        None => {
            palette.push(state.clone());
            palette.len() - 1
        }
    } as u32;

    for (lx, ly, lz) in cells {
        let flat = (*ly as usize) * 256 + (*lz as usize) * 16 + (*lx as usize);
        indices[flat] = idx;
    }

    write_block_states(section, &palette, &indices, data_version);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::paste::{pack_indices, section_bits};
    use std::collections::HashMap;

    /// 造一个 section Y=0、整层 stone 的最小 chunk（palette = [air, stone]）。
    fn stone_chunk() -> HashMap<String, Value> {
        let mut chunk: HashMap<String, Value> = HashMap::new();
        chunk.insert("DataVersion".to_string(), Value::Int(3955));
        chunk.insert("xPos".to_string(), Value::Int(0));
        chunk.insert("zPos".to_string(), Value::Int(0));

        let air = {
            let mut c = HashMap::new();
            c.insert("Name".to_string(), Value::String("minecraft:air".to_string()));
            Value::Compound(c)
        };
        let stone = {
            let mut c = HashMap::new();
            c.insert("Name".to_string(), Value::String("minecraft:stone".to_string()));
            Value::Compound(c)
        };
        let indices = vec![1u32; 4096];
        let packed = pack_indices(&indices, section_bits(2));

        let mut bs = HashMap::new();
        bs.insert("palette".to_string(), Value::List(vec![air, stone]));
        bs.insert(
            "data".to_string(),
            Value::LongArray(fastnbt::LongArray::new(packed)),
        );

        let mut section = HashMap::new();
        section.insert("Y".to_string(), Value::Byte(0));
        section.insert("block_states".to_string(), Value::Compound(bs));
        chunk.insert("sections".to_string(), Value::List(vec![Value::Compound(section)]));
        chunk
    }

    /// 读某个方块位置当前的方块名（没有 section 返回空串）。
    fn state_at(chunk: &HashMap<String, Value>, x: i32, y: i32, z: i32) -> String {
        let sy = y.div_euclid(16) as i8;
        let ly = y.rem_euclid(16) as usize;
        let Some(Value::List(sections)) = chunk.get("sections") else {
            return String::new();
        };
        for entry in sections {
            let Value::Compound(sec) = entry else { continue };
            if !matches!(sec.get("Y"), Some(Value::Byte(v)) if *v == sy) {
                continue;
            }
            let Ok(palette) = read_palette(sec) else { return String::new() };
            let indices = read_indices(sec, palette.len());
            let flat = ly * 256 + (z as usize) * 16 + (x as usize);
            return indices
                .get(flat)
                .and_then(|i| palette.get(*i as usize))
                .map(|s| s.name().to_string())
                .unwrap_or_default();
        }
        String::new()
    }

    #[test]
    fn fills_only_inside_the_range() {
        let mut chunk = stone_chunk();
        let dirt = BlockState::from_str("minecraft:dirt");
        let written = fill_chunk(&mut chunk, 0, 0, [2, 0, 2], [5, 0, 5], &dirt).unwrap();

        assert_eq!(written, 16); // 4×1×4
        // 范围内变成 dirt
        assert_eq!(state_at(&chunk, 2, 0, 2), "minecraft:dirt");
        assert_eq!(state_at(&chunk, 5, 0, 5), "minecraft:dirt");
        // 范围外还是 stone
        assert_eq!(state_at(&chunk, 1, 0, 1), "minecraft:stone");
        assert_eq!(state_at(&chunk, 6, 0, 6), "minecraft:stone");
        // 光照标记被清掉，让游戏自己重算
        assert!(matches!(chunk.get("isLightOn"), Some(Value::Byte(0))));
    }

    #[test]
    fn fill_can_remove_blocks() {
        let mut chunk = stone_chunk();
        let air = BlockState::from_str("minecraft:air");
        fill_chunk(&mut chunk, 0, 0, [0, 0, 0], [15, 0, 15], &air).unwrap();
        assert_eq!(state_at(&chunk, 0, 0, 0), "minecraft:air");
        assert_eq!(state_at(&chunk, 15, 0, 15), "minecraft:air");
    }

    #[test]
    fn fill_spans_section_boundaries() {
        let mut chunk = stone_chunk();
        let dirt = BlockState::from_str("minecraft:dirt");
        // 跨 section -1 和 0
        let written = fill_chunk(&mut chunk, 0, 0, [0, -1, 0], [0, 1, 0], &dirt).unwrap();
        assert_eq!(written, 3);
        assert_eq!(state_at(&chunk, 0, -1, 0), "minecraft:dirt");
        assert_eq!(state_at(&chunk, 0, 0, 0), "minecraft:dirt");
        assert_eq!(state_at(&chunk, 0, 1, 0), "minecraft:dirt");
    }

    #[test]
    fn fill_clamps_to_chunk_bounds() {
        let mut chunk = stone_chunk();
        let dirt = BlockState::from_str("minecraft:dirt");
        // x/z 超出 chunk（0..15）的部分要被夹住：只写 16 列。
        let written = fill_chunk(&mut chunk, 0, 0, [-5, 0, -5], [20, 0, 20], &dirt).unwrap();
        assert_eq!(written, 256);
        assert_eq!(state_at(&chunk, 0, 0, 0), "minecraft:dirt");
        assert_eq!(state_at(&chunk, 15, 0, 15), "minecraft:dirt");
    }

    #[test]
    fn fill_keeps_existing_palette_entries() {
        let mut chunk = stone_chunk();
        let dirt = BlockState::from_str("minecraft:dirt");
        fill_chunk(&mut chunk, 0, 0, [0, 0, 0], [0, 0, 0], &dirt).unwrap();
        // 写完后 stone 还在调色板里（其他格子没被破坏）。
        assert_eq!(state_at(&chunk, 1, 0, 1), "minecraft:stone");
    }

    #[test]
    fn rejects_blank_block_name() {
        assert!(BlockState::from_str("").is_valid() == false);
        assert!(BlockState::from_str("minecraft:stone").is_valid());
    }
}
