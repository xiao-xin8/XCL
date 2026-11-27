//! 游戏启动与启动会话命令。

use super::*;

/// 启动游戏。立刻返回 `running` 快照，之后日志与终态走 `launch://event`。
#[tauri::command]
pub async fn launch_start(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<LaunchStatus, AppError> {
    let state = Arc::clone(state.inner());
    // 缺 Java 时启动链路会自己开下载，那个任务也要推给统一的任务列表
    let app_for_downloads = app.clone();
    let sink: xcl_service::launch::LaunchSink = Arc::new(move |event: LaunchEvent| {
        let _ = app.emit(LAUNCH_EVENT, &event);
    });
    let downloads: ProgressSink = Arc::new(move |view| {
        let _ = app_for_downloads.emit(DOWNLOAD_EVENT, &view);
    });
    state.launch_start(&version_id, sink, downloads).await
}

/// 结束正在运行的游戏。参数可以是会话 id，也可以是版本 id。
#[tauri::command]
pub fn launch_stop(state: State<'_, Arc<AppState>>, target: String) -> bool {
    state.launch_stop(&target)
}

/// 当前在跑的会话。界面重新挂载时用它恢复状态。
#[tauri::command]
pub fn launch_sessions(state: State<'_, Arc<AppState>>) -> Vec<LaunchStatus> {
    state.launch_sessions()
}
