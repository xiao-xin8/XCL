//! 联机组件与房间命令。

use super::*;

/// 联机组件是否就绪。前端据此决定「只显示下载」还是「显示创建/加入房间」。
#[tauri::command]
pub fn connect_module_status(state: State<'_, Arc<AppState>>) -> ConnectModuleStatus {
    state.connect_module_status()
}

/// 扫本机 Minecraft 正在监听的端口。
#[tauri::command]
pub fn connect_scan_port() -> Vec<u16> {
    xcl_service::connect::scan_minecraft_ports()
}

/// 房主扫到 / 手填了游戏端口：更新端口并重新上报云端。
#[tauri::command]
pub async fn connect_set_port(port: u16) -> Result<ConnectStateView, AppError> {
    xcl_service::connect_session::set_host_port(port).await
}

pub(super) fn connect_state_sink(app: AppHandle) -> ConnectStateSink {
    Arc::new(move |view| {
        let _ = app.emit(CONNECT_STATE_EVENT, &view);
    })
}

/// 停掉联机会话。
#[tauri::command]
pub async fn connect_stop(app: AppHandle) -> ConnectStateView {
    let view = xcl_service::connect_session::stop().await;
    let _ = app.emit(CONNECT_STATE_EVENT, &view);
    view
}

/// 取当前状态（切页回来时补一次）。
#[tauri::command]
pub async fn connect_state() -> ConnectStateView {
    xcl_service::connect_session::current_state().await
}

/// 联机模块的日志（尾部 256 KB）。排障材料：前端弹窗展示 + 一键复制。
#[tauri::command]
pub fn connect_log(state: State<'_, Arc<AppState>>) -> Result<String, AppError> {
    xcl_service::connect_session::read_log_tail(state.inner().as_ref(), 256 * 1024)
}

/// 下载并安装联机组件。
///
/// 进度走下载球那套事件，装完/失败再补一条状态事件 —— 前端只认 `ready`。
#[tauri::command]
pub async fn connect_module_install(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<TaskView, AppError> {
    let state = Arc::clone(state.inner());

    let sink: ProgressSink = {
        let app = app.clone();
        Arc::new(move |view| {
            let _ = app.emit(DOWNLOAD_EVENT, &view);
        })
    };
    let status_sink: Arc<dyn Fn(ConnectModuleStatus) + Send + Sync> = Arc::new(move |status| {
        let _ = app.emit(CONNECT_MODULE_EVENT, &status);
    });

    state.connect_module_install(sink, status_sink).await
}
