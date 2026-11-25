//! 外观贴图的「源图」批量取用。
//!
//! 为什么要有它：外观页的预览和缩略图以前是 WebView 自己 `new Image()` 去拉
//! 远端 URL，一张一次握手，实测单张 TTFB 1~3.7 秒 —— 在列表里点一下，
//! 预览要干等好几秒才换。
//!
//! 这里把「取图」搬到后端：同一个 `<cache>/skin/blob/{sha1(url)}.png` 缓存
//! （和账号皮肤共用一套，不重复占空间），缺失的一次并发 8 个拉回来，再把
//! 小到几 KB 的图直接以 dataURL 交回前端。前端拿到手就是本地图，渲染即时，
//! 顺带也不用再操心跨域。
//!
//! 皮肤图只有 1~3 KB，一次把整屏（几十张）都取回来也就几十 KB。

use std::collections::HashMap;
use std::time::Duration;

use base64::Engine as _;
use xcl_core::PathLayout;

use crate::skin::blob_path;

/// 同时下多少张。图很小，瓶颈是握手延迟，所以放得比较开。
const MAX_PARALLEL: usize = 8;

/// 一次最多处理多少条，主要是防呆（整个商店也才几十张）。
const MAX_URLS: usize = 512;

/// 单张上限。皮肤 PNG 顶多几十 KB，2 MB 是给「手滑填了张照片」兜底。
const MAX_BYTES: usize = 2 << 20;

fn is_png(bytes: &[u8]) -> bool {
    bytes.len() > 8 && bytes[..4] == [0x89, 0x50, 0x4E, 0x47]
}

fn data_url(png: &[u8]) -> String {
    let mut out = String::with_capacity(png.len() * 4 / 3 + 24);
    out.push_str("data:image/png;base64,");
    out.push_str(&base64::engine::general_purpose::STANDARD.encode(png));
    out
}

/// 批量取源图：`url → dataURL`，取不到的 url 不出现在结果里。
///
/// 命中磁盘的直接读，没命中的并发下载（上限 [`MAX_PARALLEL`]），下完落盘。
/// 单个失败不影响其它：预览那张图挂了只是那张显示不出来。
pub async fn get_many(layout: &PathLayout, urls: &[String]) -> HashMap<String, String> {
    let mut out: HashMap<String, String> = HashMap::new();
    let mut missing: Vec<String> = Vec::new();

    for url in urls.iter().take(MAX_URLS) {
        if url.trim().is_empty() {
            continue;
        }
        match std::fs::read(blob_path(layout, url)) {
            Ok(bytes) if is_png(&bytes) => {
                out.insert(url.clone(), data_url(&bytes));
            }
            _ => missing.push(url.clone()),
        }
    }

    if missing.is_empty() {
        return out;
    }

    let client = match reqwest::Client::builder()
        .user_agent(format!("XCL/{} (texture)", env!("CARGO_PKG_VERSION")))
        .connect_timeout(Duration::from_secs(10))
        .timeout(Duration::from_secs(30))
        .build()
    {
        Ok(client) => client,
        // 连客户端都建不出来（极少见）：已命中的照样返回
        Err(_) => return out,
    };

    let sem = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_PARALLEL));
    let mut tasks = Vec::with_capacity(missing.len());
    for url in missing {
        let client = client.clone();
        let sem = sem.clone();
        let path = blob_path(layout, &url);
        tasks.push(tokio::spawn(async move {
            let _permit = sem.acquire().await.ok()?;
            let resp = client.get(&url).send().await.ok()?;
            if !resp.status().is_success() {
                return None;
            }
            let bytes = resp.bytes().await.ok()?;
            if bytes.len() > MAX_BYTES || !is_png(&bytes) {
                return None;
            }
            if let Some(parent) = path.parent() {
                let _ = std::fs::create_dir_all(parent);
            }
            let tmp = path.with_extension("png.part");
            if std::fs::write(&tmp, &bytes).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
            Some((url, bytes.to_vec()))
        }));
    }

    for task in tasks {
        if let Ok(Some((url, bytes))) = task.await {
            out.insert(url, data_url(&bytes));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layout() -> PathLayout {
        let root = std::env::temp_dir().join(format!("xcl-src-test-{}", std::process::id()));
        PathLayout::new(root.join("data"), root.join("cache"))
    }

    /// 磁盘上已有的图不联网也能拿到；空列表什么都不做。
    ///
    /// 故意只测「命中」这条：未命中的分支要真的出网，单测里不该跑。
    #[tokio::test]
    async fn reads_from_disk_cache() {
        let layout = layout();
        let png = [
            0x89u8, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01,
        ];
        let url = "https://example.invalid/skin.png".to_string();
        let path = blob_path(&layout, &url);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, png).unwrap();

        let hit = get_many(&layout, std::slice::from_ref(&url)).await;
        assert!(hit
            .get(&url)
            .map(|d| d.starts_with("data:image/png;base64,"))
            .unwrap_or(false));

        assert!(get_many(&layout, &[]).await.is_empty());

        let _ = std::fs::remove_dir_all(layout.cache_root());
    }
}
