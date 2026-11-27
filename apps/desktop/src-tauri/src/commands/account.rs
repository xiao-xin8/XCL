//! 本机账号（离线 / 微软 / 第三方）与当前皮肤命令。

use super::*;

/// 所有账号（按添加顺序）。脱敏视图，不含密码与 token。
///
/// 读列表前先把「XCL 账号」对齐一次：登录了就该有、登出了就不该在。
/// 同步失败不拦着展示 —— 拿到什么给什么，比整个列表报错强。
#[tauri::command]
pub async fn account_list(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<xcl_service::auth::AccountView>, AppError> {
    if let Err(err) = xcl_service::auth::sync_xcl_account(state.inner()).await {
        tracing::warn!(error = %err, "同步 XCL 账号失败");
    }
    Ok(state.accounts())
}

/// 自家 Yggdrasil 认证地址（`…/mcapi`）。没注入账号服务时返回 `None`。
///
/// 前端拿它识别「添加第三方账号时填的是不是我们自己的地址」，
/// 命中就直接转去登录 XCL 账号，不再问邮箱密码。
#[tauri::command]
pub fn xcl_auth_server() -> Option<String> {
    xcl_service::auth::xcl_ygg_url()
}

/// 添加离线账号并切为当前。
#[tauri::command]
pub fn account_add_offline(
    state: State<'_, Arc<AppState>>,
    name: String,
) -> Result<xcl_service::auth::AccountView, AppError> {
    state.add_offline_account(&name)
}

/// 登录第三方账号（Yggdrasil / authlib-injector）。
///
/// 多角色账号且没传 `profileId` 时返回 `NeedProfile`，前端选一个后
/// 带着 `profileId` 再调一次。
#[tauri::command]
pub async fn account_add_authlib(
    state: State<'_, Arc<AppState>>,
    server_url: String,
    email: String,
    password: String,
    profile_id: Option<String>,
    remember_password: Option<bool>,
) -> Result<xcl_service::auth::AuthlibLoginOutcome, AppError> {
    let outcome = state
        .add_authlib_account(
            &server_url,
            &email,
            &password,
            profile_id.as_deref(),
            remember_password.unwrap_or(false),
        )
        .await?;
    // 账号已入库；登录组件在后台预取。失败只记日志，启动前会再保证一次。
    if matches!(
        &outcome,
        xcl_service::auth::AuthlibLoginOutcome::LoggedIn(_)
    ) {
        let state = Arc::clone(state.inner());
        let _ = tauri::async_runtime::spawn(async move {
            if let Err(err) = state.prefetch_authlib_jar().await {
                tracing::warn!(error = %err, "预下载 authlib-injector 失败，启动时会重试");
            }
        });
    }
    Ok(outcome)
}

/// 微软登录第一步：取设备码。
///
/// 返回验证码与输码网址，前端展示后定时调 `account_msa_poll` 等结果。
/// 已有进行中的登录会被顶掉（重新点登录 = 重来一轮）。
#[tauri::command]
pub async fn account_msa_begin(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::auth::MsaLoginStart, AppError> {
    state.msa_begin().await
}

/// 微软登录轮询。没到点直接回 `waiting`（节奏由后端把关，前端随便 tick）。
///
/// `done` 时账号已入库并置为当前。错误即终止（取消/过期/封禁……）；
/// 网络抖动由后端容忍，不会冒出来。
#[tauri::command]
pub async fn account_msa_poll(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::auth::MsaPollView, AppError> {
    state.msa_poll().await
}

/// 取消进行中的微软登录（关弹窗）。
#[tauri::command]
pub fn account_msa_cancel(state: State<'_, Arc<AppState>>) {
    state.msa_cancel();
}

/// 设置离线账号的默认皮肤模型（Steve / Alex）。
#[tauri::command]
pub fn account_set_skin_model(
    state: State<'_, Arc<AppState>>,
    id: String,
    model: xcl_service::skin::SkinModel,
) -> Result<xcl_service::auth::AccountView, AppError> {
    state.set_offline_skin_model(&id, model)
}

/// 切换当前账号。
#[tauri::command]
pub fn account_set_active(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<xcl_service::auth::AccountView, AppError> {
    state.set_active_account(&id)
}

/// 刷新账号的登录凭据。按类型分派：第三方（需登录时存了密码）、
/// 微软（静默续期，轮换 token 会自动落盘）。
#[tauri::command]
pub async fn account_refresh(
    state: State<'_, Arc<AppState>>,
    id: String,
) -> Result<xcl_service::auth::AccountView, AppError> {
    state.refresh_account(&id).await
}

/// 删除账号（会先在服务器侧登出，失败也删）。
#[tauri::command]
pub async fn account_remove(state: State<'_, Arc<AppState>>, id: String) -> Result<(), AppError> {
    state.remove_account(&id).await
}

/// 当前（或指定）账号的皮肤渲染数据，供前端 3D 渲染。
///
/// 位图是 base64（PNG），前端直接拼 dataURL。拉取失败会自动回落到内置
/// 默认皮肤，所以这个命令不会因为网络问题失败。
///
/// `force` 为真时绕过两层缓存（地址索引 + 位图），点「刷新登录」后
/// 前端拿它立刻重拉一次。
#[tauri::command]
pub async fn skin_current(
    state: State<'_, Arc<AppState>>,
    account_id: Option<String>,
    force: Option<bool>,
) -> Result<xcl_service::skin::SkinRender, AppError> {
    Ok(state
        .skin_render(account_id.as_deref(), force.unwrap_or(false))
        .await)
}
