//! 联机房间目录（云端）。
//!
//! 和 `connect_account` 的关系：那个模块管「我是谁」（登录态），这个模块管
//! 「有哪些房间、我进哪一个」。两者共用同一套账号令牌与服务地址。
//!
//! 这里只做 HTTP 与数据结构，不碰 easytier —— 起进程、收状态都在
//! `connect_session` 里。分开放的原因是：房间列表、建房、改名这些操作
//! 在没开房的时候也要能用，而 `connect_session` 是「有会话才有意义」。
//!
//! # 三层身份
//!
//! - 用户可见：`name` / `private` / 密码 / 封面
//! - 组网用：`net_name` / `net_secret`（只有 `/join` 与 `/host` 下发）
//! - 会话地址：`host_ip` / `mc_port` / `node`（房主每次开房上报）
//!
//! 邀请码因此不再需要 —— 加入方拿房号问云端要当前地址，房主换端口也自动同步。

use std::time::Duration;

use serde::{Deserialize, Serialize};
use xcl_core::{AppError, ErrorCode};

use crate::connect_account;
use crate::AppState;

/// 小请求超时。跨洋一个来回足够。
const TIMEOUT: Duration = Duration::from_secs(15);

/// 大厅里的一个房间。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomSummary {
    pub no: String,
    pub name: String,
    /// 房间介绍：只在概览页展示的一段话，可能为空
    #[serde(default)]
    pub description: String,
    pub owner_name: String,
    /// 这间房是不是当前账号的 —— 大厅里也要能直接管理自己的房间。
    #[serde(default)]
    pub mine: bool,
    pub private: bool,
    pub has_password: bool,
    /// 房主是否在（房间本身永远存在）
    pub online: bool,
    /// 在线且游戏端口已就绪 —— 只有这种能真正进服
    pub ready: bool,
    pub players: usize,
    pub max_players: usize,
    pub game_version: String,
    pub loader: String,
    /// 服务端给的相对路径，序列化给前端之前会换成绝对地址
    #[serde(default)]
    pub cover: String,
    /// 绝对地址（没有封面就是 None）。`create` / `list` 之后由本模块填。
    #[serde(default)]
    pub cover_url: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
    pub last_online_at: i64,
    /// 服务端的写入计数。前端只拿它判断「要不要刷新」，也当长轮询游标。
    #[serde(default)]
    pub revision: i64,
}

/// 大厅列表的一页。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RoomPage {
    pub items: Vec<RoomSummary>,
    pub total: i64,
    pub page: i64,
    pub page_size: i64,
}

/// 房主开房需要的身份（不含会话地址，那由房主自己上报）。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTicket {
    pub no: String,
    pub name: String,
    pub net_name: String,
    pub net_secret: String,
}

/// 加入方拿到的全部组网信息。
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct JoinTicket {
    pub no: String,
    pub name: String,
    pub net_name: String,
    pub net_secret: String,
    pub host_ip: String,
    pub mc_port: u16,
    pub node: String,
    pub players: usize,
    pub max_players: usize,
}

/// 建房参数。
#[derive(Debug, Clone, Default)]
pub struct NewRoom {
    pub name: String,
    pub description: String,
    pub private: bool,
    pub password: String,
    pub game_version: String,
    pub loader: String,
    pub max_players: u16,
}

/// 编辑房间。`None` 表示这一项不改；`rotate` 才会换网络密钥（等于踢人）。
#[derive(Debug, Clone, Default)]
pub struct RoomPatch {
    pub name: Option<String>,
    pub description: Option<String>,
    pub private: Option<bool>,
    pub password: Option<String>,
    pub game_version: Option<String>,
    pub loader: Option<String>,
    pub max_players: Option<u16>,
    pub rotate: bool,
}

/// 房主上报的会话。
#[derive(Debug, Clone)]
pub struct SessionReport {
    pub session_id: String,
    /// 本场会话的开机时间（Unix 毫秒），云端用它挡住迟到的旧上报。
    pub started_at: i64,
    pub host_ip: String,
    pub mc_port: u16,
    pub node: String,
    pub players: usize,
}

// ---------- 对外接口 ----------

pub async fn list(
    state: &AppState,
    query: &str,
    page: u32,
    online_only: bool,
) -> Result<RoomPage, AppError> {
    let mut url = format!(
        "{}/v1/rooms?page={}&online={}",
        connect_account::server(),
        page.max(1),
        if online_only { 1 } else { 0 }
    );
    let query = query.trim();
    if !query.is_empty() {
        url.push_str("&q=");
        url.push_str(&urlencode(query));
    }
    // 大厅是公开的：没登录也能看。带上令牌只是为了让服务端把 mine 标出来，
    // 没登录的服务端一律当游客。
    let mut req = client().get(&url).timeout(TIMEOUT);
    if let Some(token) = connect_account::token(state) {
        req = req.bearer_auth(token);
    }
    let resp = req
        .send()
        .await
        .map_err(|err| network_error("读取房间列表", err))?;
    let mut page: RoomPage = parse(resp).await?;
    let server = connect_account::server();
    for room in page.items.iter_mut() {
        room.cover_url = absolute_cover(&server, &room.cover);
    }
    Ok(page)
}

pub async fn mine(state: &AppState) -> Result<Vec<RoomSummary>, AppError> {
    let token = require_token(state, "读取我的房间")?;
    let url = format!("{}/v1/rooms/mine", connect_account::server());
    let resp = client()
        .get(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|err| network_error("读取我的房间", err))?;
    #[derive(Deserialize)]
    struct Mine {
        items: Vec<RoomSummary>,
    }
    let mine: Mine = parse(resp).await?;
    let server = connect_account::server();
    Ok(mine
        .items
        .into_iter()
        .map(|mut room| {
            room.cover_url = absolute_cover(&server, &room.cover);
            room
        })
        .collect())
}

pub async fn create(state: &AppState, input: NewRoom) -> Result<RoomSummary, AppError> {
    let token = require_token(state, "创建房间")?;
    let url = format!("{}/v1/rooms", connect_account::server());
    let resp = client()
        .post(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&token)
        .json(&serde_json::json!({
            "name": input.name,
            "description": input.description,
            "private": input.private,
            "password": input.password,
            "gameVersion": input.game_version,
            "loader": input.loader,
            "maxPlayers": input.max_players,
        }))
        .send()
        .await
        .map_err(|err| network_error("创建房间", err))?;
    let mut room: RoomSummary = parse(resp).await?;
    room.cover_url = absolute_cover(&connect_account::server(), &room.cover);
    Ok(room)
}

pub async fn update(state: &AppState, no: &str, patch: RoomPatch) -> Result<RoomSummary, AppError> {
    let token = require_token(state, "修改房间")?;
    let url = format!("{}/v1/rooms/{}", connect_account::server(), no);
    let mut body = serde_json::Map::new();
    if let Some(name) = patch.name {
        body.insert("name".into(), serde_json::json!(name));
    }
    if let Some(description) = patch.description {
        body.insert("description".into(), serde_json::json!(description));
    }
    if let Some(private) = patch.private {
        body.insert("private".into(), serde_json::json!(private));
    }
    if let Some(password) = patch.password {
        body.insert("password".into(), serde_json::json!(password));
    }
    if let Some(version) = patch.game_version {
        body.insert("gameVersion".into(), serde_json::json!(version));
    }
    if let Some(loader) = patch.loader {
        body.insert("loader".into(), serde_json::json!(loader));
    }
    if let Some(max) = patch.max_players {
        body.insert("maxPlayers".into(), serde_json::json!(max));
    }
    if patch.rotate {
        body.insert("rotate".into(), serde_json::json!(true));
    }
    let resp = client()
        .patch(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&token)
        .json(&serde_json::Value::Object(body))
        .send()
        .await
        .map_err(|err| network_error("修改房间", err))?;
    let mut room: RoomSummary = parse(resp).await?;
    room.cover_url = absolute_cover(&connect_account::server(), &room.cover);
    Ok(room)
}

pub async fn delete(state: &AppState, no: &str) -> Result<(), AppError> {
    let token = require_token(state, "删除房间")?;
    let url = format!("{}/v1/rooms/{}", connect_account::server(), no);
    let resp = client()
        .delete(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|err| network_error("删除房间", err))?;
    if resp.status().is_success() {
        return Ok(());
    }
    Err(parse_error(resp).await)
}

/// 房主开房前取自己的组网身份。
pub async fn host_ticket(state: &AppState, no: &str) -> Result<HostTicket, AppError> {
    let token = require_token(state, "开房")?;
    let url = format!("{}/v1/rooms/{}/host", connect_account::server(), no);
    let resp = client()
        .post(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&token)
        .json(&serde_json::json!({}))
        .send()
        .await
        .map_err(|err| network_error("准备开房", err))?;
    parse(resp).await
}

/// 加入房间（房号 + 可选密码）。失败文案已经能直接展示。
pub async fn join(state: &AppState, no: &str, password: &str) -> Result<JoinTicket, AppError> {
    let token = require_token(state, "加入房间")?;
    let url = format!("{}/v1/rooms/{}/join", connect_account::server(), no);
    let resp = client()
        .post(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&token)
        .json(&serde_json::json!({ "password": password }))
        .send()
        .await
        .map_err(|err| network_error("加入房间", err))?;
    parse(resp).await
}

/// 上报会话（开房、端口变化、人数变化）。失败只记日志，由调用方决定。
pub async fn report_session(
    state: &AppState,
    no: &str,
    report: &SessionReport,
) -> Result<(), AppError> {
    let token = require_token(state, "上报房间状态")?;
    let url = format!("{}/v1/rooms/{}/session", connect_account::server(), no);
    let resp = client()
        .post(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&token)
        .json(&serde_json::json!({
            "sessionId": report.session_id,
            "startedAt": report.started_at,
            "hostIp": report.host_ip,
            "mcPort": report.mc_port,
            "node": report.node,
            "players": report.players,
        }))
        .send()
        .await
        .map_err(|err| network_error("上报房间状态", err))?;
    if resp.status().is_success() {
        return Ok(());
    }
    Err(parse_error(resp).await)
}

/// 房主关房：房间留在库里，只是标回离线。
pub async fn report_offline(state: &AppState, no: &str, session_id: &str) -> Result<(), AppError> {
    let token = require_token(state, "关闭房间")?;
    let mut url = format!("{}/v1/rooms/{}/session", connect_account::server(), no);
    if !session_id.is_empty() {
        url.push_str("?session=");
        url.push_str(&urlencode(session_id));
    }
    let resp = client()
        .delete(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|err| network_error("关闭房间", err))?;
    if resp.status().is_success() {
        return Ok(());
    }
    Err(parse_error(resp).await)
}

/// 上传封面（WebP 字节，前端已经压好）。
pub async fn upload_cover(state: &AppState, no: &str, bytes: &[u8]) -> Result<(), AppError> {    let token = require_token(state, "上传封面")?;
    let url = format!("{}/v1/rooms/{}/cover", connect_account::server(), no);
    let resp = client()
        .put(&url)
        .timeout(TIMEOUT)
        .bearer_auth(&token)
        .header(reqwest::header::CONTENT_TYPE, "image/webp")
        .body(bytes.to_vec())
        .send()
        .await
        .map_err(|err| network_error("上传封面", err))?;
    if resp.status().is_success() {
        return Ok(());
    }
    Err(parse_error(resp).await)
}

// ---------- 实时：长轮询 ----------

/// 单次等待的上限。服务端挂 25 秒，这里给 40 秒余量（跨洋 + 代理抖动）。
const WAIT_TIMEOUT: Duration = Duration::from_secs(40);

/// 拉一次房间详情。
///
/// 和列表一样允许匿名：从大厅点进概览页时可能还没登录。
pub async fn get(state: &AppState, no: &str) -> Result<RoomSummary, AppError> {
    let url = format!("{}/v1/rooms/{}", connect_account::server(), no);
    let mut req = client().get(&url).timeout(TIMEOUT);
    if let Some(token) = connect_account::token(state) {
        req = req.bearer_auth(token);
    }
    let resp = req
        .send()
        .await
        .map_err(|err| network_error("读取房间", err))?;
    let mut room: RoomSummary = parse(resp).await?;
    room.cover_url = absolute_cover(&connect_account::server(), &room.cover);
    Ok(room)
}

/// 长轮询：一直挂到房间有变化（或 25 秒超时）再返回最新一份。
///
/// 这不是「定时轮询」——安静的时候一个 25 秒只发一个请求，有变化立刻返回。
/// 房主改设置、开/关房、人数变化都会把这次等待叫醒。
pub async fn wait_room(state: &AppState, no: &str, since: i64) -> Result<RoomSummary, AppError> {
    let token = require_token(state, "同步房间")?;
    let url = format!(
        "{}/v1/rooms/{}/wait?rev={}",
        connect_account::server(),
        no,
        since
    );
    let resp = client()
        .get(&url)
        .timeout(WAIT_TIMEOUT)
        .bearer_auth(&token)
        .send()
        .await
        .map_err(|err| network_error("同步房间", err))?;
    let mut room: RoomSummary = parse(resp).await?;
    room.cover_url = absolute_cover(&connect_account::server(), &room.cover);
    Ok(room)
}

/// 当前在跑的房间监听。每 start 一次就把上一代踢掉。
static WATCH_GEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// 领一个新的监听代际号；旧代际的循环会自己退出。
pub fn watch_generation() -> u64 {
    WATCH_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1
}

fn watch_is_current(generation: u64) -> bool {
    WATCH_GEN.load(std::sync::atomic::Ordering::SeqCst) == generation
}

/// 监听循环本体。
///
/// **必须由调用方在 Tokio 运行时里 spawn**（命令层用 `tauri::async_runtime::spawn`）。
/// 之前在这里自己 `tokio::spawn`，而 Tauri 的同步命令跑在主线程上、没有运行时，
/// 直接 panic（`there is no reactor running`）把整个启动器带崩了。
pub async fn watch_loop(
    state: std::sync::Arc<AppState>,
    no: String,
    sink: std::sync::Arc<dyn Fn(RoomSummary) + Send + Sync>,
    generation: u64,
) {
    let mut since: i64 = -1;
    while watch_is_current(generation) {
        match wait_room(&state, &no, since).await {
            Ok(room) => {
                since = room.revision;
                sink(room);
            }
            Err(_) => {
                if !watch_is_current(generation) {
                    break;
                }
                // 断网 / 房间被删：退避一下再试，别打满日志
                tokio::time::sleep(Duration::from_secs(3)).await;
            }
        }
    }
}

/// 停掉当前监听（切出房间 / 关掉页面时调）。
pub fn unwatch() {
    WATCH_GEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
}

// ---------- 内部 ----------

fn require_token(state: &AppState, action: &str) -> Result<String, AppError> {
    connect_account::token(state).ok_or_else(|| {
        AppError::new(
            ErrorCode::Unauthorized,
            "还没有登录 XCL 账号",
            format!("登录之后才能{action}"),
        )
        .with_hint("在联机页登录，或用「添加账号 → 第三方账号」填自家认证地址")
    })
}

fn client() -> &'static reqwest::Client {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(TIMEOUT)
            .user_agent(format!("XCL/{}", env!("CARGO_PKG_VERSION")))
            .build()
            .unwrap_or_default()
    })
}

fn absolute_cover(server: &str, cover: &str) -> Option<String> {
    if cover.is_empty() || server.is_empty() {
        return None;
    }
    Some(format!("{server}{cover}"))
}

fn urlencode(text: &str) -> String {
    let mut out = String::with_capacity(text.len() * 3);
    for byte in text.as_bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

fn network_error(action: &str, err: reqwest::Error) -> AppError {
    let message = if err.is_timeout() {
        "连接超时，检查网络或服务器是否在运行".to_string()
    } else if err.is_connect() {
        format!("{action}失败：连不上联机服务器")
    } else {
        format!("{action}失败：{err}")
    };
    AppError::network("联机服务器连不上", message)
        .with_hint(format!("当前地址：{}", connect_account::server()))
}

async fn parse<T: serde::de::DeserializeOwned>(resp: reqwest::Response) -> Result<T, AppError> {
    if !resp.status().is_success() {
        return Err(parse_error(resp).await);
    }
    let text = resp.text().await.unwrap_or_default();
    serde_json::from_str(&text).map_err(|err| AppError::parse("服务器返回了看不懂的内容", err.to_string()))
}

/// 把服务端的 `{code, message}` 翻成用户能读的错误。
///
/// 房间接口的错误码是有语义的（房主不在 / 还没开游戏 / 密码不对），
/// 一律压成「请求失败」会让人根本不知道下一步该做什么。
async fn parse_error(resp: reqwest::Response) -> AppError {
    #[derive(Deserialize)]
    struct Body {
        #[serde(default)]
        code: String,
        #[serde(default)]
        message: String,
    }
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let body: Body = serde_json::from_str(&text).unwrap_or(Body {
        code: String::new(),
        message: format!("HTTP {}", status.as_u16()),
    });

    match body.code.as_str() {
        "bad_password" => AppError::validation("房号或密码不对", body.message)
            .with_hint("核对一下房号，私有房间还要填对密码"),
        "room_offline" => AppError::validation("房主不在", body.message)
            .with_hint("房间是永久存在的，等房主开房时再进"),
        "room_not_ready" => AppError::validation("房主还没把游戏打开", body.message)
            .with_hint("房主进游戏点「对局域网开放」之后就能进了"),
        "room_limit" => AppError::validation("房间太多了", body.message),
        "rate_limited" => AppError::network("操作太频繁", body.message)
            .with_hint("过一分钟再试"),
        "not_found" => AppError::not_found("房间不存在", body.message),
        "stale_session" => AppError::network("这场会话已经结束了", body.message),
        _ => match status.as_u16() {
            401 => AppError::new(ErrorCode::Unauthorized, "登录已失效", body.message)
                .with_hint("重新登录 XCL 账号后再试"),
            403 => AppError::validation("没有权限", body.message),
            429 => AppError::network("操作太频繁", body.message),
            400 => AppError::validation("请求被拒绝", body.message),
            _ => AppError::network("联机服务器出错了", body.message),
        },
    }
}
