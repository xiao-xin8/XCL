//! 外观列表的 3D 缩略图磁盘缓存。
//!
//! 渲染在 WebView 里做（skinview3d 单例），产物是一张 PNG 的 dataURL；
//! 这个模块只干两件事：把成品落盘、下次批量读回来。
//!
//! 为什么要落盘：一张缩略图渲染只要十几毫秒，慢的全是「每张都去网上拉一次」
//! 那 1~3 秒的握手。命中磁盘后前端连源图都不碰，列表就是秒开。
//!
//! 文件落在 `<cache>/skin/thumb/`，跟着「皮肤」缓存一起统计和清理 —— 这是
//! 纯派生物，删了下次重渲染就有，绝不能放进可拷走的数据根。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use sha1::{Digest, Sha1};
use xcl_core::{AppError, PathLayout};

/// 缓存格式版本。渲染参数（尺寸 / 视角 / 背景）改了就把这里 +1，
/// 旧文件自然变成孤儿，不用写迁移逻辑。
pub const THUMB_VERSION: u32 = 1;

/// 缩略图边长上限。前端现在用 192，给到 512 是留余量。
const MAX_SIZE: u32 = 512;

/// 一次最多读 / 写多少张。整个商店才 58 张，512 足够，主要是防呆。
const MAX_BATCH: usize = 512;

/// 单张上限。192px 的 PNG 顶多几十 KB，1 MB 是兜底。
const MAX_ENTRY_BYTES: usize = 1 << 20;

/// 只认这两种，别的一律当皮肤 —— 文件名是拼出来的，不能让它带路径分隔符。
fn normalize_kind(kind: &str) -> &'static str {
    if kind == "cape" {
        "cape"
    } else {
        "skin"
    }
}

fn clamp_size(size: u32) -> u32 {
    if size == 0 {
        192
    } else {
        size.min(MAX_SIZE)
    }
}

/// 缓存文件名：`{kind}-{size}-v{版本}-{URL 的 sha1}.png`。
///
/// 把 kind / size / 版本都写进文件名，是为了让「参数变了」直接表现为
/// 「换了另一个文件」，而不是需要读出来比对再决定要不要重渲染。
fn file_name(kind: &str, size: u32, url: &str) -> String {
    let mut hasher = Sha1::new();
    hasher.update(url.as_bytes());
    let hash = hasher.finalize();
    let mut hex = String::with_capacity(40);
    for byte in hash {
        hex.push_str(&format!("{byte:02x}"));
    }
    format!(
        "{}-{}-v{}-{}.png",
        normalize_kind(kind),
        clamp_size(size),
        THUMB_VERSION,
        hex
    )
}

fn dir(layout: &PathLayout) -> PathBuf {
    layout.skin_thumb_dir()
}

fn data_url(png: &[u8]) -> String {
    let mut out = String::with_capacity(png.len() * 4 / 3 + 24);
    out.push_str("data:image/png;base64,");
    out.push_str(&base64::engine::general_purpose::STANDARD.encode(png));
    out
}

/// 把 `data:image/png;base64,...` 还原成字节。不是 PNG 的直接拒绝。
fn decode_data_url(data: &str) -> Option<Vec<u8>> {
    let (head, body) = data.split_once(',')?;
    if !head.starts_with("data:image/png") {
        return None;
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(body)
        .ok()?;
    // 魔数校验：前端传什么都信，但落盘的必须是能直接喂给 <img> 的 PNG
    if bytes.len() < 8 || bytes[..4] != [0x89, 0x50, 0x4E, 0x47] {
        return None;
    }
    Some(bytes)
}

/// 批量读：返回 `url → dataURL`，没命中的 url 不出现在结果里。
///
/// 一次 IPC 拿回整屏，比前端一张一张问快得多，也不会出现「一张一张填」的闪烁。
pub fn get_many(
    layout: &PathLayout,
    kind: &str,
    size: u32,
    urls: &[String],
) -> HashMap<String, String> {
    let mut out = HashMap::new();
    if urls.is_empty() {
        return out;
    }
    let dir = dir(layout);
    for url in urls.iter().take(MAX_BATCH) {
        let path = dir.join(file_name(kind, size, url));
        let Ok(png) = std::fs::read(&path) else {
            continue;
        };
        if png.len() < 8 || png.len() > MAX_ENTRY_BYTES {
            continue;
        }
        out.insert(url.clone(), data_url(&png));
    }
    out
}

/// 批量写：`(url, dataURL)`。写失败只跳过那一条 —— 缓存写不进去不该打断渲染。
pub fn put_many(
    layout: &PathLayout,
    kind: &str,
    size: u32,
    items: &[(String, String)],
) -> Result<usize, AppError> {
    if items.is_empty() {
        return Ok(0);
    }
    let dir = dir(layout);
    std::fs::create_dir_all(&dir).map_err(|err| AppError::io(&err, "创建缩略图缓存目录"))?;

    let mut written = 0;
    for (url, data) in items.iter().take(MAX_BATCH) {
        let Some(png) = decode_data_url(data) else {
            continue;
        };
        if png.len() > MAX_ENTRY_BYTES {
            continue;
        }
        let path = dir.join(file_name(kind, size, url));
        if write_atomic(&path, &png).is_ok() {
            written += 1;
        }
    }
    Ok(written)
}

/// 先写 `.part` 再 rename：进程在写一半时被杀掉，不会留下半张图被当成命中。
fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = path.with_extension("png.part");
    std::fs::write(&tmp, bytes)?;
    std::fs::rename(&tmp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout() -> PathLayout {
        let root = std::env::temp_dir().join(format!("xcl-thumb-test-{}", std::process::id()));
        PathLayout::new(root.join("data"), root.join("cache"))
    }

    /// 同一个 URL 永远同一个文件名；kind / size 不同则不同。
    #[test]
    fn file_name_is_stable_and_distinct() {
        let a = file_name("skin", 192, "https://x/skin.png");
        let b = file_name("skin", 192, "https://x/skin.png");
        let c = file_name("cape", 192, "https://x/skin.png");
        let d = file_name("skin", 256, "https://x/skin.png");
        assert_eq!(a, b);
        assert_ne!(a, c);
        assert_ne!(a, d);
        // 文件名里不能有路径分隔符（URL 里带什么都不能穿透目录）
        assert!(!a.contains('/') && !a.contains('\\'));
    }

    /// 披风以外的 kind 一律当皮肤，避免拼出奇怪的文件名。
    #[test]
    fn unknown_kind_falls_back_to_skin() {
        assert_eq!(
            file_name("../../evil", 192, "u"),
            file_name("skin", 192, "u")
        );
    }

    /// 落盘再读回来，字节级一致；坏数据不写。
    #[test]
    fn put_then_get_roundtrip() {
        let layout = layout();
        let png = [
            0x89u8, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01,
        ];
        let data = data_url(&png);
        let url = "https://x/roundtrip.png".to_string();
        let items = vec![(url.clone(), data.clone())];

        let written = put_many(&layout, "skin", 192, &items).expect("写缓存");
        assert_eq!(written, 1);

        let got = get_many(&layout, "skin", 192, std::slice::from_ref(&url));
        assert_eq!(got.get(&url), Some(&data));

        // 尺寸不同 → 另一个文件 → 不应该命中
        let miss = get_many(&layout, "skin", 256, std::slice::from_ref(&url));
        assert!(miss.is_empty());

        // 不是 PNG 的 dataURL 直接丢弃
        let bad = vec![(url.clone(), "data:image/png;base64,bm90YXBuZw==".to_string())];
        assert_eq!(put_many(&layout, "cape", 192, &bad).unwrap(), 0);

        let _ = std::fs::remove_dir_all(layout.cache_root());
    }
}
