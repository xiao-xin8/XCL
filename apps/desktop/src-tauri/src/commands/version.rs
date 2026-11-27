//! 本地版本、安装、加载器与 Java 相关命令。

use super::*;

/// 版本清单：Rust 侧已完成拉取、解析、分组与排序，并带 TTL 缓存。
/// `force = true` 时绕过缓存（对应界面上的"刷新"）。
#[tauri::command]
pub async fn version_list(
    state: State<'_, Arc<AppState>>,
    force: Option<bool>,
) -> Result<VersionListView, AppError> {
    state.version_list(force.unwrap_or(false)).await
}

/// 安装清单摘要：文件数量与体积，供详情面板展示。
///
/// `loader` 有值时算的是「这个原版 + 这个加载器」的清单（只有加载器自己的库）。
#[tauri::command]
pub async fn install_preview(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    loader: Option<LoaderRef>,
) -> Result<InstallPreview, AppError> {
    state.install_preview(&version_id, loader.as_ref()).await
}

/// 可选的加载器类型（只返回后端真的能装的）。
#[tauri::command]
pub fn loader_kinds(state: State<'_, Arc<AppState>>) -> Vec<xcl_service::loader::LoaderKindView> {
    state.loader_kinds()
}

/// 加载器可选版本（已按 minor 分组，带「已安装」标记）。
///
/// `game` 传了就顺便算出「这个原版 + 这个加载器」的实例是否存在。
#[tauri::command]
pub async fn loader_versions(
    state: State<'_, Arc<AppState>>,
    kind: String,
    game: Option<String>,
) -> Result<LoaderListView, AppError> {
    state.loader_versions(&kind, game.as_deref()).await
}

/// 开始安装。立刻返回初始任务（总文件数/总体积），进度通过事件推送。
///
/// `loader` 有值时先写加载器 JSON 再走同一条下载链路，返回的任务和普通安装没有区别。
#[tauri::command]
pub async fn install_start(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version_id: String,
    loader: Option<LoaderRef>,
) -> Result<TaskView, AppError> {
    let state = Arc::clone(state.inner());
    let sink: ProgressSink = Arc::new(move |view| {
        // 前端可能已经关掉面板，事件发不出去也无所谓，不当作错误
        let _ = app.emit(DOWNLOAD_EVENT, &view);
    });
    match loader {
        Some(loader) => {
            state
                .install_loader(
                    xcl_service::loader::LoaderInstall {
                        game: version_id,
                        loader,
                        instance_id: None,
                        extra_files: Vec::new(),
                        task_id: None,
                    },
                    sink,
                )
                .await
        }
        None => state.start_install(&version_id, None, sink).await,
    }
}

/// 取消下载任务。
#[tauri::command]
pub fn install_cancel(state: State<'_, Arc<AppState>>, task_id: String) -> bool {
    state.cancel_install(&task_id)
}

/// 当前所有下载任务。界面重新挂载时用它恢复进度条。
#[tauri::command]
pub fn install_tasks(state: State<'_, Arc<AppState>>) -> Vec<TaskView> {
    state.install_tasks()
}

/// 忘掉一条已结束的任务（队列里的「删除」）。
#[tauri::command]
pub fn install_forget(state: State<'_, Arc<AppState>>, task_id: String) -> bool {
    state.forget_task(&task_id)
}

/// 本机已安装的版本（纯本地扫描，不联网）。
#[tauri::command]
pub fn installed_versions(state: State<'_, Arc<AppState>>) -> Vec<LocalVersion> {
    xcl_service::local::scan(&state.layout)
}

/// 删掉一个本机版本（只删 `versions/<id>`，共享库与资源不动）。
#[tauri::command]
pub fn version_delete(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<(), AppError> {
    state.delete_version(&version_id)
}

/// 改版本名（目录名 + JSON id + 子版本 inheritsFrom 一起改），返回新名字。
#[tauri::command]
pub fn version_rename(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    new_id: String,
) -> Result<String, AppError> {
    state.rename_version(&version_id, &new_id)
}

/// 写版本描述，空串等于清掉。
#[tauri::command]
pub fn version_set_description(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    description: String,
) -> Result<(), AppError> {
    state.set_version_description(&version_id, &description)
}

/// 收藏 / 取消收藏。
#[tauri::command]
pub fn version_set_favorite(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    favorite: bool,
) -> Result<(), AppError> {
    state.set_version_favorite(&version_id, favorite)
}

/// 单个版本的启动设置：覆盖项、最终生效值、全局值。
#[tauri::command]
pub fn version_settings_get(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<xcl_service::version_settings::VersionSettingsView, AppError> {
    state.version_settings(&version_id)
}

/// 改单个版本的设置：只传要改的字段，`null` = 恢复跟随全局。
#[tauri::command]
pub fn version_settings_patch(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    patch: serde_json::Value,
) -> Result<xcl_service::version_settings::VersionSettingsView, AppError> {
    state.patch_version_settings(&version_id, &patch)
}

/// 版本占用与内容统计（目录大小、Mod / 存档 / 截图数量、上次启动）。
#[tauri::command]
pub fn version_stats(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<xcl_service::version_settings::VersionStats, AppError> {
    state.version_stats(&version_id)
}

/// 存自定义图标（PNG data URL，前端已缩到 128×128）。
#[tauri::command]
pub fn version_set_icon(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    data_url: String,
) -> Result<(), AppError> {
    state.set_version_icon(&version_id, &data_url)
}

/// 恢复默认图标。
#[tauri::command]
pub fn version_clear_icon(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<(), AppError> {
    state.clear_version_icon(&version_id)
}

/// 某个版本的隔离状态、原因与游戏目录。
#[tauri::command]
pub fn version_isolation(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<xcl_service::isolation::IsolationView, AppError> {
    state.version_isolation(&version_id)
}

/// 手动设置隔离；`isolate = null` 表示恢复跟随全局策略。
#[tauri::command]
pub fn version_set_isolation(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    isolate: Option<bool>,
) -> Result<xcl_service::isolation::IsolationView, AppError> {
    state.set_version_isolation(&version_id, isolate)
}

/// 用系统文件管理器打开版本相关的文件夹。
#[tauri::command]
pub fn version_open_folder(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder: xcl_service::folders::VersionFolder,
) -> Result<(), AppError> {
    state.open_version_folder(&version_id, folder)
}

/// 选一个文件夹（手动安装的「下载到自定义文件夹」）。
///
/// 用 `tauri-plugin-dialog` 的阻塞接口 + `spawn_blocking`：系统对话框本来
/// 就是阻塞的，放到阻塞线程里等不会卡住 Tauri 的异步运行时。
/// 只在 Rust 侧用它，所以 capabilities 不用加 `dialog:*` 权限。
#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let dialog = app.dialog().file();
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_folder())
        .await
        .map_err(|e| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开文件夹选择器失败",
                e.to_string(),
            )
        })?;

    let Some(path) = picked else {
        return Ok(None);
    };
    Ok(Some(path.to_string()))
}
