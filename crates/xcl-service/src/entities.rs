//! 存档实体：读 `<维度>/entities/` 目录，解析生物和玩家的位置。
//!
//! 1.17+ 的实体不在方块 chunk 里，而是单独存在维度目录下的 `entities/`
//! （同样是 Anvil region 文件，每个 chunk = `{ Position:{x,z}, Entities:[...] }`）。
//! 地图渲染只出方块、不解析实体，所以这里自己读。
//!
//! ≤1.16 的实体在 chunk 的 `Entities` 标签里、不在这个目录，读不到（已知限制，
//! 和旧存档的下界/末地一个性质）。

use std::collections::BTreeMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use serde::Serialize;
use xcl_core::AppError;

use crate::nbt::{Nbt, TAG_COMPOUND, TAG_DOUBLE, TAG_END, TAG_LIST, TAG_STRING};
use crate::saves::{player_pos, safe_save_dir};
use crate::AppState;

/// 实体类别。前端按它着色。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EntityKind {
    /// 敌对（僵尸、骷髅、苦力怕……）
    Hostile,
    /// 被动（猪、牛、羊、村民……）
    Passive,
    /// 中立（狼、铁傀儡、末影人……）
    Neutral,
    /// 玩家
    Player,
}

/// 地图上要标记的一个实体。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MapEntity {
    /// 实体 id，如 `minecraft:zombie`。
    pub id: String,
    /// 中文名，如「僵尸」。
    pub label: String,
    /// 世界坐标（方块）。
    pub x: f64,
    pub z: f64,
    pub kind: EntityKind,
}

impl AppState {
    /// 返回指定方块范围内的实体（只保留生物 + 玩家）。
    ///
    /// 范围是闭区间方块坐标。`dimension` 是 namespaced id。
    pub fn map_entities(
        &self,
        version_id: &str,
        folder_name: &str,
        dimension: &str,
        min_x: f64,
        min_z: f64,
        max_x: f64,
        max_z: f64,
    ) -> Result<Vec<MapEntity>, AppError> {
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

        let entities_dir = dimension_dir(&world_dir, dimension).join("entities");
        if !entities_dir.is_dir() {
            // 没有实体数据（没去过、或旧版布局），返回空，不报错。
            return Ok(Vec::new());
        }

        // 范围 → 需要读的 chunk，再按 region 分桶（每个 region 文件只读一次）。
        let min_cx = (min_x as i32).div_euclid(16);
        let max_cx = (max_x as i32).div_euclid(16);
        let min_cz = (min_z as i32).div_euclid(16);
        let max_cz = (max_z as i32).div_euclid(16);

        let mut regions: BTreeMap<(i32, i32), Vec<(i32, i32)>> = BTreeMap::new();
        for cz in min_cz..=max_cz {
            for cx in min_cx..=max_cx {
                let region = (cx.div_euclid(32), cz.div_euclid(32));
                regions.entry(region).or_default().push((cx, cz));
            }
        }

        let mut out = Vec::new();
        for ((rx, rz), chunks) in regions {
            let path = entities_dir.join(format!("r.{rx}.{rz}.mca"));
            let Ok(bytes) = fs::read(&path) else {
                continue;
            };
            for (cx, cz) in chunks {
                if let Some(nbt) = extract_chunk(&bytes, cx, cz) {
                    let _ = parse_entities(&nbt, &mut out);
                }
            }
        }

        // 实体坐标是方块中心（可能带小数），按闭区间滤一遍。
        out.retain(|e| e.x >= min_x && e.x <= max_x && e.z >= min_z && e.z <= max_z);
        Ok(out)
    }

    /// 单人存档的玩家当前位置。打开地图时用来标「你在这」。
    ///
    /// 返回 `(x, z)`；没有玩家数据（比如纯服务器存档）时为 `None`。
    pub fn map_player_pos(
        &self,
        version_id: &str,
        folder_name: &str,
    ) -> Result<Option<(f64, f64)>, AppError> {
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
        Ok(player_pos(&world_dir))
    }
}

/// 维度目录（region 和 entities 的父目录）。
///
/// 逻辑和 `map.rs::region_dir` 一致：旧布局（1.21.5 前）维度目录就是世界目录
/// 本身（只有主世界），1.21.6+ 是 `dimensions/<ns>/<name>`。
fn dimension_dir(world_dir: &Path, dimension: &str) -> PathBuf {
    if world_dir.join("region").is_dir() {
        return world_dir.to_path_buf();
    }
    world_dir.join("dimensions").join(dimension.replace(':', "/"))
}

/// 从 region 文件里取出一个 chunk 的 NBT 字节（定位 + 解压）。
fn extract_chunk(region: &[u8], chunk_x: i32, chunk_z: i32) -> Option<Vec<u8>> {
    if region.len() < 8192 {
        return None;
    }
    let local_x = chunk_x.rem_euclid(32) as usize;
    let local_z = chunk_z.rem_euclid(32) as usize;
    let entry = &region[(local_z * 32 + local_x) * 4..(local_z * 32 + local_x) * 4 + 4];
    let offset = ((entry[0] as usize) << 16) | ((entry[1] as usize) << 8) | entry[2] as usize;
    if offset == 0 {
        return None;
    }
    let start = offset * 4096;
    let len = u32::from_be_bytes(region.get(start..start + 4)?.try_into().ok()?) as usize;
    let compression = *region.get(start + 4)?;
    let payload = region.get(start + 5..start + 4 + len)?;

    match compression {
        2 => {
            let mut out = Vec::new();
            flate2::read::ZlibDecoder::new(payload)
                .read_to_end(&mut out)
                .ok()?;
            Some(out)
        }
        1 => {
            let mut out = Vec::new();
            flate2::read::GzDecoder::new(payload)
                .read_to_end(&mut out)
                .ok()?;
            Some(out)
        }
        _ => None,
    }
}

/// 解析一个实体 chunk 的 NBT，把 Entities 列表里的生物/玩家收集进 `out`。
fn parse_entities(bytes: &[u8], out: &mut Vec<MapEntity>) -> Option<()> {
    let mut nbt = Nbt::new(bytes);
    // root compound + 空名字。
    if nbt.u8().ok()? != TAG_COMPOUND || nbt.string().ok()? != "" {
        return None;
    }
    loop {
        let tag = nbt.u8().ok()?;
        if tag == TAG_END {
            return Some(());
        }
        let name = nbt.string().ok()?;
        if name == "Entities" && tag == TAG_LIST {
            read_entities(&mut nbt, out)?;
        } else if nbt.skip_payload(tag).is_err() {
            return None;
        }
    }
}

/// 读 `Entities` 列表（list of compound），逐个实体解析。
fn read_entities(nbt: &mut Nbt, out: &mut Vec<MapEntity>) -> Option<()> {
    let element = nbt.u8().ok()?;
    let len = nbt.i32().ok()?;
    if element != TAG_COMPOUND || len < 0 {
        return None;
    }
    for _ in 0..len {
        if let Some(entity) = read_entity(nbt) {
            out.push(entity);
        }
    }
    Some(())
}

/// 读一个实体 compound（list 元素是裸 payload，不含 TAG_COMPOUND 前缀）。
/// 只取 `id`（分类用）和 `Pos` 的 x/z；其余字段整段跳过。
fn read_entity(nbt: &mut Nbt) -> Option<MapEntity> {
    let mut id: Option<String> = None;
    let mut x: Option<f64> = None;
    let mut z: Option<f64> = None;
    loop {
        let tag = nbt.u8().ok()?;
        if tag == TAG_END {
            break;
        }
        let name = nbt.string().ok()?;
        match (name.as_str(), tag) {
            ("id", TAG_STRING) => id = Some(nbt.string().ok()?),
            ("Pos", TAG_LIST) => {
                let (px, pz) = read_pos(nbt)?;
                x = Some(px);
                z = Some(pz);
            }
            _ => nbt.skip_payload(tag).ok()?,
        }
    }
    let id = id?;
    let (kind, label) = classify(&id)?;
    Some(MapEntity {
        id,
        label: label.to_string(),
        x: x?,
        z: z?,
        kind,
    })
}

/// 读 `Pos`（list of 3 double），取 x 和 z。
fn read_pos(nbt: &mut Nbt) -> Option<(f64, f64)> {
    let element = nbt.u8().ok()?;
    let len = nbt.i32().ok()?;
    if element != TAG_DOUBLE || len < 0 {
        return None;
    }
    if len < 3 {
        for _ in 0..len {
            nbt.f64().ok()?;
        }
        return None;
    }
    let x = nbt.f64().ok()?;
    let _y = nbt.f64().ok()?;
    let z = nbt.f64().ok()?;
    for _ in 3..len {
        nbt.f64().ok()?;
    }
    Some((x, z))
}

/// 实体 id → (类别, 中文名)。只覆盖常见生物 + 玩家，未知的返回 `None`（不显示）。
/// 宁可漏不可乱 —— 掉落物、经验球、画、船这些「非生物」都在这里被挡掉。
fn classify(id: &str) -> Option<(EntityKind, &'static str)> {
    let name = id.strip_prefix("minecraft:").unwrap_or(id);
    let pair = match name {
        "player" => (EntityKind::Player, "玩家"),
        // 敌对
        "zombie" => (EntityKind::Hostile, "僵尸"),
        "zombie_villager" => (EntityKind::Hostile, "僵尸村民"),
        "husk" => (EntityKind::Hostile, "尸壳"),
        "drowned" => (EntityKind::Hostile, "溺尸"),
        "skeleton" => (EntityKind::Hostile, "骷髅"),
        "stray" => (EntityKind::Hostile, "流浪者"),
        "wither_skeleton" => (EntityKind::Hostile, "凋灵骷髅"),
        "bogged" => (EntityKind::Hostile, "沼骷"),
        "creeper" => (EntityKind::Hostile, "苦力怕"),
        "spider" => (EntityKind::Hostile, "蜘蛛"),
        "cave_spider" => (EntityKind::Hostile, "洞穴蜘蛛"),
        "witch" => (EntityKind::Hostile, "女巫"),
        "slime" => (EntityKind::Hostile, "史莱姆"),
        "magma_cube" => (EntityKind::Hostile, "岩浆怪"),
        "ghast" => (EntityKind::Hostile, "恶魂"),
        "blaze" => (EntityKind::Hostile, "烈焰人"),
        "phantom" => (EntityKind::Hostile, "幻翼"),
        "evoker" => (EntityKind::Hostile, "唤魔者"),
        "vindicator" => (EntityKind::Hostile, "卫道士"),
        "pillager" => (EntityKind::Hostile, "掠夺者"),
        "ravager" => (EntityKind::Hostile, "劫掠兽"),
        "vex" => (EntityKind::Hostile, "恼鬼"),
        "guardian" => (EntityKind::Hostile, "守卫者"),
        "elder_guardian" => (EntityKind::Hostile, "远古守卫者"),
        "shulker" => (EntityKind::Hostile, "潜影贝"),
        "silverfish" => (EntityKind::Hostile, "蠹虫"),
        "endermite" => (EntityKind::Hostile, "末影螨"),
        "hoglin" => (EntityKind::Hostile, "疣猪兽"),
        "zoglin" => (EntityKind::Hostile, "僵尸疣猪兽"),
        "piglin_brute" => (EntityKind::Hostile, "猪灵蛮兵"),
        "breeze" => (EntityKind::Hostile, "旋风人"),
        "creaking" => (EntityKind::Hostile, "嘎吱怪"),
        // 中立
        "enderman" => (EntityKind::Neutral, "末影人"),
        "wolf" => (EntityKind::Neutral, "狼"),
        "iron_golem" => (EntityKind::Neutral, "铁傀儡"),
        "snow_golem" => (EntityKind::Neutral, "雪傀儡"),
        "zombified_piglin" => (EntityKind::Neutral, "僵尸猪灵"),
        "piglin" => (EntityKind::Neutral, "猪灵"),
        "polar_bear" => (EntityKind::Neutral, "北极熊"),
        "panda" => (EntityKind::Neutral, "熊猫"),
        "bee" => (EntityKind::Neutral, "蜜蜂"),
        "llama" => (EntityKind::Neutral, "羊驼"),
        "trader_llama" => (EntityKind::Neutral, "行商羊驼"),
        "dolphin" => (EntityKind::Neutral, "海豚"),
        "goat" => (EntityKind::Neutral, "山羊"),
        // 被动
        "pig" => (EntityKind::Passive, "猪"),
        "cow" => (EntityKind::Passive, "牛"),
        "sheep" => (EntityKind::Passive, "羊"),
        "chicken" => (EntityKind::Passive, "鸡"),
        "rabbit" => (EntityKind::Passive, "兔子"),
        "horse" => (EntityKind::Passive, "马"),
        "donkey" => (EntityKind::Passive, "驴"),
        "mule" => (EntityKind::Passive, "骡"),
        "skeleton_horse" => (EntityKind::Passive, "骷髅马"),
        "zombie_horse" => (EntityKind::Passive, "僵尸马"),
        "villager" => (EntityKind::Passive, "村民"),
        "wandering_trader" => (EntityKind::Passive, "流浪商人"),
        "cat" => (EntityKind::Passive, "猫"),
        "ocelot" => (EntityKind::Passive, "豹猫"),
        "fox" => (EntityKind::Passive, "狐狸"),
        "bat" => (EntityKind::Passive, "蝙蝠"),
        "parrot" => (EntityKind::Passive, "鹦鹉"),
        "turtle" => (EntityKind::Passive, "海龟"),
        "cod" => (EntityKind::Passive, "鳕鱼"),
        "salmon" => (EntityKind::Passive, "鲑鱼"),
        "pufferfish" => (EntityKind::Passive, "河豚"),
        "tropical_fish" => (EntityKind::Passive, "热带鱼"),
        "squid" => (EntityKind::Passive, "鱿鱼"),
        "glow_squid" => (EntityKind::Passive, "发光鱿鱼"),
        "frog" => (EntityKind::Passive, "青蛙"),
        "tadpole" => (EntityKind::Passive, "蝌蚪"),
        "axolotl" => (EntityKind::Passive, "美西螈"),
        "camel" => (EntityKind::Passive, "骆驼"),
        "sniffer" => (EntityKind::Passive, "嗅探兽"),
        "armadillo" => (EntityKind::Passive, "犰狳"),
        "mooshroom" => (EntityKind::Passive, "哞菇"),
        "strider" => (EntityKind::Passive, "炽足兽"),
        "allay" => (EntityKind::Passive, "悦灵"),
        _ => return None,
    };
    Some(pair)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::nbt::TAG_INT;

    #[test]
    fn classifies_common_mobs() {
        assert_eq!(classify("minecraft:zombie"), Some((EntityKind::Hostile, "僵尸")));
        assert_eq!(classify("minecraft:creeper"), Some((EntityKind::Hostile, "苦力怕")));
        assert_eq!(classify("minecraft:pig"), Some((EntityKind::Passive, "猪")));
        assert_eq!(classify("minecraft:iron_golem"), Some((EntityKind::Neutral, "铁傀儡")));
        assert_eq!(classify("minecraft:player"), Some((EntityKind::Player, "玩家")));
    }

    #[test]
    fn ignores_non_mob_entities() {
        // 掉落物、经验球、画不是生物，不显示。
        assert_eq!(classify("minecraft:item"), None);
        assert_eq!(classify("minecraft:experience_orb"), None);
        assert_eq!(classify("minecraft:painting"), None);
        assert_eq!(classify("minecraft:boat"), None);
    }

    #[test]
    fn parses_entities_list() {
        // 拼一个最小实体 chunk：{ DataVersion, Position, Entities: [ {id, Pos} ] }。
        let mut buf = vec![TAG_COMPOUND, 0, 0];
        // DataVersion: int
        buf.push(TAG_INT);
        buf.extend([0, 11]);
        buf.extend(b"DataVersion");
        buf.extend(3465i32.to_be_bytes());
        // Position: compound { x, z } —— 直接塞一个空 compound
        buf.push(TAG_COMPOUND);
        buf.extend([0, 8]);
        buf.extend(b"Position");
        buf.push(TAG_END);
        // Entities: list of compound
        buf.push(TAG_LIST);
        buf.extend([0, 8]);
        buf.extend(b"Entities");
        buf.push(TAG_COMPOUND); // 元素类型
        buf.extend(1i32.to_be_bytes()); // 1 个元素
        // 实体 compound：id + Pos
        buf.push(TAG_STRING);
        buf.extend([0, 2]);
        buf.extend(b"id");
        let id = "minecraft:zombie";
        buf.extend((id.len() as u16).to_be_bytes());
        buf.extend(id.as_bytes());
        buf.push(TAG_LIST);
        buf.extend([0, 3]);
        buf.extend(b"Pos");
        buf.push(TAG_DOUBLE);
        buf.extend(3i32.to_be_bytes());
        buf.extend(100.5f64.to_be_bytes());
        buf.extend(64.0f64.to_be_bytes());
        buf.extend((-200.25f64).to_be_bytes());
        buf.push(TAG_END); // 实体 compound 结束
        buf.push(TAG_END); // root compound 结束

        let mut out = Vec::new();
        parse_entities(&buf, &mut out);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].id, "minecraft:zombie");
        assert_eq!(out[0].label, "僵尸");
        assert_eq!(out[0].x, 100.5);
        assert_eq!(out[0].z, -200.25);
        assert_eq!(out[0].kind, EntityKind::Hostile);
    }
}
