//! 账号外观：皮肤 / 披风 / 头像 / 素材库命令。

use super::*;

/// 当前账号的外观（皮肤 / 披风 / 头像 URL）。
#[tauri::command]
pub async fn connect_account_appearance(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::connect_account::AppearanceView, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::appearance(&state).await
}

/// 上传头像（字节版）：前端 canvas 压缩后传，不再让 Rust 弹框读原图。
#[tauri::command]
pub async fn connect_account_upload_avatar_bytes(
    state: State<'_, Arc<AppState>>,
    bytes: Vec<u8>,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::upload_avatar_bytes(&state, &bytes).await
}

/// 上传素材（字节版）：前端已缩到 64×64 / 64×32 并重编码为 PNG。
#[tauri::command]
pub async fn connect_account_upload_texture_bytes(
    state: State<'_, Arc<AppState>>,
    kind: String,
    name: String,
    public: bool,
    bytes: Vec<u8>,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::upload_texture_bytes(&state, &bytes, &kind, &name, public).await
}

/// 素材库：`scope` = mine|public，`kind` = skin|cape。
#[tauri::command]
pub async fn connect_account_textures(
    state: State<'_, Arc<AppState>>,
    kind: String,
    scope: String,
) -> Result<Vec<xcl_service::connect_account::TextureView>, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::textures(&state, &kind, &scope).await
}

/// 穿上一份素材。
#[tauri::command]
pub async fn connect_account_equip_texture(
    state: State<'_, Arc<AppState>>,
    id: String,
    model: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::equip_texture(&state, &id, &model).await
}

/// 按 URL 设置皮肤/披风（站点静态素材用）。返回素材尺寸，前端据此提示高清素材。
#[tauri::command]
pub async fn connect_account_apply_texture_url(
    state: State<'_, Arc<AppState>>,
    url: String,
    kind: String,
    model: String,
) -> Result<xcl_service::connect_account::TextureSize, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::apply_texture_url(&state, &url, &kind, &model).await
}

/// 复位皮肤/披风成默认（卸下）。
#[tauri::command]
pub async fn connect_account_remove_texture(
    state: State<'_, Arc<AppState>>,
    kind: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::remove_texture(&state, &kind).await
}

/// 已购的站点素材 id 列表。
#[tauri::command]
pub async fn connect_account_owned(
    state: State<'_, Arc<AppState>>,
    kind: String,
) -> Result<Vec<String>, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::owned(&state, &kind).await
}

/// 记录一份已购素材。
#[tauri::command]
pub async fn connect_account_own(
    state: State<'_, Arc<AppState>>,
    kind: String,
    id: String,
) -> Result<Vec<String>, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::own(&state, &kind, &id).await
}
