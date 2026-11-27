//! 应用自更新命令。

use super::*;

/// 当前更新状态。界面重新挂载时用它恢复对话框。
#[tauri::command]
pub fn update_status(state: State<'_, Arc<AppState>>) -> UpdateView {
    state.update_view()
}

/// 更新日志。只用于展示，不验签；后端在本次进程里缓存。
#[tauri::command]
pub async fn update_changelog(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<ChangelogRelease>, AppError> {
    let state = Arc::clone(state.inner());
    state.update_changelog().await
}

/// 拉清单、验签、比版本。不写任何文件（强制更新状态除外，它必须落盘）。
///
/// `auto` = 启动时的自动检查：跳过过的版本不再打扰。
#[tauri::command]
pub async fn update_check(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    auto: Option<bool>,
) -> Result<UpdateView, AppError> {
    let state = Arc::clone(state.inner());
    state
        .update_check(auto.unwrap_or(false), update_sink(app))
        .await
}

/// 忽略某个版本。之后自动检查不再提它（强制更新不受影响）。
#[tauri::command]
pub fn update_skip(
    state: State<'_, Arc<AppState>>,
    version: String,
) -> Result<UpdateView, AppError> {
    state.update_skip(&version)
}

/// 下载更新包到安装目录。后台跑，进度走 `update://state`。
#[tauri::command]
pub async fn update_download(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<UpdateView, AppError> {
    let state = Arc::clone(state.inner());
    state.update_download(update_sink(app)).await
}

/// 取消下载。只有正在下载/校验时才有效。
#[tauri::command]
pub fn update_cancel(state: State<'_, Arc<AppState>>) -> bool {
    state.update_cancel()
}

/// 重启并更新。
///
/// helper 起来之后必须尽快退出主进程 —— 它在等这个 PID。所以这里
/// 先返回给前端（让"正在重启"的提示能画出来），再延迟一点退出。
/// 不能用 `std::process::exit`：那会跳过窗口状态保存和配置落盘。
#[tauri::command]
pub async fn update_apply(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    state.update_apply().await?;

    let handle = app.clone();
    std::thread::spawn(move || {
        // 300ms 够 IPC 把返回值送到前端；再长 helper 那边就开始等得不耐烦了
        std::thread::sleep(std::time::Duration::from_millis(300));
        handle.exit(0);
    });
    Ok(())
}

fn update_sink(app: AppHandle) -> UpdateSink {
    Arc::new(move |view| {
        // 前端可能已经关掉对话框，事件发不出去也无所谓
        let _ = app.emit(UPDATE_EVENT, &view);
    })
}
