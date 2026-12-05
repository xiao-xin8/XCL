//! 方块贴图与中文名：从本地客户端 jar 里读。
//!
//! 为什么不用 CDN、不下发贴图包：
//! - 版权：Mojang 的材质不允许第三方再分发。读玩家自己机器上的 jar，跟游戏加载
//!   资源包是同一性质 —— 不打包、不联网、不转存。
//! - 版本一致：玩家装哪个版本就读哪份贴图，不会出现 1.20 的存档配 1.21 的石头。
//! - 离线可用。
//!
//! 贴图在 `<版本目录>/<xxx>.jar` 的 `assets/minecraft/textures/block/` 下；
//! 中文名在 `<根>/assets/objects/<hash>`（由 `assets/indexes/*.json` 索引）。

use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use base64::Engine;
use serde::Serialize;
use xcl_core::AppError;

use crate::AppState;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockEntry {
    pub name: String,
    pub label: String,
}

fn is_air_name(name: &str) -> bool {
    matches!(name, "air" | "cave_air" | "void_air")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BlockTexture {
    pub name: String,
    /// 中文名（取不到时退回方块名）。
    pub label: String,
    /// 三个面的贴图 data URL。取不到贴图的方块三项都是 `None`，前端回退成纯色块。
    pub top: Option<String>,
    pub side: Option<String>,
    pub bottom: Option<String>,
}

impl AppState {
    /// 当前版本的全部方块清单（名字 + 中文名），给「添加方块」用。
    ///
    /// 来源是中文本地化表：`block.minecraft.*` 的 key 就是完整的方块注册名。
    /// 不扫存档、不扫 jar 条目 —— 一次 563KB JSON 解析（进程内已缓存）。
    pub fn block_catalog(&self) -> Vec<BlockEntry> {
        let table = zh_cn_table(self.layout.root());
        let mut out: Vec<BlockEntry> = table
            .iter()
            .filter_map(|(key, label)| {
                let name = key.strip_prefix("block.minecraft.")?;
                // `block.minecraft.banner.base` 这种是物品/子部件，不是能放的方块。
                if name.contains('.') || is_air_name(name) {
                    return None;
                }
                Some(BlockEntry {
                    name: name.to_string(),
                    label: label.clone(),
                })
            })
            .collect();
        out.sort_by(|a, b| a.name.cmp(&b.name));
        out.dedup_by(|a, b| a.name == b.name);
        out
    }

    /// 一批物品的中文名，给背包里的悬浮提示用。
    ///
    /// 物品和方块在同一份语言表里分两个前缀：装备/工具在 `item.minecraft.*`，
    /// 能放置的东西（原木、石头这类）在 `block.minecraft.*`。先查物品再查方块，
    /// 都没有就原样返回注册名 —— 模组物品本来就没有原版译名。
    pub fn item_labels(&self, types: &[String]) -> HashMap<String, String> {
        let table = zh_cn_table(self.layout.root());
        let mut out = HashMap::with_capacity(types.len());
        for raw in types {
            let bare = bare_name(raw);
            let label = table
                .get(&format!("item.minecraft.{bare}"))
                .or_else(|| table.get(&format!("block.minecraft.{bare}")))
                .cloned()
                .unwrap_or_else(|| bare.to_string());
            out.insert(bare.to_string(), label);
        }
        out
    }

    /// 批量取方块贴图 + 中文名。传进来的名字可以是 `minecraft:stone` 或 `stone`。
    pub fn block_textures(
        &self,
        version_id: &str,
        names: &[String],
    ) -> Result<Vec<BlockTexture>, AppError> {
        let lang = zh_cn_table(self.layout.root());
        let jar = self.find_texture_jar(version_id);

        let mut out = Vec::with_capacity(names.len());
        let Some(jar_path) = jar else {
            // 没有 jar（或 jar 里没贴图）：只给中文名，前端画色块。
            for full in names {
                let bare = bare_name(full);
                out.push(BlockTexture {
                    label: label_of(&lang, bare),
                    name: bare.to_string(),
                    top: None,
                    side: None,
                    bottom: None,
                });
            }
            return Ok(out);
        };

        let file = fs::File::open(&jar_path)
            .map_err(|err| AppError::io(&err, "打开客户端 jar 失败"))?;
        let mut zip = zip::ZipArchive::new(file)
            .map_err(|err| AppError::parse("客户端 jar 不是有效 zip", err.to_string()))?;

        Ok(collect_textures(&mut zip, names, &lang))
    }

    /// 找一个带贴图的客户端 jar：先看当前版本目录，再扫其它版本。
    fn find_texture_jar(&self, version_id: &str) -> Option<PathBuf> {
        let dir = self.layout.version_dir(version_id);
        if let Some(path) = first_textured_jar_in(&dir) {
            return Some(path);
        }
        // 整合包 / 自包含版本可能没有 jar：借用任意一个装了资源的版本。
        let versions = self.layout.root().join("versions");
        let entries = fs::read_dir(&versions).ok()?;
        for entry in entries.flatten() {
            if let Some(path) = first_textured_jar_in(&entry.path()) {
                return Some(path);
            }
        }
        None
    }
}

/// 目录里第一个「带方块贴图」的 jar。
fn first_textured_jar_in(dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    let mut jars: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("jar")))
        .collect();
    // 名字里带 authlib-injector 的是登录代理，不是客户端。
    jars.retain(|path| {
        !path
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n.contains("authlib-injector"))
    });
    jars.sort();
    for path in jars {
        if let Ok(file) = fs::File::open(&path) {
            if let Ok(mut zip) = zip::ZipArchive::new(file) {
                if zip
                    .by_name("assets/minecraft/textures/block/stone.png")
                    .is_ok()
                {
                    return Some(path);
                }
            }
        }
    }
    None
}

/// 从已打开的 jar 里取一批方块的三个面 + 中文名。
fn collect_textures(
    zip: &mut zip::ZipArchive<fs::File>,
    names: &[String],
    lang: &HashMap<String, String>,
) -> Vec<BlockTexture> {
    let mut out = Vec::with_capacity(names.len());
    for full in names {
        let bare = bare_name(full);
        out.push(BlockTexture {
            label: label_of(lang, bare),
            name: bare.to_string(),
            top: texture(zip, bare, &["_top", ""]),
            side: texture(zip, bare, &["_side", "", "_front"]),
            bottom: texture(zip, bare, &["_bottom", "_top", ""]),
        });
    }
    out
}

/// `minecraft:oak_log[axis=y]` → `oak_log`
fn bare_name(state: &str) -> &str {
    let no_ns = state.strip_prefix("minecraft:").unwrap_or(state);
    no_ns.split('[').next().unwrap_or(no_ns)
}

/// 按后缀优先级找一张贴图，返回 data URL。
fn texture(
    zip: &mut zip::ZipArchive<fs::File>,
    bare: &str,
    suffixes: &[&str],
) -> Option<String> {
    for suffix in suffixes {
        let path = format!("assets/minecraft/textures/block/{bare}{suffix}.png");
        let Ok(mut entry) = zip.by_name(&path) else {
            continue;
        };
        let mut bytes = Vec::with_capacity(entry.size() as usize);
        if entry.read_to_end(&mut bytes).is_err() || bytes.is_empty() {
            continue;
        }
        let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
        return Some(format!("data:image/png;base64,{b64}"));
    }
    None
}

fn label_of(lang: &HashMap<String, String>, bare: &str) -> String {
    lang.get(&format!("block.minecraft.{bare}"))
        .cloned()
        .unwrap_or_else(|| bare.to_string())
}

/// 中文语言表。进程内缓存一份（563KB JSON 解析要几十毫秒）。
fn zh_cn_table(root: &Path) -> HashMap<String, String> {
    static CACHE: OnceLock<Mutex<Option<HashMap<String, String>>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some(table) = guard.as_ref() {
            return table.clone();
        }
    }
    let table = load_zh_cn(root).unwrap_or_default();
    if let Ok(mut guard) = cache.lock() {
        *guard = Some(table.clone());
    }
    table
}

fn load_zh_cn(root: &Path) -> Option<HashMap<String, String>> {
    let indexes = root.join("assets").join("indexes");
    let mut files: Vec<PathBuf> = fs::read_dir(&indexes)
        .ok()?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "json"))
        .collect();
    files.sort();

    for path in files {
        let Ok(text) = fs::read_to_string(&path) else {
            continue;
        };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
            continue;
        };
        let Some(hash) = json
            .get("objects")
            .and_then(|o| o.get("minecraft/lang/zh_cn.json"))
            .and_then(|o| o.get("hash"))
            .and_then(|h| h.as_str())
        else {
            continue;
        };
        if hash.len() < 2 {
            continue;
        }
        let object = root
            .join("assets")
            .join("objects")
            .join(&hash[..2])
            .join(hash);
        let Ok(bytes) = fs::read(&object) else {
            continue;
        };
        if let Ok(table) = serde_json::from_slice::<HashMap<String, String>>(&bytes) {
            return Some(table);
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "xcl-tex-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// 造一个只含指定条目的 zip。
    fn make_jar(path: &Path, files: &[(&str, &[u8])]) {
        let file = fs::File::create(path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let options = zip::write::SimpleFileOptions::default();
        for (name, bytes) in files {
            writer.start_file(*name, options).unwrap();
            writer.write_all(bytes).unwrap();
        }
        writer.finish().unwrap();
    }

    #[test]
    fn picks_face_specific_textures() {
        let dir = temp_dir("faces");
        let jar = dir.join("client.jar");
        make_jar(
            &jar,
            &[
                ("assets/minecraft/textures/block/stone.png", b"stone"),
                ("assets/minecraft/textures/block/grass_block_top.png", b"grass-top"),
                ("assets/minecraft/textures/block/grass_block_side.png", b"grass-side"),
                ("assets/minecraft/textures/block/oak_log.png", b"log-side"),
                ("assets/minecraft/textures/block/oak_log_top.png", b"log-top"),
            ],
        );

        let file = fs::File::open(&jar).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();
        let mut lang = HashMap::new();
        lang.insert("block.minecraft.stone".to_string(), "石头".to_string());

        let out = collect_textures(
            &mut zip,
            &[
                "minecraft:stone".to_string(),
                "grass_block".to_string(),
                "oak_log[axis=y]".to_string(),
            ],
            &lang,
        );

        assert_eq!(out.len(), 3);
        // 统一给 data URL
        assert!(out[0].top.as_ref().unwrap().starts_with("data:image/png;base64,"));
        // 中文名命中
        assert_eq!(out[0].label, "石头");
        // 单面贴图：三个面都是同一张
        assert_eq!(out[0].top, out[0].side);
        assert_eq!(out[0].top, out[0].bottom);
        // 草方块：top 和 side 不同
        assert_ne!(out[1].top, out[1].side);
        // 原木：top 用 oak_log_top，side 用 oak_log
        assert_ne!(out[2].top, out[2].side);
        // 属性被剥掉，名字是纯方块名
        assert_eq!(out[2].name, "oak_log");
        // 没有中文名时回退方块名
        assert_eq!(out[2].label, "oak_log");

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn missing_texture_returns_none_without_failing() {
        let dir = temp_dir("missing");
        let jar = dir.join("client.jar");
        make_jar(&jar, &[("assets/minecraft/textures/block/stone.png", b"stone")]);
        let file = fs::File::open(&jar).unwrap();
        let mut zip = zip::ZipArchive::new(file).unwrap();

        let out = collect_textures(&mut zip, &["minecraft:not_a_block".to_string()], &HashMap::new());
        assert_eq!(out.len(), 1);
        assert!(out[0].top.is_none() && out[0].side.is_none() && out[0].bottom.is_none());
        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn reads_chinese_names_from_asset_index_objects() {
        let root = temp_dir("lang");
        let indexes = root.join("assets").join("indexes");
        fs::create_dir_all(&indexes).unwrap();
        fs::write(
            indexes.join("1.json"),
            r#"{"objects":{"minecraft/lang/zh_cn.json":{"hash":"abcdef","size":10}}}"#,
        )
        .unwrap();
        let object_dir = root.join("assets").join("objects").join("ab");
        fs::create_dir_all(&object_dir).unwrap();
        fs::write(
            object_dir.join("abcdef"),
            r#"{"block.minecraft.stone":"石头","block.minecraft.dirt":"泥土"}"#,
        )
        .unwrap();

        let table = load_zh_cn(&root).expect("应能读到中文表");
        assert_eq!(table.get("block.minecraft.stone").map(String::as_str), Some("石头"));
        fs::remove_dir_all(&root).ok();
    }

    #[test]
    fn parses_bare_names_from_states() {
        assert_eq!(bare_name("minecraft:oak_log[axis=y]"), "oak_log");
        assert_eq!(bare_name("stone"), "stone");
        assert_eq!(bare_name("minecraft:grass_block"), "grass_block");
    }
}
