//! XCL 联机账号：我们自己的账号，用来「进节点」。
//!
//! 与 `crate::auth` 的区别要说清楚，两者的名字都很像但完全不是一回事：
//!
//! | 模块 | 管什么 | 用来干什么 | 存在哪 |
//! |---|---|---|---|
//! | `auth` | Minecraft 账号（离线 / Yggdrasil / 第三方） | 进游戏、拿皮肤 | `<root>/accounts.toml` |
//! | 本模块 | 联机服务账号（用户名 + 密码） | 进节点、开房、加入房间 | `<root>/connect/account.json` |
//!
//! 节点桥接只认本模块发出的令牌 —— 没登录就拿不到令牌，连不上节点。
//! 所以界面上它是联机功能的前置：没登录就没有「创建 / 加入房间」。
//!
//! 令牌是服务端用 Ed25519 签的，客户端只负责保存和出示，不解析、不校验——
//! 校验在节点上（离线验签，不回调 HTTP）。客户端要是自己判一遍，等于多一份
//! 可能过期的逻辑，还给了「本地改个文件就以为登录了」的错觉。

use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use xcl_core::AppError;

use crate::AppState;

/// 账号服务地址是构建期注入的（`bake.toml` → `build.rs`），不读配置文件。
///
/// 启动时 `AppState::init` 把它灌进 [`CONFIGURED_SERVER`]，下面那些
/// 不接 `AppState` 的小函数才拿得到（它们全是内部工具，传一遍参数纯噪音）。
static CONFIGURED_SERVER: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// 把配置里的账号服务地址交给本模块。只有第一次调用生效。
pub(crate) fn configure_server(url: &str) {
    let _ = CONFIGURED_SERVER.set(url.trim().trim_end_matches('/').to_string());
}

/// 单次请求超时。登录、注册都是几 KB 的小请求，15 秒足够跨洋打个来回。
const TIMEOUT: Duration = Duration::from_secs(15);

/// 注册时算工作量证明的上限。20 bit 正常 0.3~1 秒；给到 30 秒是防老机器，
/// 真超了说明服务端难度被人调过，直接报错比无限转圈强。
const POW_DEADLINE: Duration = Duration::from_secs(30);

/// 账号文件的相对位置（相对数据根）。
const ACCOUNT_FILE: &str = "connect/account.json";

/// 前端看到的账号状态。
///
/// 故意只有「有没有登录、叫什么、什么时候过期」——不暴露 token。
/// 前端不需要 token，也绝不该有机会把它写进日志或界面。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub signed_in: bool,
    pub username: Option<String>,
    pub user_id: Option<i64>,
    /// 令牌过期时间（Unix 秒）。0 表示没登录。
    pub expires_at: i64,
    /// 当前连的服务地址，界面上显示出来，省得对着本地/线上猜。
    pub server: String,
}

impl AccountView {
    fn signed_out(server: String) -> Self {
        Self {
            signed_in: false,
            username: None,
            user_id: None,
            expires_at: 0,
            server,
        }
    }
}

/// 账号详情页用的完整资料。只放能安全展示给前端的字段，不含令牌。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProfileView {
    pub id: i64,
    pub uuid: String,
    pub username: String,
    pub email: String,
    /// 注册时间（Unix 秒）
    pub created_at: i64,
    /// 上次登录时间（Unix 秒）
    pub last_login_at: i64,
}

/// 落盘的会话缓存。只有这几个字段，别往里加密码之类的东西——
/// 密码只在登录那一次过内存，本地一个字节都不留。
///
/// 权威在云端：账号资料（用户名、UUID、邮箱、注册时间）一律以
/// `GET /v1/auth/me` 为准；这里的 `username` / `user_id` 只是登录响应的
/// 快照，供联机页等「先显示个名字」用，界面不要拿它兜底当资料。
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Stored {
    token: String,
    expires_at: i64,
    /// 缓存：资料以 `/v1/auth/me` 为准。
    user_id: i64,
    /// 缓存：资料以 `/v1/auth/me` 为准。
    username: String,
    /// 服务端下发的桥接地址（`host:port`）。
    ///
    /// 账号接口挂在 Cloudflare 后面，桥接是裸 TCP —— 两者地址不同，
    /// 所以这个值得由服务端在登录时告诉我们，客户端不能自己拿账号域名加端口去猜。
    /// 老版本的账号文件没有这一项，`Option` 会让它自然变成 `None`。
    bridge: Option<String>,
}

/// 服务端的会话响应（`/v1/auth/login` 与 `/v1/auth/register` 同构）。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionResponse {
    token: String,
    expires_at: i64,
    user: UserResponse,
    /// 桥接地址。空/缺失时回退到「账号服务主机名 + 11010」。
    #[serde(default)]
    bridge: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct UserResponse {
    id: i64,
    username: String,
    #[serde(default)]
    uuid: String,
    #[serde(default)]
    email: String,
    #[serde(default)]
    created_at: i64,
    #[serde(default)]
    last_login_at: i64,
}

/// 服务端的错误体。
#[derive(Debug, Deserialize)]
struct ErrorResponse {
    #[allow(dead_code)]
    code: String,
    message: String,
}

/// 挑战接口的响应。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CaptchaChallenge {
    provider: String,
    challenge: Option<String>,
    difficulty: Option<u32>,
}

// ---------- 状态 ----------

/// 现在登录着没有。
pub fn state(state: &AppState) -> AccountView {
    let server = server();
    let Some(stored) = read_stored(state) else {
        return AccountView::signed_out(server);
    };
    // 过期就算没登录：本地先用时间判，省一次网络请求。
    // 真正的权威判定在节点上（服务端会验签 + 查会话），这里只是别让界面骗人。
    if stored.expires_at <= now() {
        return AccountView::signed_out(server);
    }
    AccountView {
        signed_in: true,
        username: Some(stored.username),
        user_id: Some(stored.user_id),
        expires_at: stored.expires_at,
        server,
    }
}

/// 当前令牌。没登录或已过期返回 `None`。
///
/// 联机会话建立前要用它——但仅用于本地代理出示，不传给 easytier。
pub fn token(state: &AppState) -> Option<String> {
    let stored = read_stored(state)?;
    (stored.expires_at > now()).then_some(stored.token)
}

/// 用当前会话换来的 MC 外置登录令牌。
#[derive(Debug, Clone)]
pub struct IssuedYgg {
    pub access_token: String,
    pub client_token: String,
    pub uuid: String,
    pub name: String,
}

/// 服务端 `/v1/auth/yggdrasil` 的返回体。
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct YggIssueResponse {
    access_token: String,
    client_token: String,
    selected_profile: YggIssueProfile,
}

#[derive(Debug, Deserialize)]
struct YggIssueProfile {
    id: String,
    name: String,
}

/// 拿当前会话直接换一张 MC 令牌（不需要密码）。
///
/// 用途是把 XCL 账号当游戏账号：会话有效就证明身份，服务端直接签。
/// 所以启动器本地不需要留密码 —— 丢的只是「拿令牌的权利」，
/// 联机会话本身过期了，重新登录一次就又能换。
pub async fn issue_ygg_token(state: &AppState) -> Result<IssuedYgg, AppError> {
    let token = token(state).ok_or_else(|| {
        AppError::new(
            xcl_core::ErrorCode::Unauthorized,
            "还没有登录 XCL 账号",
            "登录之后才能创建游戏身份",
        )
        .with_hint("在联机页登录，或用「添加账号 → 第三方账号」填自家认证地址")
    })?;
    let url = format!("{}/v1/auth/yggdrasil", require_server()?);
    let resp = client()
        .post(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&token)
        .json(&serde_json::json!({}))
        .send()
        .await
        .map_err(|err| network_error("获取游戏令牌", err))?;
    let issued: YggIssueResponse = parse_json(resp).await?;
    Ok(IssuedYgg {
        access_token: issued.access_token,
        client_token: issued.client_token,
        uuid: issued.selected_profile.id,
        name: issued.selected_profile.name,
    })
}

// ---------- 登录 / 注册 / 登出 ----------

/// 登录。
pub async fn login(state: &AppState, username: &str, password: &str) -> Result<AccountView, AppError> {
    let (username, password) = check_credentials(username, password, false)?;
    let body = serde_json::json!({
        "username": username,
        "password": password,
        "deviceName": device_name(),
    });
    let resp = post("auth/login", body, None).await?;
    let view = finish_login(state, resp)?;
    sync_xcl_account(state).await;
    Ok(view)
}

/// 注册。先拿验证码那一步单独发（`send_email_code`），这里只负责把
/// 用户名 / 密码 / 邮箱 / 验证码一起交给服务端。
///
/// 人机验证由后端自己算：领题 → 解出 nonce → 一起提交，前端看不到这层。
pub async fn register(
    state: &AppState,
    username: &str,
    password: &str,
    email: &str,
    code: &str,
) -> Result<AccountView, AppError> {
    let (username, password) = check_credentials(username, password, true)?;
    let email = check_email(email)?;
    let code = check_code(code)?;
    let proof = captcha_proof().await?;

    let body = serde_json::json!({
        "username": username,
        "password": password,
        "email": email,
        "emailCode": code,
        "deviceName": device_name(),
        "captcha": proof,
    });
    let resp = post("auth/register", body, None).await?;
    let view = finish_login(state, resp)?;
    sync_xcl_account(state).await;
    Ok(view)
}

/// 发一封验证码邮件。`purpose` 是 `register` 或 `reset`。
///
/// 服务端对「发不发」有自己的判断（已注册的邮箱不发注册码），
/// 所以这里成功只代表「请求被接受」，不代表邮件一定到。
pub async fn send_email_code(email: &str, purpose: &str) -> Result<(), AppError> {
    let email = check_email(email)?;
    let proof = captcha_proof().await?;
    post_ok(
        "auth/email/code",
        serde_json::json!({ "email": email, "purpose": purpose, "captcha": proof }),
    )
    .await
}

/// 用邮箱验证码重置密码。不登录也能调 —— 这正是「找回密码」。
pub async fn reset_password(email: &str, code: &str, password: &str) -> Result<(), AppError> {
    let email = check_email(email)?;
    let code = check_code(code)?;
    if password.chars().count() < 8 {
        return Err(AppError::validation("密码太短", "至少 8 个字符")
            .with_hint("忘记密码时也只能用这种方式重设，别设太简单的"));
    }
    if password.chars().count() > 128 {
        return Err(AppError::validation("密码太长", "最多 128 个字符"));
    }
    post_ok(
        "auth/password/reset",
        serde_json::json!({ "email": email, "code": code, "password": password }),
    )
    .await
}

/// 已登录状态下改密码（`POST /v1/auth/password`，Bearer）。
///
/// 服务端会作废「除本次之外」的全部登录态：当前这台不受影响，别的设备上
/// 的旧令牌立刻失效；MC 外置登录令牌会被全清。改完不需要重新登录。
pub async fn change_password(
    state: &AppState,
    old_password: &str,
    new_password: &str,
) -> Result<(), AppError> {
    if old_password.is_empty() {
        return Err(AppError::validation("请输入当前密码", "用来确认这次修改是本人操作"));
    }
    if new_password.chars().count() < 8 {
        return Err(AppError::validation("新密码太短", "至少 8 个字符"));
    }
    if new_password.chars().count() > 128 {
        return Err(AppError::validation("新密码太长", "最多 128 个字符"));
    }
    if old_password == new_password {
        return Err(AppError::validation("新密码和原密码一样", "换一个没在用的密码"));
    }

    let (base, token) = token_or_err(state, "修改密码")?;
    let resp = client()
        .post(format!("{base}/v1/auth/password"))
        .timeout(TIMEOUT)
        .bearer_auth(token)
        .json(&serde_json::json!({
            "oldPassword": old_password,
            "newPassword": new_password,
        }))
        .send()
        .await
        .map_err(|err| network_error("修改密码", err))?;

    match resp.status().as_u16() {
        401 => {
            remove_file(state);
            crate::auth::forget_xcl_account(state);
            Err(AppError::new(
                xcl_core::ErrorCode::Unauthorized,
                "登录已经失效",
                "重新登录一次就能修改密码",
            ))
        }
        // 改密接口的 403 只有「原密码不对」这一种
        403 => Err(AppError::validation("原密码不对", "请重新输入当前正在使用的密码")),
        _ => {
            let _: serde_json::Value = parse_json(resp).await?;
            Ok(())
        }
    }
}

/// 登录态变化后把 XCL 账号同步出来（登录后要有、登出后要没）。
///
/// 失败只记日志：联机登录本身已经成功了，不该因为游戏身份没长出来就报错 ——
/// 下次打开账号页还会再同步一次。
async fn sync_xcl_account(state: &AppState) {
    if let Err(err) = crate::auth::sync_xcl_account(state).await {
        tracing::warn!(error = %err, "同步 XCL 账号失败");
    }
}

/// 登出。即使服务端拒绝也要把本地清掉 —— 意图是「不再登录」，
/// 服务端那一步只是尽量把会话作废，失败不影响本地。
pub async fn logout(state: &AppState) -> Result<(), AppError> {
    let stored = read_stored(state);
    if let Some(stored) = stored.as_ref()
        && !stored.token.is_empty()
    {
        let _ = post_empty("auth/logout", &stored.token).await;
    }
    remove_file(state);
    // 账号跟着登录态走：登出了就不该还能拿它启动
    crate::auth::forget_xcl_account(state);
    Ok(())
}

/// 向服务端确认令牌还有效，顺便刷新一次过期时间。
///
/// 不做定时轮询：只在打开联机页时调一次，失败就按「未登录」展示。
pub async fn refresh(state: &AppState) -> Result<AccountView, AppError> {
    let Some(stored) = read_stored(state) else {
        return Ok(AccountView::signed_out(server()));
    };
    let resp = post("auth/refresh", serde_json::json!({}), Some(&stored.token)).await;
    match resp {
        Ok(resp) => {
            let view = finish_login(state, resp)?;
            sync_xcl_account(state).await;
            Ok(view)
        }
        Err(err) => {
            // 401 说明会话真没了（被封、别处退出、过期），本地必须跟着清；
            // 网络失败则保留本地令牌，下次还能用。
            if err.code == xcl_core::ErrorCode::Unauthorized {
                remove_file(state);
                crate::auth::forget_xcl_account(state);
                return Ok(AccountView::signed_out(server()));
            }
            Err(err)
        }
    }
}

/// 提前多久续期。剩不到七天就用一次 `/auth/refresh`，免得玩家玩到一半令牌过期。
const RENEW_BEFORE: i64 = 7 * 24 * 3600;

/// 向服务端确认登录态是否还有效（只读，不延长有效期）。
///
/// 为什么必须有这一步：桥接对未授权的连接一个字节都不回 —— 令牌过期、被封、
/// 在别处退出之后，玩家能看到的只有「连不上」，永远不知道是登录没了。
/// 所以进联机页时主动问一次：401 就是真失效，本地清掉、界面切回登录卡。
///
/// 用 `/auth/me` 而不是 `/auth/refresh`：refresh 会把有效期往后推 30 天，
/// 每进一次页面就推一次，等于令牌永不过期 —— 那不是我们想要的。
pub async fn check(state: &AppState) -> Result<AccountView, AppError> {
    let Some(stored) = read_stored(state) else {
        return Ok(AccountView::signed_out(server()));
    };
    // 本地已经过期就不必出网，直接当作没登录
    if stored.expires_at <= now() {
        remove_file(state);
        crate::auth::forget_xcl_account(state);
        return Ok(AccountView::signed_out(server()));
    }

    let url = format!("{}/v1/auth/me", require_server()?);
    let resp = client()
        .get(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&stored.token)
        .send()
        .await
        .map_err(|err| network_error("确认登录态", err))?;

    if resp.status().as_u16() == 401 {
        remove_file(state);
        crate::auth::forget_xcl_account(state);
        return Ok(AccountView::signed_out(server()));
    }

    let user: UserResponse = parse_json(resp).await?;

    // 快到期就顺手续一次（服务端会把有效期推后 30 天）。
    // 只在「进联机页」这个时机做，不做定时轮询 —— 桌面应用没必要常驻心跳。
    // 续期失败（网络抖动）就当没事发生，原来的令牌还能用几天。
    if stored.expires_at - now() < RENEW_BEFORE {
        if let Ok(fresh) = refresh(state).await {
            return Ok(fresh);
        }
    }

    // 登录态确认有效，顺手把 XCL 账号对齐一次（老版本升级上来的缺这条）
    sync_xcl_account(state).await;

    Ok(AccountView {
        signed_in: true,
        username: Some(user.username),
        user_id: Some(user.id),
        expires_at: stored.expires_at,
        server: server(),
    })
}

/// 账号详情页：读完整资料（`/v1/auth/me`），只展示，不续期。
///
/// 只有 401 才清本地登录态；网络失败保留令牌，界面显示错误让玩家重试。
pub async fn profile(state: &AppState) -> Result<ProfileView, AppError> {
    let Some(stored) = read_stored(state) else {
        return Err(AppError::new(
            xcl_core::ErrorCode::Unauthorized,
            "还没有登录 XCL 账号",
            "登录之后才能查看账号资料",
        ));
    };
    let url = format!("{}/v1/auth/me", require_server()?);
    let resp = client()
        .get(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&stored.token)
        .send()
        .await
        .map_err(|err| network_error("读取账号资料", err))?;
    if resp.status().as_u16() == 401 {
        remove_file(state);
        crate::auth::forget_xcl_account(state);
        return Err(AppError::new(
            xcl_core::ErrorCode::Unauthorized,
            "登录已经失效",
            "重新登录一次就能继续查看账号资料",
        ));
    }
    let user: UserResponse = parse_json(resp).await?;
    Ok(ProfileView {
        id: user.id,
        uuid: user.uuid,
        username: user.username,
        email: user.email,
        created_at: user.created_at,
        last_login_at: user.last_login_at,
    })
}

/// 账号维度的游戏服统计（`/v1/account/server-stats`）。
///
/// 直接透传服务端的 JSON：`stats` 是以服务器 id 为键的动态对象，
/// 再叠一个 `total` 汇总，强类型反而累赘。前端按官网那套结构渲染。
/// 只有 401 才清本地登录态；网络失败保留令牌，界面给重试入口。
pub async fn server_stats(state: &AppState) -> Result<serde_json::Value, AppError> {
    let Some(stored) = read_stored(state) else {
        return Err(AppError::new(
            xcl_core::ErrorCode::Unauthorized,
            "还没有登录 XCL 账号",
            "登录之后才能查看游戏服数据",
        ));
    };
    let url = format!("{}/v1/account/server-stats", require_server()?);
    let resp = client()
        .get(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&stored.token)
        .send()
        .await
        .map_err(|err| network_error("读取服务器数据", err))?;
    if resp.status().as_u16() == 401 {
        remove_file(state);
        crate::auth::forget_xcl_account(state);
        return Err(AppError::new(
            xcl_core::ErrorCode::Unauthorized,
            "登录已经失效",
            "重新登录一次就能继续查看游戏服数据",
        ));
    }
    parse_json(resp).await
}

// ---------- 积分 / 签到 ----------
//
// 规则全在服务端：连签周期、每档奖励、每日上限、时长换算都由接口下发，
// 这里一个数值都不写死 —— 改经济体系不该牵动客户端。

/// 任务中心（`GET /v1/points/tasks`）。
///
/// 这个接口带副作用：进页面时服务端会顺手结算「每日在线」与「在线时长」奖励，
/// 所以前端既不能长缓存，也不能在重挂时重复调用（见 `PointsTasksSection`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointsTasks {
    pub points: i64,
    pub total_earned: i64,
    pub checkin_count: i64,
    pub streak_days: i64,
    pub already_checkin_today: bool,
    pub tasks: PointsTaskList,
    pub rename_cards: i64,
    pub rename_card_cost: i64,
    /// 最近 20 条，新到旧；更早的由服务端保留 90 天后自行清理。
    pub history: Vec<PointsLedgerRow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointsTaskList {
    pub checkin: CheckinTask,
    pub public_texture: PublicTextureTask,
    pub online: OnlineTask,
    pub playtime: PlaytimeTask,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckinTask {
    pub done: bool,
    pub streak: i64,
    /// 连签周期（当前 7 天）。
    pub cycle: i64,
    pub base_points: i64,
    pub bonus_points: i64,
    /// 本轮已签天数（`streak % cycle`，满一轮归零）。
    pub progress: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicTextureTask {
    pub count: i64,
    pub max: i64,
    pub points_each: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnlineTask {
    pub done: bool,
    pub points: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlaytimeTask {
    pub total_sec: i64,
    /// 已经发过奖励的时长水位（只增不回退）。
    pub awarded_sec: i64,
    pub points_per_chunk: i64,
    pub chunk_sec: i64,
    /// 本次进页面刚补发的分（没有就是 0）。
    pub gained_now: i64,
}

/// 一条积分流水。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointsLedgerRow {
    pub amount: i64,
    /// `checkin` / `streak_bonus` / `public_texture` / `online` / `playtime` /
    /// `admin_grant` / `redeem`。前端只做中文映射，不认识的原样显示。
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub note: Option<String>,
    /// Unix 毫秒（与其它接口的秒不同，这里按服务端原样给）。
    ///
    /// 服务端这个字段叫 `created_at`（snake），前端按项目惯例用 camelCase，
    /// 所以只给反序列化换名，序列化仍走容器的 camelCase。
    #[serde(rename(deserialize = "created_at"))]
    pub created_at: i64,
}

/// 一次签到的结果。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckinResult {
    pub ok: bool,
    /// 已经签过（服务端回 200，不是错误）。
    #[serde(default)]
    pub already: bool,
    #[serde(default)]
    pub gained: i64,
    #[serde(default)]
    pub streak: i64,
    #[serde(default)]
    pub bonus: bool,
    pub points: i64,
    #[serde(default)]
    pub checkin_count: i64,
    #[serde(default)]
    pub streak_days: i64,
}

/// 任务中心总览。会顺带结算奖励，所以调用方要当作「一次性动作」用。
pub async fn points_tasks(state: &AppState) -> Result<PointsTasks, AppError> {
    let (base, token) = token_or_err(state, "查看积分任务")?;
    let url = format!("{base}/v1/points/tasks");
    authed_json(
        state,
        client().get(&url).bearer_auth(token),
        "读取积分任务",
    )
    .await
}

/// 每日签到。重复签到也返回成功结构（`already = true`），不当错误处理。
pub async fn points_checkin(state: &AppState) -> Result<CheckinResult, AppError> {
    let (base, token) = token_or_err(state, "签到")?;
    let url = format!("{base}/v1/points/checkin");
    authed_json(
        state,
        client()
            .post(&url)
            .bearer_auth(token)
            .json(&serde_json::json!({})),
        "签到",
    )
    .await
}

// ---------- 积分商店 / 仓库 ----------
//
// 官网 `functions/api/points/*` 全部已下线（410），xcld 是唯一权威。
// 目录、余额、背包、发货、改名六件事都从这里出去，数值一个都不在客户端写死。

/// 积分账户总览（`GET /v1/points`）。比任务接口轻，不带流水与结算副作用。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PointsOverview {
    pub points: i64,
    pub total_earned: i64,
    pub checkin_count: i64,
    pub streak_days: i64,
    pub today_checked_in: bool,
    pub public_texture_today: i64,
    pub public_texture_max: i64,
    pub rename_cards: i64,
}

/// 兑换目录的一项。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogItem {
    pub key: String,
    /// `tool`（站内道具，如改名卡）或 `item`（游戏物品，要走发货）。
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    pub desc: String,
    pub cost: i64,
    #[serde(default)]
    pub icon: String,
    /// 只有 `item` 类有：`{ item, count }`，客户端不解析，原样带着。
    #[serde(default)]
    pub payload: Option<serde_json::Value>,
}

/// 背包里的一件东西。
///
/// 服务端这批字段是 snake_case（`item_type` / `used_at` …），前端惯例是 camelCase，
/// 所以只给反序列化换名，序列化仍走容器的 camelCase。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultItem {
    pub id: String,
    pub item: String,
    #[serde(rename(deserialize = "item_type"))]
    pub item_type: String,
    #[serde(default)]
    pub payload: Option<String>,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub desc: String,
    #[serde(default)]
    pub icon: String,
    #[serde(default, rename(deserialize = "ref_id"))]
    pub ref_id: String,
    #[serde(default, rename(deserialize = "server_id"))]
    pub server_id: String,
    /// 发货指令状态：`pending` / `issued` / `done` / `failed`；没关联指令时为空串。
    #[serde(default, rename(deserialize = "ref_status"))]
    pub ref_status: String,
    /// Unix **秒**（与 `created_at` 的毫秒不同，别再乘一次）。
    #[serde(default, rename(deserialize = "used_at"))]
    pub used_at: i64,
    /// Unix **毫秒**。
    #[serde(default, rename(deserialize = "created_at"))]
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RedeemResult {
    pub message: String,
    pub points: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryServer {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendItemResult {
    pub message: String,
    #[serde(default, rename(deserialize = "refId"))]
    pub ref_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RenameResult {
    pub message: String,
    /// 服务端改名后作废了全部会话，客户端要跟着登出。
    #[serde(default)]
    pub logout: bool,
}

#[derive(Debug, Deserialize)]
struct CatalogResponse {
    items: Vec<CatalogItem>,
}

#[derive(Debug, Deserialize)]
struct VaultResponse {
    items: Vec<VaultItem>,
}

#[derive(Debug, Deserialize)]
struct DeliveryServersResponse {
    servers: Vec<DeliveryServer>,
}

/// 账户总览（余额、累计、改名卡数量）。
pub async fn points_overview(state: &AppState) -> Result<PointsOverview, AppError> {
    let (base, token) = token_or_err(state, "查看积分")?;
    let url = format!("{base}/v1/points");
    authed_json(state, client().get(&url).bearer_auth(token), "读取积分").await
}

/// 兑换目录。公开接口，但这里仍带令牌 —— 进商店本来就要求登录。
pub async fn points_catalog(state: &AppState) -> Result<Vec<CatalogItem>, AppError> {
    let (base, token) = token_or_err(state, "查看兑换目录")?;
    let url = format!("{base}/v1/points/catalog");
    let resp: CatalogResponse = authed_json(
        state,
        client().get(&url).bearer_auth(token),
        "读取兑换目录",
    )
    .await?;
    Ok(resp.items)
}

/// 我的仓库。
pub async fn points_vault(state: &AppState) -> Result<Vec<VaultItem>, AppError> {
    let (base, token) = token_or_err(state, "查看仓库")?;
    let url = format!("{base}/v1/points/vault");
    let resp: VaultResponse =
        authed_json(state, client().get(&url).bearer_auth(token), "读取仓库").await?;
    Ok(resp.items)
}

/// 兑换一件。余额不足时服务端回 400 `insufficient`。
pub async fn points_redeem(state: &AppState, item: &str) -> Result<RedeemResult, AppError> {
    let (base, token) = token_or_err(state, "兑换")?;
    let url = format!("{base}/v1/points/redeem");
    authed_json(
        state,
        client()
            .post(&url)
            .bearer_auth(token)
            .json(&serde_json::json!({ "item": item })),
        "兑换",
    )
    .await
}

/// 可发货的服务器（只含接入本站鉴权的服）。
pub async fn points_delivery_servers(state: &AppState) -> Result<Vec<DeliveryServer>, AppError> {
    let (base, token) = token_or_err(state, "查看可发货服务器")?;
    let url = format!("{base}/v1/points/delivery-servers");
    let resp: DeliveryServersResponse = authed_json(
        state,
        client().get(&url).bearer_auth(token),
        "读取可发货服务器",
    )
    .await?;
    Ok(resp.servers)
}

/// 把仓库里的游戏物品发到指定服务器。物品会入队，玩家上线后到货。
pub async fn points_send_item(
    state: &AppState,
    item_id: &str,
    server_id: &str,
) -> Result<SendItemResult, AppError> {
    let (base, token) = token_or_err(state, "发送物品")?;
    let url = format!("{base}/v1/points/send-item");
    authed_json(
        state,
        client()
            .post(&url)
            .bearer_auth(token)
            .json(&serde_json::json!({ "itemId": item_id, "serverId": server_id })),
        "发送物品",
    )
    .await
}

/// 用改名卡改名。成功后账号名变了、全部登录态已作废，调用方必须让用户重新登录。
pub async fn points_rename(
    state: &AppState,
    profile_id: &str,
    new_name: &str,
) -> Result<RenameResult, AppError> {
    let (base, token) = token_or_err(state, "改名")?;
    let url = format!("{base}/v1/points/rename");
    authed_json(
        state,
        client()
            .post(&url)
            .bearer_auth(token)
            .json(&serde_json::json!({ "profileId": profile_id, "newName": new_name })),
        "改名",
    )
    .await
}

// ---------- 外观：皮肤 / 披风 / 头像 / 素材库 ----------
//
// 这些接口都在 xcld（`/v1/account/*`），和官网角色页共用同一份实现。
// 上传走 multipart，这里手工拼 body —— 只为不把 `reqwest` 的 `multipart`
// feature 打开（那会牵动整条依赖重新编译）。

/// `GET /v1/account/appearance` 的返回。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppearanceView {
    pub id: String,
    pub name: String,
    /// `default` | `slim`
    pub model: String,
    pub skin_url: String,
    pub cape_url: String,
    pub avatar_url: String,
    #[serde(default)]
    pub avatar_hash: String,
}

/// 素材库条目（`/v1/account/textures`）。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextureView {
    pub id: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub name: String,
    pub public: i64,
    pub created_at: i64,
    pub url: String,
}

/// 当前账号的外观。
pub async fn appearance(state: &AppState) -> Result<AppearanceView, AppError> {
    let (base, token) = token_or_err(state, "读取外观")?;
    let req = client()
        .get(format!("{base}/v1/account/appearance"))
        .bearer_auth(token);
    authed_json(state, req, "读取外观").await
}

/// 卸下皮肤 / 披风（复位成默认）。走 `/v1/account/skin` 的 `remove=1`。
pub async fn remove_texture(state: &AppState, kind: &str) -> Result<(), AppError> {
    let (base, token) = token_or_err(state, "复位外观")?;
    let kind = if kind == "cape" { "cape" } else { "skin" };
    let (content_type, body) = multipart_body(&[("type", kind.to_string()), ("remove", "1".to_string())], None, "upload.png", "image/png");
    let req = client()
        .post(format!("{base}/v1/account/skin"))
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, content_type)
        .body(body);
    let _: serde_json::Value = authed_json(state, req, "复位外观").await?;
    Ok(())
}

/// 上传头像（字节版）：前端压缩成 WebP 后直接传，避免原图几 MB 白占带宽。
pub async fn upload_avatar_bytes(
    state: &AppState,
    data: &[u8],
) -> Result<serde_json::Value, AppError> {
    if data.is_empty() {
        return Err(AppError::validation("文件是空的", "请重新选择一张图片"));
    }
    if data.len() > 8 << 20 {
        return Err(AppError::validation("图片太大", "图片不要超过 8 MB"));
    }
    let (base, token) = token_or_err(state, "上传头像")?;
    let (content_type, body) = multipart_body(&[], Some(data), "avatar.webp", "image/webp");
    let req = client()
        .post(format!("{base}/v1/account/avatar"))
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, content_type)
        .body(body);
    authed_json(state, req, "上传头像").await
}

/// 素材库列表。`scope` = `mine`|`public`，`kind` = `skin`|`cape`。
pub async fn textures(
    state: &AppState,
    kind: &str,
    scope: &str,
) -> Result<Vec<TextureView>, AppError> {
    let (base, token) = token_or_err(state, "读取素材库")?;
    let kind = if kind == "cape" { "cape" } else { "skin" };
    let query = if scope == "public" { "&scope=public" } else { "" };
    let req = client()
        .get(format!(
            "{base}/v1/account/textures?type={kind}{query}"
        ))
        .bearer_auth(token);
    #[derive(Deserialize)]
    struct Wrap {
        #[serde(default)]
        textures: Vec<TextureView>,
    }
    let wrap: Wrap = authed_json(state, req, "读取素材库").await?;
    Ok(wrap.textures)
}

/// 上传素材（字节版）：皮肤/披风原图直传，前端不做缩放。与路径版等价，
/// 只是字节由前端读入后传过来（Tauri 传 Vec<u8>，不必再在 Rust 侧弹框读盘）。
pub async fn upload_texture_bytes(
    state: &AppState,
    data: &[u8],
    kind: &str,
    name: &str,
    public: bool,
) -> Result<serde_json::Value, AppError> {
    if data.is_empty() {
        return Err(AppError::validation("文件是空的", "请重新选择一张图片"));
    }
    if data.len() > 8 << 20 {
        return Err(AppError::validation("图片太大", "图片不要超过 8 MB"));
    }
    let (base, token) = token_or_err(state, "上传素材")?;
    let kind = if kind == "cape" { "cape" } else { "skin" };
    let mut fields = vec![("type", kind.to_string())];
    if !name.trim().is_empty() {
        fields.push(("name", name.trim().to_string()));
    }
    if public {
        fields.push(("public", "1".to_string()));
    }
    let (content_type, body) = multipart_body(&fields, Some(data), "upload.png", "image/png");
    let req = client()
        .post(format!("{base}/v1/account/textures"))
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, content_type)
        .body(body);
    authed_json(state, req, "上传素材").await
}

/// 穿上一份素材（等价于上传，只是文件已在库里）。
pub async fn equip_texture(state: &AppState, id: &str, model: &str) -> Result<(), AppError> {
    let (base, token) = token_or_err(state, "更换外观")?;
    let model = if model == "slim" { "slim" } else { "default" };
    let req = client()
        .post(format!("{base}/v1/account/textures/equip"))
        .bearer_auth(token)
        .json(&serde_json::json!({ "id": id, "model": model }));
    let _: serde_json::Value = authed_json(state, req, "更换外观").await?;
    Ok(())
}

/// 已购的皮肤 / 披风 id 列表（站点预置素材）。
pub async fn owned(state: &AppState, kind: &str) -> Result<Vec<String>, AppError> {
    let (base, token) = token_or_err(state, "读取已购")?;
    let key = if kind == "cape" { "capes" } else { "skins" };
    let req = client()
        .get(format!("{base}/v1/account/{key}"))
        .bearer_auth(token);
    #[derive(Deserialize)]
    struct Wrap {
        #[serde(default)]
        skins: Vec<String>,
        #[serde(default)]
        capes: Vec<String>,
    }
    let wrap: Wrap = authed_json(state, req, "读取已购").await?;
    Ok(if key == "capes" { wrap.capes } else { wrap.skins })
}

/// 记录一份已购素材，返回最新的已购列表。
pub async fn own(state: &AppState, kind: &str, id: &str) -> Result<Vec<String>, AppError> {
    let (base, token) = token_or_err(state, "保存已购")?;
    let key = if kind == "cape" { "capes" } else { "skins" };
    let req = client()
        .post(format!("{base}/v1/account/{key}/own"))
        .bearer_auth(token)
        .json(&serde_json::json!({ "id": id }));
    #[derive(Deserialize)]
    struct Wrap {
        #[serde(default)]
        skins: Vec<String>,
        #[serde(default)]
        capes: Vec<String>,
    }
    let wrap: Wrap = authed_json(state, req, "保存已购").await?;
    Ok(if key == "capes" { wrap.capes } else { wrap.skins })
}

/// 按 URL 设置皮肤 / 披风。用于站点静态素材（不在素材库里、没有素材 id）。
///
/// 读是直连下载，写走一次 multipart 上传 —— 服务端必须拿到文件本体，
/// 这一步没有「只给 URL」的接口。
/// 一张贴图的像素尺寸。应用完返回给前端，用来提示「这是高清素材」。
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TextureSize {
    pub width: u32,
    pub height: u32,
}

/// 只读 PNG 头里的宽高，不解码像素。
fn png_size(data: &[u8]) -> Option<(u32, u32)> {
    if data.len() < 24 || !data.starts_with(b"\x89PNG\r\n\x1a\n") {
        return None;
    }
    let width = u32::from_be_bytes([data[16], data[17], data[18], data[19]]);
    let height = u32::from_be_bytes([data[20], data[21], data[22], data[23]]);
    Some((width, height))
}

pub async fn apply_texture_url(
    state: &AppState,
    url: &str,
    kind: &str,
    model: &str,
) -> Result<TextureSize, AppError> {
    let (base, token) = token_or_err(state, "更换外观")?;
    let kind = if kind == "cape" { "cape" } else { "skin" };
    let model = if model == "slim" { "slim" } else { "default" };
    let data = fetch_bytes(url).await?;
    // 顺手量一下尺寸：高清素材在原版客户端里会错位，前端可以据此提醒玩家
    let (width, height) = png_size(&data).unwrap_or((0, 0));
    let fields = vec![("type", kind.to_string()), ("model", model.to_string())];
    let (content_type, body) = multipart_body(&fields, Some(data.as_slice()), "upload.png", "image/png");
    let req = client()
        .post(format!("{base}/v1/account/skin"))
        .bearer_auth(token)
        .header(reqwest::header::CONTENT_TYPE, content_type)
        .body(body);
    let _: serde_json::Value = authed_json(state, req, "更换外观").await?;
    Ok(TextureSize { width, height })
}

/// 取当前令牌与服务地址，未登录直接报错。
fn token_or_err(state: &AppState, action: &str) -> Result<(String, String), AppError> {
    let stored = read_stored(state).ok_or_else(|| {
        AppError::new(
            xcl_core::ErrorCode::Unauthorized,
            "还没有登录 XCL 账号",
            format!("登录之后才能{action}"),
        )
    })?;
    Ok((require_server()?, stored.token))
}

/// 发请求并解析；401 清本地登录态（与 profile / server_stats 同一套语义）。
async fn authed_json<T: serde::de::DeserializeOwned>(
    state: &AppState,
    req: reqwest::RequestBuilder,
    action: &str,
) -> Result<T, AppError> {
    let resp = req
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|err| network_error(action, err))?;
    if resp.status().as_u16() == 401 {
        remove_file(state);
        crate::auth::forget_xcl_account(state);
        return Err(AppError::new(
            xcl_core::ErrorCode::Unauthorized,
            "登录已经失效",
            format!("重新登录一次就能继续{action}"),
        ));
    }
    parse_json(resp).await
}

/// 手工拼 multipart/form-data。只有文件字段与几个短文本字段，足够用。
fn multipart_body(
    fields: &[(&str, String)],
    file: Option<&[u8]>,
    filename: &str,
    content_type: &str,
) -> (String, Vec<u8>) {
    let boundary = format!("----xclboundary{:x}{:x}", now(), std::process::id());
    let mut body: Vec<u8> = Vec::with_capacity(4096 + file.map_or(0, |f| f.len()));
    for (name, value) in fields {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
            )
            .as_bytes(),
        );
    }
    if let Some(data) = file {
        body.extend_from_slice(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\nContent-Type: {content_type}\r\n\r\n"
            )
            .as_bytes(),
        );
        body.extend_from_slice(data);
        body.extend_from_slice(b"\r\n");
    }
    body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
    (format!("multipart/form-data; boundary={boundary}"), body)
}

/// 下载一张图的原始字节（上传素材 / 转 base64 共用）。
async fn fetch_bytes(url: &str) -> Result<Vec<u8>, AppError> {
    let resp = client()
        .get(url)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .map_err(|err| network_error("下载外观图片", err))?;
    if !resp.status().is_success() {
        return Err(network_error(
            "下载外观图片",
            resp.error_for_status().unwrap_err(),
        ));
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|err| network_error("读取外观图片", err))?;
    Ok(bytes.to_vec())
}

// ---------- 内部 ----------
fn finish_login(state: &AppState, resp: SessionResponse) -> Result<AccountView, AppError> {
    let stored = Stored {
        token: resp.token,
        expires_at: resp.expires_at,
        user_id: resp.user.id,
        username: resp.user.username.clone(),
        bridge: resp.bridge,
    };
    write_stored(state, &stored)?;
    Ok(AccountView {
        signed_in: true,
        username: Some(stored.username),
        user_id: Some(stored.user_id),
        expires_at: stored.expires_at,
        server: server(),
    })
}

/// 用户名 / 密码的本地预检查。
///
/// 服务端当然也会检，这里是为了不让一次明显无效的请求出网：注册还要先算
/// 二十万次 sha256 呢，用户名带空格就别白算了。
/// 领一道人机验证题并解出来，返回可以直接塞进请求体的 `captcha` 字段。
///
/// 注册和发验证码都要过这一关 —— 后者更需要：「发信」是唯一会花钱的操作。
async fn captcha_proof() -> Result<serde_json::Value, AppError> {
    let challenge = get_challenge().await?;
    match challenge.provider.as_str() {
        "pow" => {
            let text = challenge
                .challenge
                .clone()
                .ok_or_else(|| AppError::parse("人机验证异常", "服务端没有下发挑战，请稍后重试"))?;
            let bits = challenge.difficulty.unwrap_or(20);
            // 算题是纯 CPU 循环，必须挪出 async 线程，否则整个后端在这一秒里没法响应别的命令
            let nonce = tokio::task::spawn_blocking(move || solve_pow(&text, bits))
                .await
                .map_err(|err| AppError::parse("人机验证失败", err.to_string()))??;
            Ok(serde_json::json!({
                "provider": "pow",
                "challenge": challenge.challenge,
                "nonce": nonce,
            }))
        }
        "turnstile" => Err(AppError::unsupported(
            "需要完成人机验证",
            "当前服务器要求 Cloudflare 人机验证，客户端还没接这一步",
        )
        .with_hint("请让管理员先关闭 Turnstile，或改用网页完成注册")),
        other => Err(AppError::parse(
            "人机验证异常",
            format!("服务端返回了不认识的验证方式「{other}」"),
        )),
    }
}

/// 只需要「成功 / 失败」的接口：验证码、重置密码都是这种。
async fn post_ok(path: &str, body: serde_json::Value) -> Result<(), AppError> {
    let url = format!("{}/v1/{}", require_server()?, path);
    let resp = client()
        .post(&url)
        .timeout(TIMEOUT)
        .json(&body)
        .send()
        .await
        .map_err(|err| network_error("连接账号服务器", err))?;
    // 复用 parse_json 的错误映射：成功时返回体是 {"message":...} 或 {"ok":true}
    let _: serde_json::Value = parse_json(resp).await?;
    Ok(())
}

/// 邮箱规范化 + 粗校验。服务端还会再检一遍，这里是为了不出无谓的网络往返。
fn check_email(raw: &str) -> Result<String, AppError> {
    let email = raw.trim().to_lowercase();
    let shaped = email.len() <= 254
        && !email.contains(char::is_whitespace)
        && email.split('@').count() == 2
        && email
            .split('@')
            .nth(1)
            .is_some_and(|domain| domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.'));
    if !shaped {
        return Err(
            AppError::validation("邮箱格式不对", "请输入一个能收到邮件的邮箱地址")
                .with_hint("邮箱用来接收验证码，也是以后找回密码的唯一凭据"),
        );
    }
    Ok(email)
}

/// 六位数字验证码的本地校验。
fn check_code(raw: &str) -> Result<String, AppError> {
    let code = raw.trim();
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err(AppError::validation("验证码不对", "验证码是 6 位数字")
            .with_hint("对照邮件里的验证码，或重新获取一封"));
    }
    Ok(code.to_string())
}

fn check_credentials(
    username: &str,
    password: &str,
    registering: bool,
) -> Result<(String, String), AppError> {
    let username = username.trim();
    if username.len() < 3 || username.len() > 24 {
        return Err(AppError::validation("用户名长度不对", "用户名要 3 到 24 个字符"));
    }
    if !username.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-') {
        return Err(AppError::validation(
            "用户名只能用字母和数字",
            "支持 a-z A-Z 0-9 以及下划线、短横线",
        ));
    }
    if registering {
        if password.len() < 8 {
            return Err(AppError::validation(
                "密码太短",
                "至少 8 位。这个密码决定谁能进你的房间，别用 12345678",
            ));
        }
        if password.len() > 128 {
            return Err(AppError::validation("密码太长", "最多 128 个字符"));
        }
    } else if password.is_empty() {
        return Err(AppError::validation("请输入密码", "密码不能为空"));
    }
    Ok((username.to_string(), password.to_string()))
}

/// 算工作量证明：找最小的计数器，让 `sha256(challenge|nonce)` 前 `bits` 位全为 0。
///
/// `nonce` 的格式是「计数器按大端序编成 8 字节，再转 16 位小写 hex」，
/// 与服务端 `captcha.HexNonce` 一致。理论上服务端只比较字符串、任何编码都能过，
/// 但两端约定同一套写法，别人才可能照着文档写出能互操作的实现。
fn solve_pow(challenge: &str, bits: u32) -> Result<String, AppError> {
    use sha2::{Digest, Sha256};
    let started = std::time::Instant::now();
    let full = (bits / 8) as usize;
    let rem = (bits % 8) as u32;
    let mut counter: u64 = 0;
    loop {
        let nonce = format!("{counter:016x}");
        let mut hasher = Sha256::new();
        hasher.update(challenge.as_bytes());
        hasher.update(b"|");
        hasher.update(nonce.as_bytes());
        let sum = hasher.finalize();
        let head_ok = sum[..full].iter().all(|b| *b == 0);
        if head_ok && (rem == 0 || (sum[full] >> (8 - rem)) == 0) {
            return Ok(nonce);
        }
        counter += 1;
        // 每 6 万次看一眼表：正常情况根本走不到这里，纯粹是防难度被人调高后死转
        if counter % 65_536 == 0 && started.elapsed() > POW_DEADLINE {
            return Err(AppError::network(
                "人机验证超时",
                "算题时间超过 30 秒，可能是服务器把难度调高了",
            ));
        }
    }
}

async fn get_challenge() -> Result<CaptchaChallenge, AppError> {
    let url = format!("{}/v1/captcha", require_server()?);
    let resp = client()
        .get(&url)
        .timeout(TIMEOUT)
        .send()
        .await
        .map_err(|err| network_error("领取人机验证题", err))?;
    parse_json(resp).await
}

async fn post(
    path: &str,
    body: serde_json::Value,
    token: Option<&str>,
) -> Result<SessionResponse, AppError> {
    let url = format!("{}/v1/{}", require_server()?, path);
    let mut req = client().post(&url).timeout(TIMEOUT).json(&body);
    if let Some(token) = token {
        req = req.bearer_auth(token);
    }
    let resp = req
        .send()
        .await
        .map_err(|err| network_error("连接账号服务器", err))?;
    parse_json(resp).await
}

async fn post_empty(path: &str, token: &str) {
    // 退出登录是「尽力而为」，没配服务端就没什么可退的
    let Ok(server) = require_server() else {
        return;
    };
    let url = format!("{}/v1/{}", server, path);
    let _ = client()
        .post(&url)
        .timeout(TIMEOUT)
        .bearer_auth(token)
        .send()
        .await;
}

/// 统一解析响应：2xx 解目标结构，其余把服务端的 `message` 抬成能读的错误。
async fn parse_json<T: serde::de::DeserializeOwned>(resp: reqwest::Response) -> Result<T, AppError> {
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if status.is_success() {
        return serde_json::from_str(&text)
            .map_err(|err| AppError::parse("服务器返回了看不懂的内容", err.to_string()));
    }

    let detail = serde_json::from_str::<ErrorResponse>(&text)
        .map(|err| err.message)
        .unwrap_or_else(|_| format!("HTTP {}", status.as_u16()));

    Err(match status.as_u16() {
        401 => AppError::new(xcl_core::ErrorCode::Unauthorized, "登录已失效", detail),
        403 => AppError::validation("账号不可用", detail),
        409 => AppError::validation("用户名已被占用", detail),
        429 => AppError::network("操作太频繁", detail),
        400 => AppError::validation("请求被拒绝", detail),
        _ => AppError::network("账号服务器出错了", detail),
    })
}

fn network_error(action: &str, err: reqwest::Error) -> AppError {
    let message = if err.is_timeout() {
        "连接超时，检查网络或服务器是否在运行".to_string()
    } else if err.is_connect() {
        format!("{action}失败：连不上账号服务器")
    } else {
        format!("{action}失败：{err}")
    };
    AppError::network("账号服务器连不上", message).with_hint(format!("当前地址：{}", server()))
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(TIMEOUT)
            // 账号接口是几 KB 的 JSON，不需要 HTTP/2 多路复用；
            // 但也不需要强制 1.1，交给 reqwest 默认即可（与下载客户端的取舍不同）。
            .user_agent(format!("XCL/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_default()
    })
}

/// 构建期注入的账号服务地址（形如 `https://account.example.com`）。
///
/// `auth` 模块要拿它拼出自家 Yggdrasil 地址，所以可见性放开到 crate。
pub(crate) fn server() -> String {
    std::env::var("XCL_ACCOUNT_SERVER")
        .ok()
        .map(|value| value.trim().trim_end_matches('/').to_string())
        .filter(|value| !value.is_empty())
        .or_else(|| CONFIGURED_SERVER.get().cloned())
        .filter(|value| !value.is_empty())
        .unwrap_or_default()
}

/// 真正要出网时用这个：没有地址就别拼出一个 `/v1/xxx` 的半成品 URL。
fn require_server() -> Result<String, AppError> {
    let url = server();
    if url.is_empty() {
        return Err(AppError::unsupported(
            "没有配置账号服务",
            "这个构建没有内置账号服务地址",
        )
        .with_hint("设置环境变量 XCL_ACCOUNT_SERVER，或用带账号服务地址的配置重新构建"));
    }
    Ok(url)
}

/// 节点桥接的地址（`host:port`）。
///
/// 优先用服务端下发的那个：账号接口挂在 Cloudflare 后面，域名解析到的是
/// CF 的边缘节点；桥接是裸 TCP，必须直连源站。客户端要是拿账号域名加个 11010
/// 去连，连到的是 CF，永远连不上 —— 所以这个地址只能由服务端告诉我们。
///
/// 没有下发时（本地调试、老版本服务端）回退到「账号服务主机名 + 11010」。
pub fn bridge_addr(state: &AppState) -> Option<String> {
    let stored = read_stored(state);
    pick_bridge(stored.and_then(|item| item.bridge).as_deref(), fallback_bridge_addr())
}

/// 服务端下发的优先，空/缺失才回退。抽成纯函数是为了能单测这层选择逻辑。
fn pick_bridge(stored: Option<&str>, fallback: Option<String>) -> Option<String> {
    match stored.map(str::trim).filter(|value| !value.is_empty()) {
        Some(value) => Some(value.to_string()),
        None => fallback,
    }
}

/// 服务端没下发时的兜底：账号服务的主机名 + 固定端口。
///
/// 只在本机调试（账号服务和桥接是同一个 127.0.0.1）时可靠。
fn fallback_bridge_addr() -> Option<String> {
    let raw = server();
    if raw.is_empty() {
        return None;
    }
    let without_scheme = raw.split("://").nth(1).unwrap_or(&raw);
    let host = without_scheme.split('/').next()?;
    // 账号服务是 HTTP 的端口，桥接不是同一个，只留主机部分
    let host = host.rsplit_once(':').map(|(head, _)| head).unwrap_or(host);
    Some(format!("{host}:11010"))
}

fn device_name() -> String {
    std::env::var("COMPUTERNAME")
        .or_else(|_| std::env::var("HOSTNAME"))
        .unwrap_or_else(|_| "XCL".to_string())
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|dur| dur.as_secs() as i64)
        .unwrap_or(0)
}

fn account_path(state: &AppState) -> PathBuf {
    state.layout.root().join(ACCOUNT_FILE)
}

fn read_stored(state: &AppState) -> Option<Stored> {
    let text = std::fs::read_to_string(account_path(state)).ok()?;
    serde_json::from_str(&text).ok()
}

fn write_stored(state: &AppState, stored: &Stored) -> Result<(), AppError> {
    let path = account_path(state);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|err| AppError::io(&err, "创建账号目录"))?;
    }
    let text = serde_json::to_string_pretty(stored)
        .map_err(|err| AppError::parse("保存登录状态", err.to_string()))?;
    // 临时文件 + rename：写到一半断电也不会留下半份 JSON（配置写入也是同一套做法）
    let temp = path.with_extension("json.tmp");
    std::fs::write(&temp, text).map_err(|err| AppError::io(&err, "写入登录状态"))?;
    std::fs::rename(&temp, &path).map_err(|err| AppError::io(&err, "保存登录状态"))?;
    Ok(())
}

fn remove_file(state: &AppState) {
    let _ = std::fs::remove_file(account_path(state));
}

#[cfg(test)]
mod tests {
    use super::*;

    // 和服务端 captcha_test 用的是同一组期望：两边算法一旦漂移，这条会先炸。
    #[test]
    fn pow_matches_server_algorithm() {
        let nonce = solve_pow("hello", 8).expect("8 bit 应当立刻算出");
        let mut hasher = sha2::Sha256::new();
        use sha2::Digest;
        hasher.update(b"hello|");
        hasher.update(nonce.as_bytes());
        let sum = hasher.finalize();
        assert_eq!(sum[0], 0, "第一位必须是 0");
    }

    #[test]
    fn pow_solution_is_deterministic() {
        assert_eq!(solve_pow("abc", 10).unwrap(), solve_pow("abc", 10).unwrap());
    }

    /// nonce 必须是 16 位小写 hex（8 字节大端计数器），和服务端 `HexNonce` 对齐。
    #[test]
    fn pow_nonce_is_hex_counter() {
        let nonce = solve_pow("hello", 4).unwrap();
        assert_eq!(nonce.len(), 16, "8 字节 → 16 个 hex 字符：{nonce}");
        assert!(
            nonce.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
            "只允许小写 hex：{nonce}"
        );
    }

    #[test]
    fn credentials_are_checked_before_going_out() {
        assert!(check_credentials("ab", "password123", true).is_err());
        assert!(check_credentials("用中文名", "password123", true).is_err());
        assert!(check_credentials("xiaoxin", "short", true).is_err());
        assert!(check_credentials("xiaoxin", "password123", true).is_ok());
        // 登录不检查密码长度（老账号可能保持旧规则），只要求非空
        assert!(check_credentials("xiaoxin", "x", false).is_ok());
        assert!(check_credentials("xiaoxin", "", false).is_err());
    }

    #[test]
    fn server_address_trailing_slash_is_trimmed() {
        // 环境变量带不带尾斜杠都要能拼出正确的 URL
        // SAFETY: 单线程测试里改环境变量，且只在本用例内使用
        unsafe { std::env::set_var("XCL_ACCOUNT_SERVER", "http://127.0.0.1:1/") };
        assert_eq!(server(), "http://127.0.0.1:1");
        unsafe { std::env::remove_var("XCL_ACCOUNT_SERVER") };
        // 没有环境变量时回到配置里的地址（没配置就是空串）
        assert_eq!(server(), CONFIGURED_SERVER.get().cloned().unwrap_or_default());
    }

    /// 服务端下发了就以它为准 —— 账号域名走 Cloudflare，桥接必须直连源站，
    /// 两个地址不能混用。
    #[test]
    fn bridge_prefers_server_value() {
        assert_eq!(
            pick_bridge(Some("bridge.example.com:11010"), Some("api.example.com:11010".into())),
            Some("bridge.example.com:11010".to_string())
        );
        // 空串、纯空白都当作「没下发」
        assert_eq!(
            pick_bridge(Some("   "), Some("api.example.com:11010".into())),
            Some("api.example.com:11010".to_string())
        );
        assert_eq!(pick_bridge(None, Some("api.example.com:11010".into())), Some("api.example.com:11010".to_string()));
    }

    /// 任务中心响应必须按服务端的 camelCase 解析成功。
    ///
    /// 这条挡的是「字段改名后前端静默显示 0」—— serde 缺字段会直接报错，
    /// 比界面上悄悄变成 0 更容易发现。
    #[test]
    fn points_tasks_parses_server_payload() {
        let raw = r#"{
            "points": 42, "totalEarned": 120, "checkinCount": 9, "streakDays": 3,
            "alreadyCheckinToday": false,
            "tasks": {
                "checkin": {"done": false, "streak": 3, "cycle": 7,
                            "basePoints": 5, "bonusPoints": 20, "progress": 3},
                "publicTexture": {"count": 1, "max": 3, "pointsEach": 3},
                "online": {"done": true, "points": 5},
                "playtime": {"totalSec": 5400, "awardedSec": 5400,
                             "pointsPerChunk": 3, "chunkSec": 1800, "gainedNow": 0}
            },
            "renameCards": 0, "renameCardCost": 60,
            "history": [{"amount": 5, "type": "checkin", "note": "每日签到",
                         "created_at": 1796000000000}]
        }"#;
        let data: PointsTasks = serde_json::from_str(raw).expect("字段必须与 xcld 对齐");
        assert_eq!(data.points, 42);
        assert_eq!(data.tasks.checkin.cycle, 7);
        assert_eq!(data.tasks.playtime.chunk_sec, 1800);
        assert_eq!(data.history[0].kind, "checkin");
        assert_eq!(data.history[0].created_at, 1_796_000_000_000);
    }

    /// 重复签到只回 `{ok:false, already:true, points}`，缺的字段要能补默认值。
    #[test]
    fn checkin_tolerates_already_signed_payload() {
        let raw = r#"{"ok": false, "already": true, "points": 42}"#;
        let r: CheckinResult = serde_json::from_str(raw).unwrap();
        assert!(!r.ok && r.already);
        assert_eq!(r.gained, 0);
        assert_eq!(r.points, 42);
    }

    /// 目录：`type` 是关键字，得用 rename 映射到 `kind`。
    #[test]
    fn catalog_item_maps_type_field() {
        let raw = r#"{"items":[{"key":"rename_card","type":"tool","name":"改名卡",
            "desc":"修改你的游戏名","cost":60,"icon":"item/name_tag"}]}"#;
        let resp: CatalogResponse = serde_json::from_str(raw).unwrap();
        assert_eq!(resp.items[0].kind, "tool");
        assert_eq!(resp.items[0].cost, 60);
        assert!(resp.items[0].payload.is_none());
    }

    /// 仓库：服务端是 snake_case，且 `used_at` 是秒、`created_at` 是毫秒。    #[test]
    fn vault_item_parses_snake_fields() {
        let raw = r#"{"items":[{"id":"a1","item":"diamond","item_type":"item",
            "name":"钻石 ×5","desc":"5 颗钻石","icon":"item/diamond",
            "payload":"{\"item\":\"diamond\",\"count\":5}","ref_id":"r1",
            "ref_status":"done","server_id":"xinverse",
            "used_at":1796000000,"created_at":1796000000000}]}"#;
        let resp: VaultResponse = serde_json::from_str(raw).unwrap();
        let it = &resp.items[0];
        assert_eq!(it.item_type, "item");
        assert_eq!(it.ref_status, "done");
        assert_eq!(it.server_id, "xinverse");
        assert_eq!(it.used_at, 1_796_000_000);
        assert_eq!(it.created_at, 1_796_000_000_000);
    }

    /// 应用素材后要报尺寸给前端（高清提示），所以得从 PNG 头里读宽高。
    #[test]
    fn png_size_reads_ihdr() {
        let mut data = b"\x89PNG\r\n\x1a\n".to_vec();
        data.extend_from_slice(&[0, 0, 0, 13]); // IHDR 长度
        data.extend_from_slice(b"IHDR");
        data.extend_from_slice(&[0, 0, 0, 128, 0, 0, 0, 64]); // 128×64
        assert_eq!(png_size(&data), Some((128, 64)));
        assert_eq!(png_size(b"not a png at all, too short"), None);
        assert_eq!(png_size(&data[..20]), None);
    }
}
