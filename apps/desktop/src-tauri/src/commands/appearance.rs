//! 账号外观：皮肤 / 披风 / 头像 / 素材库命令。

use super::*;

/// 弹一张 PNG 选择框；取消返回 `None`。
async fn pick_png(app: &AppHandle, label: &str) -> Result<Option<String>, AppError> {
    use tauri_plugin_dialog::DialogExt;
    let dialog = app.dialog().file().add_filter(label, &["png"]);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|e| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开图片选择器失败",
                e.to_string(),
            )
        })?;
    Ok(picked.map(|p| p.to_string()))
}

/// 当前账号的外观（皮肤 / 披风 / 头像 URL）。
#[tauri::command]
pub async fn connect_account_appearance(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::connect_account::AppearanceView, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::appearance(&state).await
}

/// 当前外观的 3D 预览数据（base64，直接喂 SkinViewer3D）。
#[tauri::command]
pub async fn connect_account_skin_render(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::skin::SkinRender, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::skin_render(&state).await
}

/// 上传皮肤 / 披风；`remove=true` 时卸下，不弹选择框。
#[tauri::command]
pub async fn connect_account_upload_skin(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    kind: String,
    model: String,
    remove: bool,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    if remove {
        return xcl_service::connect_account::upload_skin(&state, "", &kind, &model, true).await;
    }
    let Some(path) = pick_png(&app, "皮肤图片").await? else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };
    xcl_service::connect_account::upload_skin(&state, &path, &kind, &model, false).await
}

/// 上传头像；取消返回 `{cancelled:true}`。
#[tauri::command]
pub async fn connect_account_upload_avatar(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    let Some(path) = pick_png(&app, "头像图片").await? else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };
    xcl_service::connect_account::upload_avatar(&state, &path).await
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

/// 上传素材到素材库。
#[tauri::command]
pub async fn connect_account_upload_texture(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    kind: String,
    name: String,
    public: bool,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    let Some(path) = pick_png(&app, "素材图片").await? else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };
    xcl_service::connect_account::upload_texture(&state, &path, &kind, &name, public).await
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

/// 按 URL 设置皮肤/披风（站点静态素材用）。
#[tauri::command]
pub async fn connect_account_apply_texture_url(
    state: State<'_, Arc<AppState>>,
    url: String,
    kind: String,
    model: String,
) -> Result<(), AppError> {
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
