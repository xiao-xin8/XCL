//! 外观贴图的源图与缩略图缓存命令。

use super::*;

/// 批量取源图。返回 `url → dataURL`，取不到的 url 不出现。
#[tauri::command]
pub async fn texture_sources_get(
    state: State<'_, Arc<AppState>>,
    urls: Vec<String>,
) -> Result<std::collections::HashMap<String, String>, AppError> {
    let state = Arc::clone(state.inner());
    Ok(xcl_service::texture_source::get_many(&state.layout, &urls).await)
}

/// 批量读缩略图缓存。返回 `url → dataURL`，没命中的 url 不出现。
#[tauri::command]
pub async fn thumb_cache_get(
    state: State<'_, Arc<AppState>>,
    kind: String,
    size: u32,
    urls: Vec<String>,
) -> Result<std::collections::HashMap<String, String>, AppError> {
    let layout = state.layout.clone();
    tauri::async_runtime::spawn_blocking(move || {
        xcl_service::thumb_cache::get_many(&layout, &kind, size, &urls)
    })
    .await
    .map_err(|err| AppError::parse("读取缩略图缓存失败", err.to_string()))
}

/// 批量写缩略图缓存，返回真正写成功的条数（坏的、太大的直接跳过）。
#[tauri::command]
pub async fn thumb_cache_put(
    state: State<'_, Arc<AppState>>,
    kind: String,
    size: u32,
    items: Vec<ThumbEntry>,
) -> Result<usize, AppError> {
    let layout = state.layout.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let pairs: Vec<(String, String)> = items.into_iter().map(|it| (it.url, it.data)).collect();
        xcl_service::thumb_cache::put_many(&layout, &kind, size, &pairs)
    })
    .await
    .map_err(|err| AppError::parse("写入缩略图缓存失败", err.to_string()))?
}
