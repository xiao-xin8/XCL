//! 建筑蓝图：解析 `.litematic` 文件，输出方块列表供地图预览 / 后续写回存档。
//!
//! `.litematic` = gzip 压缩的 NBT。根 compound 下：
//! - `Metadata`：名称 / 作者
//! - `Regions`：每个区域一个 entry，含 `Position` / `Size` / `BlockStatePalette` /
//!   `BlockStates`（long 数组，按 bits-per-block 打包 palette 索引，bits 最小 2）
//!
//! 方块遍历顺序是 x 最快、然后 z、再 y：`index = (y * sizeX * sizeZ + z * sizeX + x)`。
//! `Size` 可能为负（表示反方向），此时最小角不是 `Position` 本身。
//!
//! 这里只读解析，不写文件、不碰存档。

use std::collections::HashMap;
use std::fs;
use std::io::Read;

use serde::{Deserialize, Serialize};
use xcl_core::{AppError, ErrorCode};

use crate::AppState;

/// 一个解析好的蓝图。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Blueprint {
    pub name: String,
    pub author: Option<String>,
    /// 包围盒（宽 x 高 x 长，方块数）。空蓝图是 `[0, 0, 0]`。
    pub size: [i32; 3],
    /// 非空气方块（蓝图内绝对坐标 + block state 字符串）。
    pub blocks: Vec<BlueprintBlock>,
    pub block_count: usize,
}

/// 蓝图里的一个非空气方块。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlueprintBlock {
    pub x: i32,
    pub y: i32,
    pub z: i32,
    /// 形如 `minecraft:oak_log[axis=y]`；无属性的就是 `minecraft:stone`。
    pub state: String,
}

impl AppState {
    /// 解析一个 `.litematic` 文件。只读，不碰存档。
    pub fn load_blueprint(&self, path: &str) -> Result<Blueprint, AppError> {
        let bytes = fs::read(path).map_err(|err| {
            AppError::new(ErrorCode::Unknown, "读蓝图失败", format!("{err}"))
        })?;
        parse_litematic(&bytes)
    }
}

pub(crate) fn parse_litematic(bytes: &[u8]) -> Result<Blueprint, AppError> {
    let mut decoder = flate2::read::GzDecoder::new(bytes);
    let mut raw = Vec::new();
    decoder.read_to_end(&mut raw).map_err(|err| {
        AppError::new(ErrorCode::Unknown, "蓝图不是合法的 gzip", format!("{err}"))
            .with_hint("文件可能不是 .litematic，或者已经损坏")
    })?;

    let root: LitematicRoot = fastnbt::from_bytes(&raw).map_err(|err| {
        AppError::new(ErrorCode::Unknown, "蓝图解析失败", err.to_string())
            .with_hint("这不是一份能识别的 .litematic")
    })?;

    let mut blocks = Vec::new();
    let mut min = [i32::MAX; 3];
    let mut max = [i32::MIN; 3];

    for region in root.regions.values() {
        let (min_x, max_x) = axis_bounds(region.position.x, region.size.x);
        let (min_y, max_y) = axis_bounds(region.position.y, region.size.y);
        let (min_z, max_z) = axis_bounds(region.position.z, region.size.z);
        let size_x = (max_x - min_x + 1) as usize;
        let size_y = (max_y - min_y + 1) as usize;
        let size_z = (max_z - min_z + 1) as usize;
        let volume = size_x
            .checked_mul(size_y)
            .and_then(|v| v.checked_mul(size_z))
            .unwrap_or(0);

        let bits = bits_per_block(region.palette.len());
        let indices = unpack(&region.block_states, bits, volume)?;

        // x 最快、z 次之、y 最慢。
        let mut flat = 0usize;
        for y in 0..size_y {
            for z in 0..size_z {
                for x in 0..size_x {
                    let entry = region.palette.get(indices[flat] as usize);
                    flat += 1;
                    let Some(entry) = entry else {
                        continue;
                    };
                    if entry.name == "minecraft:air" {
                        continue;
                    }
                    let bx = min_x + x as i32;
                    let by = min_y + y as i32;
                    let bz = min_z + z as i32;
                    min[0] = min[0].min(bx);
                    min[1] = min[1].min(by);
                    min[2] = min[2].min(bz);
                    max[0] = max[0].max(bx);
                    max[1] = max[1].max(by);
                    max[2] = max[2].max(bz);
                    blocks.push(BlueprintBlock {
                        x: bx,
                        y: by,
                        z: bz,
                        state: entry.to_state_string(),
                    });
                }
            }
        }
    }

    let size = if blocks.is_empty() {
        [0, 0, 0]
    } else {
        [
            max[0] - min[0] + 1,
            max[1] - min[1] + 1,
            max[2] - min[2] + 1,
        ]
    };

    Ok(Blueprint {
        name: root.metadata.name,
        author: if root.metadata.author.is_empty() {
            None
        } else {
            Some(root.metadata.author)
        },
        size,
        block_count: blocks.len(),
        blocks,
    })
}

/// 一个轴的方块范围。`Size` 为负时方向相反，最小角不是 `Position`。
fn axis_bounds(pos: i32, size: i32) -> (i32, i32) {
    if size >= 0 {
        (pos, pos + size - 1)
    } else {
        (pos + size + 1, pos)
    }
}

/// palette 大小 → 每个索引占多少 bit。litematic 规定最小 2 bit。
fn bits_per_block(palette_len: usize) -> usize {
    if palette_len <= 1 {
        2
    } else {
        let bits = usize::BITS - (palette_len - 1).leading_zeros();
        (bits as usize).max(2)
    }
}

/// 把打包的 long 数组解成 palette 索引序列。索引可能跨 long 边界（bits 非 2 的幂时）。
fn unpack(packed: &[i64], bits: usize, volume: usize) -> Result<Vec<u32>, AppError> {
    let expected = (volume as u64 * bits as u64).div_ceil(64) as usize;
    if packed.len() < expected {
        return Err(AppError::new(
            ErrorCode::Unknown,
            "蓝图方块数据不完整",
            format!("需要 {expected} 个 long，实际只有 {}", packed.len()),
        ));
    }
    let mask = (1u64 << bits) - 1;
    let mut out = vec![0u32; volume];
    if 64 % bits == 0 {
        let per_long = 64 / bits;
        for (cells, &packed) in out.chunks_mut(per_long).zip(packed) {
            let packed = packed as u64;
            for (i, cell) in cells.iter_mut().enumerate() {
                *cell = ((packed >> (i * bits)) & mask) as u32;
            }
        }
    } else {
        for (index, cell) in out.iter_mut().enumerate() {
            let bit_index = index * bits;
            let start_long = bit_index / 64;
            let start_offset = bit_index % 64;
            let value = if start_offset + bits <= 64 {
                ((packed[start_long] as u64) >> start_offset) & mask
            } else {
                let low = (packed[start_long] as u64) >> start_offset;
                let high = (packed[start_long + 1] as u64)
                    & ((1u64 << (bits - (64 - start_offset))) - 1);
                low | (high << (64 - start_offset))
            };
            *cell = value as u32;
        }
    }
    Ok(out)
}

// ---------- NBT 反序列化结构 ----------

#[derive(Deserialize)]
struct LitematicRoot {
    #[serde(rename = "Metadata")]
    metadata: LitematicMetadata,
    #[serde(rename = "Regions")]
    regions: HashMap<String, LitematicRegion>,
}

#[derive(Deserialize)]
struct LitematicMetadata {
    #[serde(rename = "Name", default)]
    name: String,
    #[serde(rename = "Author", default)]
    author: String,
}

#[derive(Deserialize)]
struct LitematicRegion {
    #[serde(rename = "Position")]
    position: NbtVec3,
    #[serde(rename = "Size")]
    size: NbtVec3,
    #[serde(rename = "BlockStatePalette")]
    palette: Vec<PaletteEntry>,
    #[serde(rename = "BlockStates")]
    block_states: fastnbt::LongArray,
}

#[derive(Deserialize)]
struct NbtVec3 {
    x: i32,
    y: i32,
    z: i32,
}

/// palette 里的一条。字段名新老版本不同：1.13–26.2 是 `Name`/`Properties`，
/// 26.3（data version 5006）起是 `id`/`properties`。两种都认。
#[derive(Deserialize)]
struct PaletteEntry {
    #[serde(rename = "Name", alias = "id", default)]
    name: String,
    #[serde(rename = "Properties", alias = "properties", default)]
    properties: HashMap<String, String>,
}

impl PaletteEntry {
    /// 转成 block state 字符串：`minecraft:oak_log[axis=y]`，无属性时是裸名字。
    fn to_state_string(&self) -> String {
        if self.properties.is_empty() {
            return self.name.clone();
        }
        let mut props: Vec<(&String, &String)> = self.properties.iter().collect();
        props.sort_by_key(|(k, _)| *k);
        let joined = props
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join(",");
        format!("{}[{joined}]", self.name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn axis_bounds_handles_negative_size() {
        assert_eq!(axis_bounds(0, 3), (0, 2));
        assert_eq!(axis_bounds(0, -3), (-2, 0));
        assert_eq!(axis_bounds(5, 1), (5, 5));
    }

    #[test]
    fn bits_per_block_follows_litematic_spec() {
        assert_eq!(bits_per_block(0), 2);
        assert_eq!(bits_per_block(1), 2);
        assert_eq!(bits_per_block(2), 2);
        assert_eq!(bits_per_block(3), 2);
        assert_eq!(bits_per_block(4), 2);
        assert_eq!(bits_per_block(5), 3);
        assert_eq!(bits_per_block(16), 4);
        assert_eq!(bits_per_block(17), 5);
    }

    #[test]
    fn unpack_handles_cross_long_boundaries() {
        // 3 bits 非 2 的幂，走跨 long 边界路径；8 个 cell，期望索引 0..8。
        let bits = 3;
        let volume = 8;
        let mut packed: u64 = 0;
        for (i, v) in (0u64..8).enumerate() {
            packed |= v << (i * bits);
        }
        let out = unpack(&[packed as i64], bits, volume).unwrap();
        assert_eq!(out, vec![0, 1, 2, 3, 4, 5, 6, 7]);
    }

    #[test]
    fn unpack_rejects_truncated_data() {
        // 需要 1 个 long，给 0 个。
        assert!(unpack(&[], 2, 4).is_err());
    }

    #[test]
    fn palette_entry_serializes_state_string() {
        let mut props = HashMap::new();
        props.insert("axis".to_string(), "y".to_string());
        let entry = PaletteEntry {
            name: "minecraft:oak_log".to_string(),
            properties: props,
        };
        assert_eq!(entry.to_state_string(), "minecraft:oak_log[axis=y]");

        let plain = PaletteEntry {
            name: "minecraft:stone".to_string(),
            properties: HashMap::new(),
        };
        assert_eq!(plain.to_state_string(), "minecraft:stone");
    }

    /// 端到端：用 NBT 序列化构造一个最小 .litematic，gzip 后走完整解析。
    /// 2×1×1 区域：palette [air, stone]，第 0 格 stone、第 1 格 air。
    #[test]
    fn parses_a_minimal_litematic_end_to_end() {
        #[derive(Serialize)]
        struct Root {
            #[serde(rename = "Metadata")]
            metadata: Meta,
            #[serde(rename = "Regions")]
            regions: HashMap<String, Reg>,
        }
        #[derive(Serialize)]
        struct Meta {
            #[serde(rename = "Name")]
            name: String,
            #[serde(rename = "Author")]
            author: String,
        }
        #[derive(Serialize)]
        struct Reg {
            #[serde(rename = "Position")]
            position: V3,
            #[serde(rename = "Size")]
            size: V3,
            #[serde(rename = "BlockStatePalette")]
            palette: Vec<Pal>,
            #[serde(rename = "BlockStates")]
            block_states: fastnbt::LongArray,
        }
        #[derive(Serialize)]
        struct V3 {
            x: i32,
            y: i32,
            z: i32,
        }
        #[derive(Serialize)]
        struct Pal {
            #[serde(rename = "Name")]
            name: String,
        }

        let root = Root {
            metadata: Meta {
                name: "test".to_string(),
                author: "me".to_string(),
            },
            regions: HashMap::from([(
                "r".to_string(),
                Reg {
                    position: V3 { x: 0, y: 0, z: 0 },
                    size: V3 { x: 2, y: 1, z: 1 },
                    palette: vec![
                        Pal { name: "minecraft:air".to_string() },
                        Pal { name: "minecraft:stone".to_string() },
                    ],
                    // 2 cell、每格 2 bit：cell0=1(stone)、cell1=0(air)。
                    block_states: fastnbt::LongArray::new(vec![0b01]),
                },
            )]),
        };

        let nbt = fastnbt::to_bytes(&root).unwrap();
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        std::io::Write::write_all(&mut enc, &nbt).unwrap();
        let gz = enc.finish().unwrap();

        let bp = parse_litematic(&gz).unwrap();
        assert_eq!(bp.name, "test");
        assert_eq!(bp.author.as_deref(), Some("me"));
        assert_eq!(bp.size, [1, 1, 1]);
        assert_eq!(bp.block_count, 1);
        assert_eq!(bp.blocks[0].x, 0);
        assert_eq!(bp.blocks[0].y, 0);
        assert_eq!(bp.blocks[0].z, 0);
        assert_eq!(bp.blocks[0].state, "minecraft:stone");
    }
}
