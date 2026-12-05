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

/// 积分任务中心总览（`/v1/points/tasks`）。
///
/// 带副作用：服务端会顺带结算「每日在线」和「在线时长」奖励，前端只该在
/// 进页面时调一次，别放进带缓存的轮询里。
#[tauri::command]
pub async fn connect_account_points_tasks(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::connect_account::PointsTasks, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::points_tasks(&state).await
}

/// 每日签到。重复签到由服务端返回 `already`，不当错误。
#[tauri::command]
pub async fn connect_account_points_checkin(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::connect_account::CheckinResult, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::points_checkin(&state).await
}

/// 积分账户总览（余额、累计、改名卡）。
#[tauri::command]
pub async fn connect_account_points_overview(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::connect_account::PointsOverview, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::points_overview(&state).await
}

/// 兑换目录。
#[tauri::command]
pub async fn connect_account_points_catalog(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<xcl_service::connect_account::CatalogItem>, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::points_catalog(&state).await
}

/// 我的仓库。
#[tauri::command]
pub async fn connect_account_points_vault(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<xcl_service::connect_account::VaultItem>, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::points_vault(&state).await
}

/// 兑换一件（余额不足时服务端回 `insufficient`）。
#[tauri::command]
pub async fn connect_account_points_redeem(
    state: State<'_, Arc<AppState>>,
    item: String,
) -> Result<xcl_service::connect_account::RedeemResult, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::points_redeem(&state, &item).await
}

/// 可发货的服务器。
#[tauri::command]
pub async fn connect_account_points_delivery_servers(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<xcl_service::connect_account::DeliveryServer>, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::points_delivery_servers(&state).await
}

/// 把仓库里的游戏物品发到指定服务器。
#[tauri::command]
pub async fn connect_account_points_send_item(
    state: State<'_, Arc<AppState>>,
    item_id: String,
    server_id: String,
) -> Result<xcl_service::connect_account::SendItemResult, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::points_send_item(&state, &item_id, &server_id).await
}

/// 用改名卡改名。成功后服务端已作废全部登录态，前端要跟着登出。
#[tauri::command]
pub async fn connect_account_points_rename(
    state: State<'_, Arc<AppState>>,
    profile_id: String,
    new_name: String,
) -> Result<xcl_service::connect_account::RenameResult, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::points_rename(&state, &profile_id, &new_name).await
}
