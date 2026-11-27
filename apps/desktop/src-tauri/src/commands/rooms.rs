//! 联机房间（云端目录）命令。
//!
//! 全部是转发：房间的真相在云端，本地只负责把结果搬给界面。
//! 唯一带逻辑的是 `room_open` —— 它要「取云端身份 → 扫端口 → 起房主进程」串起来，
//! 这三步都属于「开一间房」这一个动作，拆到前端反而会让界面知道太多细节。

use super::*;
use xcl_service::rooms::{JoinTicket, NewRoom, RoomPage, RoomPatch, RoomSummary};

/// 大厅列表。`query` 按房名模糊匹配，`onlineOnly` 只看房主在的。
#[tauri::command]
pub async fn rooms_list(
    state: State<'_, Arc<AppState>>,
    query: String,
    page: u32,
    online_only: bool,
) -> Result<RoomPage, AppError> {
    xcl_service::rooms::list(state.inner().as_ref(), &query, page, online_only).await
}

/// 我的房间（含离线，房号永久）。
#[tauri::command]
pub async fn rooms_mine(state: State<'_, Arc<AppState>>) -> Result<Vec<RoomSummary>, AppError> {
    xcl_service::rooms::mine(state.inner().as_ref()).await
}

/// 建房：房名 + 是否私有（私有必须带密码）+ 版本/加载器信息。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn room_create(
    state: State<'_, Arc<AppState>>,
    name: String,
    description: String,
    private: bool,
    password: String,
    game_version: String,
    loader: String,
    max_players: u16,
) -> Result<RoomSummary, AppError> {
    xcl_service::rooms::create(
        state.inner().as_ref(),
        NewRoom {
            name,
            description,
            private,
            password,
            game_version,
            loader,
            max_players,
        },
    )
    .await
}

/// 改名 / 改介绍 / 改密码 / 公私有 / 换网络密钥（`rotate` = 把已经拿到密钥的人请出去）。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn room_update(
    state: State<'_, Arc<AppState>>,
    no: String,
    name: Option<String>,
    description: Option<String>,
    private: Option<bool>,
    password: Option<String>,
    game_version: Option<String>,
    loader: Option<String>,
    max_players: Option<u16>,
    rotate: bool,
) -> Result<RoomSummary, AppError> {
    xcl_service::rooms::update(
        state.inner().as_ref(),
        &no,
        RoomPatch {
            name,
            description,
            private,
            password,
            game_version,
            loader,
            max_players,
            rotate,
        },
    )
    .await
}

/// 删除房间。房号 30 天内不再发出去。
#[tauri::command]
pub async fn room_delete(state: State<'_, Arc<AppState>>, no: String) -> Result<(), AppError> {
    xcl_service::rooms::delete(state.inner().as_ref(), &no).await
}

/// 房号 + 密码换组网信息（还没起进程）。
#[tauri::command]
pub async fn room_join(
    state: State<'_, Arc<AppState>>,
    no: String,
    password: String,
) -> Result<JoinTicket, AppError> {
    xcl_service::rooms::join(state.inner().as_ref(), &no, &password).await
}

/// 开房：向云端取这套房间的组网身份 → 扫本机游戏端口 → 起房主进程。
///
/// 端口扫不到也能开：房间先在线，等扫到（或手动 `connect_set_port`）再上报。
#[tauri::command]
pub async fn room_open(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    no: String,
    port: u16,
) -> Result<ConnectStateView, AppError> {
    let state = Arc::clone(state.inner());
    let ticket = xcl_service::rooms::host_ticket(&state, &no).await?;
    let sink = connect_state_sink(app);
    xcl_service::connect_session::start_host_ticket(&state, ticket, port, sink).await
}

/// 加入并起进程：云端票据 → 起加入方。
#[tauri::command]
pub async fn room_join_and_start(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    no: String,
    password: String,
) -> Result<ConnectStateView, AppError> {
    let state = Arc::clone(state.inner());
    let ticket = xcl_service::rooms::join(&state, &no, &password).await?;
    let sink = connect_state_sink(app);
    xcl_service::connect_session::start_guest_ticket(&state, ticket, sink).await
}

/// 房间详情（进入房间页时先拉一次，之后靠 `rooms://room` 推）。
#[tauri::command]
pub async fn room_get(
    state: State<'_, Arc<AppState>>,
    no: String,
) -> Result<RoomSummary, AppError> {
    xcl_service::rooms::get(state.inner().as_ref(), &no).await
}

/// 开始监听房间变化（长轮询，不是定时轮询）。
///
/// 循环必须跑在 Tokio 运行时里 —— 同步命令是在主线程上执行的，那里没有
/// 运行时，直接在命令体里起异步任务会把进程带崩（曾经如此）。
#[tauri::command]
pub fn rooms_watch(app: AppHandle, state: State<'_, Arc<AppState>>, no: String) {
    let generation = xcl_service::rooms::watch_generation();
    let sink: Arc<dyn Fn(RoomSummary) + Send + Sync> = Arc::new(move |room| {
        let _ = app.emit("rooms://room", &room);
    });
    tauri::async_runtime::spawn(xcl_service::rooms::watch_loop(
        Arc::clone(state.inner()),
        no,
        sink,
        generation,
    ));
}

/// 停止监听（离开房间时调）。
#[tauri::command]
pub fn rooms_unwatch() {
    xcl_service::rooms::unwatch();
}

/// 上传房间封面（WebP 字节，前端已经压好尺寸）。
#[tauri::command]
pub async fn room_cover(
    state: State<'_, Arc<AppState>>,
    no: String,
    bytes: Vec<u8>,
) -> Result<(), AppError> {
    xcl_service::rooms::upload_cover(state.inner().as_ref(), &no, &bytes).await
}
