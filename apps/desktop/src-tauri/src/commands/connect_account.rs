//! XCL 账号（登录 / 资料 / 桥接 / 统计）命令。

use super::*;

/// 当前登录状态。联机页打开时先问一次，决定显示登录卡还是创建/加入。
#[tauri::command]
pub fn connect_account_state(state: State<'_, Arc<AppState>>) -> AccountView {
    xcl_service::connect_account::state(state.inner())
}

/// 登录。成功即落盘，前端拿到的是脱敏后的视图。
#[tauri::command]
pub async fn connect_account_login(
    state: State<'_, Arc<AppState>>,
    username: String,
    password: String,
) -> Result<AccountView, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::login(&state, &username, &password).await
}

/// 注册。内部会算一次人机验证（约 0.3~1 秒），邮箱必须已经收过验证码。
#[tauri::command]
pub async fn connect_account_register(
    state: State<'_, Arc<AppState>>,
    username: String,
    password: String,
    email: String,
    code: String,
) -> Result<AccountView, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::register(&state, &username, &password, &email, &code).await
}

/// 发送邮箱验证码。`purpose` = `register`（注册）或 `reset`（找回密码）。
#[tauri::command]
pub async fn connect_account_send_code(email: String, purpose: String) -> Result<(), AppError> {
    xcl_service::connect_account::send_email_code(&email, &purpose).await
}

/// 用邮箱验证码重置密码（不需要登录，也不需要旧密码）。
#[tauri::command]
pub async fn connect_account_reset_password(
    email: String,
    code: String,
    password: String,
) -> Result<(), AppError> {
    xcl_service::connect_account::reset_password(&email, &code, &password).await
}

/// 登出。本地一定清干净，服务端那一步失败也不影响。
#[tauri::command]
pub async fn connect_account_logout(state: State<'_, Arc<AppState>>) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::logout(&state).await
}

/// 向服务端确认登录态是否还有效，顺便刷新过期时间。
#[tauri::command]
pub async fn connect_account_refresh(
    state: State<'_, Arc<AppState>>,
) -> Result<AccountView, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::refresh(&state).await
}

/// 向服务端确认登录态（只读，不延长有效期）。
///
/// 桥接对未授权的连接一个字节都不回，所以「我的登录还在不在」只能主动问。
/// 进联机页时调一次：401 就把本地清掉，界面自然回到登录卡。
#[tauri::command]
pub async fn connect_account_check(
    state: State<'_, Arc<AppState>>,
) -> Result<AccountView, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::check(&state).await
}

/// 账号详情页的完整资料（`/v1/auth/me`），不含令牌。
#[tauri::command]
pub async fn connect_account_profile(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::connect_account::ProfileView, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::profile(&state).await
}

/// 当前账号的桥接地址（账号页「服务器」那一组展示用）。
#[tauri::command]
pub fn connect_account_bridge(state: State<'_, Arc<AppState>>) -> Option<String> {
    xcl_service::connect_account::bridge_addr(state.inner())
}

/// 修改密码：旧密码 + 新密码（服务端会作废其它设备的登录态）。
#[tauri::command]
pub async fn connect_account_change_password(
    state: State<'_, Arc<AppState>>,
    old_password: String,
    new_password: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::change_password(&state, &old_password, &new_password).await
}

/// 当前账号在各游戏服的统计（在线、位置、时长、背包等）。
#[tauri::command]
pub async fn connect_account_server_stats(
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::server_stats(&state).await
}
