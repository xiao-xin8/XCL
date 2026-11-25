//! 账号管理：持久化、登录、切换、刷新。
//!
//! 存储位置是 `<root>/accounts.toml` —— 跟 config.toml 分开，因为它含
//! accessToken，语义上是「账号数据」而不是「偏好设置」。同样用
//! 「临时文件 + rename」防写一半。
//!
//! 登录方式分三类：
//! - 离线：只有名字，UUID 由名字派生
//! - 第三方：Yggdrasil 协议，连自己填的认证服务器
//! - 微软正版：设备代码流（`msa_begin` / `msa_poll`）→ Xbox → 游戏令牌，
//!   平时靠 refresh token 静默续期

use std::fs;
use std::path::PathBuf;
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tracing::{info, warn};
use xcl_auth::msa::{DevicePoll, MsaClient, MsaTokens, RefreshedSession};
use xcl_auth::yggdrasil::{AuthlibLoginResult, AuthlibProfile, AuthlibSession, YggdrasilClient};
use xcl_auth::{Account, AccountKind, AccountStore, MsaCredentials, SkinModel};
use xcl_core::{AppError, ErrorCode, PathLayout};
use xcl_net::RaceWinner;

use crate::AppState;

/// MC 令牌过期时间提前 1 小时记账：
/// 到点就主动续期，续期失败的 1 小时宽限里旧令牌其实还能用。
const MSA_EXPIRY_MARGIN_SECS: i64 = 3600;
/// 设备码轮询连续传输失败的容忍次数：玩家正在浏览器里输码，
/// 一次网络抖动不该把登录搞死。
const MSA_POLL_MAX_FAILURES: u32 = 3;

/// authlib-injector 官方 artifact 清单：版本 / 下载地址 / SHA-256。
/// 与主流启动器用的是同一个入口。
const AUTHLIB_META_OFFICIAL: &str = "https://authlib-injector.yushi.moe/artifact/latest.json";
/// BMCLAPI 镜像清单；官方不可达时用它。
const AUTHLIB_META_MIRROR: &str =
    "https://bmclapi2.bangbang93.com/mirrors/authlib-injector/artifact/latest.json";
const AUTHLIB_OFFICIAL_HOST: &str = "authlib-injector.yushi.moe";
const AUTHLIB_MIRROR_HOST: &str = "bmclapi2.bangbang93.com/mirrors/authlib-injector";
/// 官方先跑 1 秒，镜像随后加入。两边都是很小的 JSON，不用等满 5 秒。
const AUTHLIB_META_HEDGE: Duration = Duration::from_secs(1);
/// 必须下载时的清单总超时。
const AUTHLIB_META_TIMEOUT: Duration = Duration::from_secs(20);
/// 单个 jar 地址的超时。文件只有几百 KB，8 秒足够。
const AUTHLIB_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(8);

/// 落盘的账号表。字段与 `AccountStore` 一致，单独一个类型是为了
/// 文件格式（加 `schema` 版本号）将来能演进。
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AccountsFile {
    #[serde(default)]
    pub accounts: Vec<Account>,
    #[serde(default)]
    pub active_id: Option<String>,
}

impl AccountsFile {
    pub fn into_store(self) -> AccountStore {
        let mut store = AccountStore {
            accounts: self.accounts,
            active_id: self.active_id,
        };
        // 读进来就排成创建序：store 本体的顺序 = 列表顺序，
        // 「删当前账号后让位给最早的」才和列表显示一致
        store.sort_by_created_at();
        store
    }
}

/// 给前端的账号视图。
///
/// 脱敏：不带 password / accessToken。前端只需要知道「有没有存密码」
/// （决定刷新按钮亮不亮），不需要知道密码本身。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AccountView {
    pub id: String,
    pub kind: AccountKind,
    pub username: String,
    pub uuid: String,
    pub server_url: Option<String>,
    pub email: Option<String>,
    /// 是否保存了密码（能用来刷新 token）
    pub has_password: bool,
    /// 是否是当前账号
    pub active: bool,
    /// 创建时间（Unix 毫秒）。后端已按它排好序，前端原样渲染。
    pub created_at_ms: i64,
    /// 离线账号手动选的默认皮肤模型；`None` = 按 UUID 自动
    pub skin_model: Option<SkinModel>,
    /// 这条账号是自己长出来的（XCL 账号），不是手动添加的。
    ///
    /// 它跟着联机登录态走：登录后有、登出后没，界面上不能删、也
    /// 不该显示邮箱/密码那些只有第三方账号才有的东西。
    pub managed: bool,
}

/// 登录第三方账号的结果。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[serde(tag = "outcome")]
pub enum AuthlibLoginOutcome {
    /// 登录成功，账号已入库并置为当前
    LoggedIn(AccountView),
    /// 账号下有多个角色，要选一个
    NeedProfile {
        profiles: Vec<AuthlibProfile>,
        /// 回显，让前端确认连的是哪台服务器
        server_url: String,
    },
}

/// base64 编码（标准字母表 + padding）。authlib-injector 的 prefetched
/// 参数要的就是这个。
fn base64_encode(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// 读账号表。缺文件 = 空表（不是错误）。
pub fn load(layout: &PathLayout) -> Result<AccountStore, AppError> {
    let path = layout.authlib_accounts_file();
    if !path.exists() {
        return Ok(AccountStore::default());
    }
    let text = fs::read_to_string(&path).map_err(|e| AppError::io(&e, "读取账号文件"))?;
    let file: AccountsFile = toml::from_str(&text).map_err(|e| {
        AppError::parse(
            "账号文件格式错误",
            format!("{}：{e}", path.display()),
        )
        .with_hint("可以删除该文件，所有账号需要重新添加")
    })?;
    Ok(file.into_store())
}

/// 写账号表（临时文件 + rename）。
pub fn save(layout: &PathLayout, store: &AccountStore) -> Result<(), AppError> {
    let path = layout.authlib_accounts_file();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| AppError::io(&e, "创建账号目录"))?;
    }
    let file = AccountsFile {
        accounts: store.accounts.clone(),
        active_id: store.active_id.clone(),
    };
    let text = toml::to_string_pretty(&file)
        .map_err(|e| AppError::parse("账号序列化失败", e.to_string()))?;
    let tmp = path.with_extension("toml.tmp");
    fs::write(&tmp, text).map_err(|e| AppError::io(&e, "写入账号文件"))?;
    fs::rename(&tmp, &path).map_err(|e| AppError::io(&e, "替换账号文件"))?;
    Ok(())
}

fn view(account: &Account, active_id: Option<&str>) -> AccountView {
    AccountView {
        id: account.id.clone(),
        kind: account.kind,
        username: account.username.clone(),
        uuid: account.uuid.clone(),
        server_url: account.server_url.clone(),
        email: account.email.clone(),
        has_password: account.password.as_ref().is_some_and(|p| !p.is_empty()),
        active: Some(account.id.as_str()) == active_id,
        created_at_ms: account.created_at_ms,
        skin_model: account.skin_model,
        managed: is_xcl_account(account),
    }
}

// ---------- XCL 账号（自家外置登录）----------

/// 自家 Yggdrasil API 根的路径段。和 `xcld` 的路由一致，改这里等于改协议。
const XCL_YGG_PATH: &str = "/mcapi";

/// 自家 Yggdrasil API 根，形如 `https://account.example.com/mcapi`。
///
/// 没注入账号服务地址（自编译的公开版）时是 `None` —— 那种构建里
/// 「XCL 账号」这个概念根本不存在，所有相关逻辑自然跳过。
pub fn xcl_ygg_url() -> Option<String> {
    let base = crate::connect_account::server();
    let base = base.trim_end_matches('/');
    (!base.is_empty()).then(|| format!("{base}{XCL_YGG_PATH}"))
}

/// 这条账号是不是由登录态自动维护的 XCL 账号。
///
/// 判据是认证服务器地址，不另存标记：手动填了自家地址的账号
/// 也是同一个东西，不该出现「两个 XCL 账号」。
pub fn is_xcl_account(account: &Account) -> bool {
    if !account.is_authlib() {
        return false;
    }
    match (account.server_url.as_deref(), xcl_ygg_url()) {
        (Some(url), Some(own)) => url.trim_end_matches('/') == own,
        _ => false,
    }
}

/// 把当前登录态同步成一条账号：登录了就有，没登录就没有。
///
/// 幂等，可以随便调。已有账号并且名字、令牌都在时直接返回，不出网 ——
/// 账号页每次打开都会走一遍，不能每次都打一次服务端。
pub async fn sync_xcl_account(state: &AppState) -> Result<Option<AccountView>, AppError> {
    let Some(server_url) = xcl_ygg_url() else {
        return Ok(None);
    };
    let session = crate::connect_account::state(state);
    if !session.signed_in {
        forget_xcl_account(state);
        return Ok(None);
    }
    let Some(username) = session.username.clone() else {
        return Ok(None);
    };

    let existing = {
        let store = state.lock_accounts();
        store
            .accounts
            .iter()
            .find(|a| is_xcl_account(a))
            .cloned()
    };
    if let Some(account) = existing.as_ref()
        && account.username == username
        && account.access_token.as_ref().is_some_and(|t| !t.is_empty())
    {
        let store = state.lock_accounts();
        return Ok(Some(view(account, store.active_id.as_deref())));
    }

    let issued = crate::connect_account::issue_ygg_token(state).await?;
    let mut store = state.lock_accounts();
    let account = Account {
        // 已经有一条就沿用它的 id 与创建时间：前端选中状态不会因为
        // 一次同步就丢掉
        id: existing
            .as_ref()
            .map(|a| a.id.clone())
            .unwrap_or_else(xcl_auth::new_id),
        kind: AccountKind::Authlib,
        username: issued.name,
        uuid: issued.uuid,
        created_at_ms: existing
            .as_ref()
            .map(|a| a.created_at_ms)
            .unwrap_or_else(xcl_auth::now_ms),
        skin_model: None,
        server_url: Some(server_url),
        email: None,
        password: None,
        access_token: Some(issued.access_token),
        client_token: Some(issued.client_token),
        msa: None,
    };
    store.upsert(account.clone());
    // 一个账号都没有时，长出来的这条直接当当前账号
    if store.active_id.is_none() {
        store.set_active(&account.id);
    }
    save(&state.layout, &store)?;
    Ok(Some(view(&account, store.active_id.as_deref())))
}

/// 登录态没了就把这条账号收掉。当前账号被收掉时后端会让位给剩下的第一个。
pub fn forget_xcl_account(state: &AppState) {
    let mut store = state.lock_accounts();
    let before = store.accounts.len();
    let xcl: Vec<String> = store
        .accounts
        .iter()
        .filter(|a| is_xcl_account(a))
        .map(|a| a.id.clone())
        .collect();
    for id in xcl {
        store.remove(&id);
    }
    if store.accounts.len() != before {
        let _ = save(&state.layout, &store);
    }
}

// ---------- 微软登录（设备代码流）----------

/// `msa_begin` 给前端的验证码信息。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MsaLoginStart {
    /// 玩家要在网页里输入的短码。
    pub user_code: String,
    /// 输码的网址。
    pub verification_uri: String,
    /// 服务端给的整句指引（已本地化），直接显示。
    pub message: String,
    pub expires_in_seconds: u64,
}

/// `msa_poll` 的结果。登录是「命令 + 轮询」模式：前端定时 tick，
/// 节奏由后端状态机把关（没到点直接回 waiting，不打微软）。
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum MsaPollView {
    /// 还在等玩家输码（含网络抖动被容忍的间隙）
    Waiting,
    /// 登录完成，账号已入库并置为当前
    Done(AccountView),
}

/// 设备码登录的进行中状态。挂在 `AppState::msa_login`，取消或终止时清掉。
/// 纯数据 + 节奏规则，不碰网络，可单测。
pub struct MsaPendingLogin {
    device_code: String,
    /// 这次登录用的 Azure 应用 id。跟着状态走而不是每次现读配置：
    /// 玩家中途改了 id，轮询还得用同一份，否则微软那头对不上。
    client_id: String,
    /// 设备码本身的有效期（只约束「等输码」阶段；拿到微软令牌后作废）
    deadline_ms: i64,
    /// 最早发起下一次轮询的时刻
    next_poll_ms: i64,
    /// 当前轮询间隔（slow_down 后永久 +5 秒，RFC 8628）
    interval_ms: i64,
    /// 连续传输失败次数（超过 `MSA_POLL_MAX_FAILURES` 终止）
    consecutive_failures: u32,
    /// 设备码换到的微软令牌。链失败时留着它 —— 重试直接跑链，
    /// 不再走浏览器（设备码是一次性的，丢了就得重新输码）。
    ms_tokens: Option<MsaTokens>,
}

impl MsaPendingLogin {
    fn new(
        device_code: String,
        client_id: String,
        expires_in_secs: u64,
        interval_secs: u64,
        now_ms: i64,
    ) -> Self {
        let interval_ms = (interval_secs.max(1) as i64) * 1000;
        Self {
            device_code,
            client_id,
            deadline_ms: now_ms + (expires_in_secs as i64) * 1000,
            next_poll_ms: now_ms + interval_ms,
            interval_ms,
            consecutive_failures: 0,
            ms_tokens: None,
        }
    }

    fn poll_due(&self, now_ms: i64) -> bool {
        now_ms >= self.next_poll_ms
    }

    fn is_expired(&self, now_ms: i64) -> bool {
        now_ms >= self.deadline_ms
    }

    fn note_pending(&mut self, now_ms: i64) {
        self.consecutive_failures = 0;
        self.next_poll_ms = now_ms + self.interval_ms;
    }

    /// slow_down：间隔永久 +5 秒（RFC 8628 §3.5）。
    fn note_slow_down(&mut self, now_ms: i64) {
        self.consecutive_failures = 0;
        self.interval_ms += 5_000;
        self.next_poll_ms = now_ms + self.interval_ms;
    }

    /// 传输失败。返回 `false` = 容忍额度用完，该终止了。
    fn note_failure(&mut self, now_ms: i64) -> bool {
        self.consecutive_failures += 1;
        self.next_poll_ms = now_ms + self.interval_ms;
        self.consecutive_failures <= MSA_POLL_MAX_FAILURES
    }
}

/// MC 令牌的记账过期时间 = 签发时刻 + `expires_in` − 1 小时提前量。
fn mc_expires_at(expires_in_secs: u64) -> i64 {
    let effective = (expires_in_secs as i64) - MSA_EXPIRY_MARGIN_SECS;
    xcl_auth::now_ms() + effective.max(0) * 1000
}

/// 真正的硬过期（记账过期 + 提前量）。网络失败时靠它判断
/// 「旧令牌还剩多少命」：记账过期 ≠ 真过期。
fn mc_hard_expires_at(creds: &MsaCredentials) -> i64 {
    creds.mc_expires_ms + MSA_EXPIRY_MARGIN_SECS * 1000
}

/// 一次链路跑完的账号（入库前的草稿）。
fn build_msa_account(session: &xcl_auth::msa::McSession, tokens: &MsaTokens) -> Account {
    Account {
        id: xcl_auth::new_id(),
        kind: AccountKind::Microsoft,
        username: session.name.clone(),
        uuid: session.uuid.clone(),
        created_at_ms: xcl_auth::now_ms(),
        skin_model: None,
        server_url: None,
        email: None,
        password: None,
        access_token: None,
        client_token: None,
        msa: Some(MsaCredentials {
            refresh_token: tokens.refresh_token.clone(),
            mc_access_token: session.mc_access_token.clone(),
            mc_expires_ms: mc_expires_at(session.expires_in),
        }),
    }
}

impl AppState {
    // ---------- 查询 ----------

    /// 所有账号，按创建时间升序（当前账号不置顶）。
    ///
    /// 顺序稳定是需求：按添加顺序找账号，切换账号不该让
    /// 列表跳位。新建账号排最后，删掉再建会跑到末尾——符合直觉。
    pub fn accounts(&self) -> Vec<AccountView> {
        let store = self.lock_accounts();
        let active = store.active_id.clone();
        let mut sorted = store.accounts.clone();
        sorted.sort_by_key(|a| a.created_at_ms);
        sorted.iter().map(|a| view(a, active.as_deref())).collect()
    }

    /// 当前账号。空表时（理论不上会发生，init 时已补）返回 `None`。
    pub fn active_account(&self) -> Option<AccountView> {
        let store = self.lock_accounts();
        let active = store.active_id.clone();
        store.active().map(|a| view(a, active.as_deref()))
    }

    // ---------- 离线登录 ----------

    /// 添加一个离线账号并切为当前。
    ///
    /// 同名账号只留一个：离线 UUID 由名字唯一决定，重复条目没有意义。
    /// 重加同名账号时沿用原创建时间——看起来还是原来那个账号，
    /// 不该因为重新点了一次「添加」就蹦到列表末尾。
    pub fn add_offline_account(&self, name: &str) -> Result<AccountView, AppError> {
        // 校验放在 xcl-auth，前端拿到的错误文案可以直接显示
        let account = Account::offline(name)?;
        let mut store = self.lock_accounts();
        // 同 UUID（同名字）的旧条目直接顶掉，id 与创建时间沿用，前端引用不会断
        let existing = store
            .accounts
            .iter()
            .find(|a| a.uuid == account.uuid && a.kind == AccountKind::Offline)
            .map(|a| (a.id.clone(), a.created_at_ms));
        let account = match existing {
            Some((id, created_at_ms)) => Account { id, created_at_ms, ..account },
            None => account,
        };
        store.upsert(account.clone());
        store.set_active(&account.id);
        save(&self.layout, &store)?;
        Ok(view(&account, Some(&account.id)))
    }

    // ---------- 第三方登录 ----------

    /// 用邮箱 + 密码登录第三方服务器。
    ///
    /// `profile_id`：账号有多个角色时，前端选一个再带回来；
    /// `None` 表示「服务端给哪个用哪个」（单角色时就是它）。
    /// 多角色且没选时返回 `NeedProfile`，由前端弹选择。
    pub async fn add_authlib_account(
        &self,
        server_url: &str,
        email: &str,
        password: &str,
        profile_id: Option<&str>,
        remember_password: bool,
    ) -> Result<AuthlibLoginOutcome, AppError> {
        let server_url = xcl_auth::normalize_server_url(server_url)?;
        if email.trim().is_empty() {
            return Err(AppError::validation("邮箱不能为空", "填写登录用的邮箱")
                .with_hint("第三方登录用的是你在那个网站上注册的账号"));
        }
        if password.is_empty() {
            return Err(AppError::validation("密码不能为空", "填写账号密码")
                .with_hint("密码只用于向认证服务器换取登录凭据"));
        }

        let client = YggdrasilClient::new(&server_url)?;
        // 已存同服务器的账号就复用它 的 clientToken，保持「同一台设备」的身份
        let existing_token = {
            let store = self.lock_accounts();
            store
                .accounts
                .iter()
                .find(|a| a.is_authlib() && a.server_url.as_deref() == Some(server_url.as_str()))
                .and_then(|a| a.client_token.clone())
        };
        let session = match client
            .authenticate(email, password, existing_token.as_deref())
            .await?
        {
            AuthlibLoginResult::LoggedIn(session) => session,
            // 多角色：带了 profile_id 就从这一次的响应里定；没带就让他选
            AuthlibLoginResult::NeedProfile { session, profiles } => {
                if profile_id.is_none() {
                    return Ok(AuthlibLoginOutcome::NeedProfile {
                        profiles,
                        server_url,
                    });
                }
                session
            }
        };

        let profile = pick_profile(&session, profile_id)?;
        let account = build_account(
            &server_url,
            email,
            password,
            remember_password,
            &session,
            profile,
            existing_token,
        );
        self.store_authlib_account(account)
    }

    /// 刷新第三方账号的 token。密码是登录时存的（选了「记住密码」）。
    pub async fn refresh_authlib_account(&self, id: &str) -> Result<AccountView, AppError> {
        let account = {
            let store = self.lock_accounts();
            store.find(id).cloned()
        }
        .ok_or_else(|| AppError::not_found("账号不存在", "它可能已经被删掉了"))?;

        if !account.is_authlib() {
            return Err(AppError::unsupported(
                "离线账号不需要刷新",
                "离线登录不依赖任何服务器，随时可用",
            ));
        }
        let (Some(server_url), Some(access_token), Some(client_token)) =
            (account.server_url.clone(), account.access_token.clone(), account.client_token.clone())
        else {
            return Err(AppError::validation(
                "这个账号没有登录凭据",
                "删掉它重新登录一次",
            ));
        };

        let profile = AuthlibProfile {
            id: account.uuid.clone(),
            name: account.username.clone(),
        };
        let client = YggdrasilClient::new(&server_url)?;
        let session = match client
            .refresh(&access_token, &client_token, &profile)
            .await?
        {
            AuthlibLoginResult::LoggedIn(s) => s,
            AuthlibLoginResult::NeedProfile { .. } => {
                return Err(AppError::unsupported(
                    "token 已失效",
                    "刷新时服务器要求重新选择角色，删掉账号重新登录吧",
                ))
            }
        };

        let mut updated = account.clone();
        updated.access_token = Some(session.access_token);
        updated.client_token = Some(session.client_token);
        let mut store = self.lock_accounts();
        store.upsert(updated.clone());
        save(&self.layout, &store)?;
        Ok(view(&updated, store.active_id.as_deref()))
    }

    /// 让一个第三方账号的 token 失效（服务器侧登出）。
    ///
    /// 失败不阻塞删除 —— 本地删掉才是要的结果。
    pub async fn signout_authlib_account(&self, id: &str) -> Result<(), AppError> {
        let account = {
            let store = self.lock_accounts();
            store.find(id).cloned()
        };
        let Some(account) = account else {
            return Ok(());
        };
        if !account.is_authlib() {
            return Ok(());
        }
        let (Some(server_url), Some(access_token), Some(client_token)) = (
            account.server_url.clone(),
            account.access_token.clone(),
            account.client_token.clone(),
        ) else {
            return Ok(());
        };
        let client = YggdrasilClient::new(&server_url)?;
        // 服务端不在线也照样删本地账号
        let _ = client.invalidate(&access_token, &client_token).await;
        Ok(())
    }

    // ---------- 微软登录（设备代码流）----------

    /// 微软登录用的 Azure 应用 id。
    ///
    /// 玩家在「添加账号 → 微软账号」里可以自己填一个，存在 `config.toml`；
    /// 没填才回落到构建期烘进二进制的那份。两边都空就会由 `MsaClient::new`
    /// 报「还没有填微软应用 ID」—— 那句话是给玩家看的最后一道兜底。
    fn msa_client_id(&self) -> String {
        let custom = self.config().msa_client_id.trim().to_string();
        if custom.is_empty() {
            xcl_core::config::MSA_CLIENT_ID.to_string()
        } else {
            custom
        }
    }

    /// 第一步：取设备码，返回给前端展示的验证码信息。
    ///
    /// 已有进行中的登录会被顶掉 —— 「重新点一次登录」的直觉就是重来。
    pub async fn msa_begin(&self) -> Result<MsaLoginStart, AppError> {
        let client_id = self.msa_client_id();
        let client = MsaClient::new(&client_id)?;
        let code = client.start_device_code().await?;
        let pending = MsaPendingLogin::new(
            code.device_code.clone(),
            client_id,
            code.expires_in,
            code.interval,
            xcl_auth::now_ms(),
        );
        *self.lock_msa_login() = Some(pending);
        Ok(MsaLoginStart {
            user_code: code.user_code,
            verification_uri: code.verification_uri,
            message: code.message,
            expires_in_seconds: code.expires_in,
        })
    }

    /// 轮询一次登录进度。前端定时调用即可，节奏由后端把关：
    /// 没到点直接回 `Waiting`（不打微软）；到点查一次并顺好下一次时刻。
    ///
    /// 失败分两种：网络抖动（容忍 3 次，继续等 —— 玩家正在输码）与
    /// 终止性错误（取消/过期/封禁……直接报错并清掉状态）。
    pub async fn msa_poll(&self) -> Result<MsaPollView, AppError> {
        let Some(mut pending) = self.lock_msa_login().take() else {
            return Err(AppError::validation(
                "没有正在进行的微软登录",
                "先点登录获取验证码",
            ));
        };
        let now = xcl_auth::now_ms();

        // 已经有微软令牌（上次链失败的重试路径）：直接接着跑链，
        // 不碰设备码接口 —— 设备码是一次性的
        if let Some(tokens) = pending.ms_tokens.clone() {
            return self.msa_run_chain(pending, &tokens).await;
        }

        if pending.is_expired(now) {
            return Err(AppError::validation("验证码过期了", "登录用时太长，验证码已经失效")
                .with_hint("重新点一次登录，拿一个新的验证码"));
        }
        if !pending.poll_due(now) {
            *self.lock_msa_login() = Some(pending);
            return Ok(MsaPollView::Waiting);
        }

        let client = MsaClient::new(&pending.client_id)?;
        match client.poll_device_token(&pending.device_code).await {
            Ok(DevicePoll::Pending) => {
                pending.note_pending(now);
                *self.lock_msa_login() = Some(pending);
                Ok(MsaPollView::Waiting)
            }
            Ok(DevicePoll::SlowDown) => {
                pending.note_slow_down(now);
                *self.lock_msa_login() = Some(pending);
                Ok(MsaPollView::Waiting)
            }
            Ok(DevicePoll::Done(tokens)) => {
                pending.ms_tokens = Some(tokens.clone());
                self.msa_run_chain(pending, &tokens).await
            }
            Err(err) => {
                if err.code == ErrorCode::Network && pending.note_failure(now) {
                    warn!(error = %err, "微软登录轮询失败，继续等玩家输码");
                    *self.lock_msa_login() = Some(pending);
                    return Ok(MsaPollView::Waiting);
                }
                // 终止性错误：pending 已被 take，丢弃即终止
                Err(err)
            }
        }
    }

    /// 取消进行中的微软登录（关弹窗/换账号）。
    pub fn msa_cancel(&self) {
        *self.lock_msa_login() = None;
    }

    /// 拿到微软令牌后跑链、入库。链失败时：网络类保留状态（含令牌），
    /// 下次 `msa_poll` 直接重试链；终止类（没买游戏、封禁……）清状态。
    async fn msa_run_chain(
        &self,
        pending: MsaPendingLogin,
        tokens: &MsaTokens,
    ) -> Result<MsaPollView, AppError> {
        let client = MsaClient::new(&pending.client_id)?;
        match client.minecraft_chain(&tokens.access_token).await {
            Ok(session) => {
                let account = build_msa_account(&session, tokens);
                let view = self.store_msa_account(account)?;
                *self.lock_msa_login() = None;
                Ok(MsaPollView::Done(view))
            }
            Err(err) => {
                if err.code == ErrorCode::Network {
                    *self.lock_msa_login() = Some(pending);
                }
                Err(err)
            }
        }
    }

    /// 微软账号入库。同 UUID 重新登录沿用原 id 与创建时间 ——
    /// 列表里不出现双胞胎，前端引用也不会断。
    fn store_msa_account(&self, mut account: Account) -> Result<AccountView, AppError> {
        let mut store = self.lock_accounts();
        if let Some(old) = store
            .accounts
            .iter()
            .find(|a| a.kind == AccountKind::Microsoft && a.uuid == account.uuid)
        {
            account.id = old.id.clone();
            account.created_at_ms = old.created_at_ms;
        }
        store.upsert(account.clone());
        store.set_active(&account.id);
        save(&self.layout, &store)?;
        Ok(view(&account, Some(&account.id)))
    }

    /// 手动刷新微软账号（账号页的「刷新登录」）。强制续期，不看记账过期时间。
    pub async fn refresh_microsoft_account(&self, id: &str) -> Result<AccountView, AppError> {
        let account = {
            let store = self.lock_accounts();
            store.find(id).cloned()
        }
        .ok_or_else(|| AppError::not_found("账号不存在", "它可能已经被删掉了"))?;
        if !account.is_microsoft() {
            return Err(AppError::unsupported(
                "这个账号不需要这样刷新",
                "只有微软账号走这套续期",
            ));
        }
        self.renew_msa(&account, true).await
    }

    /// 按账号类型分派的刷新入口（`account_refresh` 命令用）。
    pub async fn refresh_account(&self, id: &str) -> Result<AccountView, AppError> {
        let kind = {
            let store = self.lock_accounts();
            store.find(id).map(|a| (a.kind, is_xcl_account(a)))
        };
        match kind {
            None => Err(AppError::not_found("账号不存在", "它可能已经被删掉了")),
            // 自家账号不需要密码：联机会话还在就重新签一张
            Some((_, true)) => sync_xcl_account(self)
                .await?
                .ok_or_else(|| {
                    AppError::new(
                        ErrorCode::Unauthorized,
                        "XCL 账号登录已失效",
                        "这条账号跟着联机登录态走，重新登录之后会自动回来",
                    )
                    .with_hint("去联机页登录，或重新添加一次")
                }),
            Some((AccountKind::Authlib, false)) => self.refresh_authlib_account(id).await,
            Some((AccountKind::Microsoft, false)) => self.refresh_microsoft_account(id).await,
            Some((AccountKind::Offline, false)) => Err(AppError::unsupported(
                "离线账号不需要刷新",
                "离线登录不依赖任何服务器，随时可用",
            )),
        }
    }

    /// 续期一个微软账号。`force = true` 时不看记账过期时间（手动刷新）。
    ///
    /// 顺序是硬性的（`xcl_auth::msa::refresh_full` 的契约）：轮换后的
    /// refresh token 先落盘，再跑 Xbox 链 —— 微软的 refresh token
    /// 用一次旧的就作废，链中途失败也不能把新的丢掉（丢了 = 账号会被踢下线）。
    async fn renew_msa(&self, account: &Account, force: bool) -> Result<AccountView, AppError> {
        // 并发保护：启动前自动续期与手动「刷新登录」可能撞车
        let _guard = self.msa_refresh_lock.lock().await;

        // 拿到锁再读一次 —— 可能刚被另一边刷完
        let fresh = {
            let store = self.lock_accounts();
            store.find(&account.id).cloned()
        }
        .ok_or_else(|| AppError::not_found("账号不存在", "它可能已经被删掉了"))?;
        let Some(creds) = fresh.msa.clone() else {
            return Err(AppError::validation(
                "这个账号还没有登录凭据",
                format!("{} 的登录状态已失效", fresh.username),
            )
            .with_hint("删掉它重新登录一次"));
        };
        if !force && xcl_auth::now_ms() < creds.mc_expires_ms {
            // 快路径：还没到提前量（无需登录）
            return Ok(view(&fresh, self.lock_accounts().active_id.as_deref()));
        }

        let client = MsaClient::new(&self.msa_client_id())?;
        let id = fresh.id.clone();
        let out = client
            .refresh_full(&creds.refresh_token, |rotated| {
                self.save_msa_refresh_token(&id, rotated)
            })
            .await?;
        self.save_msa_session(&id, &out)
    }

    /// 轮换后的 refresh token 立刻落盘（续期链路里最先做的一件事）。
    fn save_msa_refresh_token(&self, id: &str, rotated: &str) -> Result<(), AppError> {
        let mut store = self.lock_accounts();
        let Some(mut account) = store.find(id).cloned() else {
            return Err(AppError::not_found("账号不存在", "它可能已经被删掉了"));
        };
        if let Some(creds) = account.msa.as_mut() {
            creds.refresh_token = rotated.to_string();
        }
        store.upsert(account);
        save(&self.layout, &store)
    }

    /// 链跑完后把新游戏令牌写回账号文件。
    fn save_msa_session(
        &self,
        id: &str,
        out: &RefreshedSession,
    ) -> Result<AccountView, AppError> {
        let mut store = self.lock_accounts();
        let Some(mut account) = store.find(id).cloned() else {
            return Err(AppError::not_found("账号不存在", "它可能已经被删掉了"));
        };
        account.msa = Some(MsaCredentials {
            refresh_token: out.tokens.refresh_token.clone(),
            mc_access_token: out.session.mc_access_token.clone(),
            mc_expires_ms: mc_expires_at(out.session.expires_in),
        });
        // 官方档案改过名就跟着更新
        account.username = out.session.name.clone();
        store.upsert(account.clone());
        save(&self.layout, &store)?;
        Ok(view(&account, store.active_id.as_deref()))
    }

    // ---------- 管理 ----------

    /// 删除账号（含服务器侧登出，失败也删）。
    pub async fn remove_account(&self, id: &str) -> Result<(), AppError> {
        // 服务端不在线也照样删本地账号 —— 本地删掉才是要的结果
        let _ = self.signout_authlib_account(id).await;
        let mut store = self.lock_accounts();
        if !store.remove(id) {
            return Err(AppError::not_found("账号不存在", "它可能已经被删掉了"));
        }
        save(&self.layout, &store)?;
        Ok(())
    }

    /// 设置离线账号的默认皮肤模型（Steve / Alex）。
    ///
    /// 第三方账号的皮肤由服务器 textures metadata 决定，不提供这个开关。
    /// 改的是账号偏好，不改 `uuid` 本身 —— 启动和预览时再按模型调整末 5 位。
    pub fn set_offline_skin_model(
        &self,
        id: &str,
        model: SkinModel,
    ) -> Result<AccountView, AppError> {
        let mut store = self.lock_accounts();
        let index = store
            .accounts
            .iter()
            .position(|a| a.id == id)
            .ok_or_else(|| AppError::not_found("账号不存在", "它可能已经被删掉了"))?;
        if store.accounts[index].kind != AccountKind::Offline {
            return Err(AppError::unsupported(
                "只有离线账号能选默认皮肤",
                "微软与第三方账号的皮肤由账号自身决定",
            ));
        }
        store.accounts[index].skin_model = Some(model);
        save(&self.layout, &store)?;
        let account = store.accounts[index].clone();
        Ok(view(&account, store.active_id.as_deref()))
    }

    /// 切换当前账号。
    pub fn set_active_account(&self, id: &str) -> Result<AccountView, AppError> {
        let mut store = self.lock_accounts();
        if !store.set_active(id) {
            return Err(AppError::not_found("账号不存在", "它可能已经被删掉了"));
        }
        save(&self.layout, &store)?;
        let account = store.find(id).cloned().expect("刚 set_active 成功");
        Ok(view(&account, Some(id)))
    }

    // ---------- 启动时用 ----------

    /// 启动前的登录态总保证。按账号类型分派：
    /// 离线不联网；第三方走 validate/refresh；微软走静默续期。
    pub(crate) async fn ensure_account_session(&self) -> Result<(), AppError> {
        let kind = {
            let store = self.lock_accounts();
            store.active().map(|a| a.kind)
        };
        match kind {
            Some(AccountKind::Authlib) => self.ensure_authlib_session().await,
            Some(AccountKind::Microsoft) => self.ensure_microsoft_session().await,
            _ => Ok(()),
        }
    }

    /// 启动前的微软会话保证。原则与第三方账号同源（见 `ensure_authlib_session`）：
    /// 网络不通不拦启动 —— 记账过期时间提前了 1 小时，「记账过期」时
    /// 旧令牌往往还能再用一小时，宁可带旧凭据让游戏自己报错，也别因为一次
    /// 抖动把人挡在门外。只有服务端明确说「登录态不认了」（invalid_grant）
    /// 才要求重新登录；网络失败时仅当硬过期（记账 + 1 小时）才拦。
    pub(crate) async fn ensure_microsoft_session(&self) -> Result<(), AppError> {
        let account = {
            let store = self.lock_accounts();
            store.active().cloned()
        };
        let Some(account) = account else {
            return Ok(());
        };
        if !account.is_microsoft() || account.msa.is_none() {
            // 缺凭据的情况交给 `player_profile` 报，那里的文案更具体
            return Ok(());
        }
        match self.renew_msa(&account, false).await {
            Ok(_) => Ok(()),
            Err(err) if err.code == ErrorCode::Network => {
                let hard_expired = account
                    .msa
                    .as_ref()
                    .is_some_and(|c| xcl_auth::now_ms() >= mc_hard_expires_at(c));
                if hard_expired {
                    return Err(AppError::network(
                        "登录状态无法续期",
                        format!(
                            "{} 的游戏令牌已经过期，续期又连不上微软服务",
                            account.username
                        ),
                    )
                    .with_hint("检查网络后重试；网络恢复后启动时会自动续期"));
                }
                warn!(error = %err, "微软登录续期失败，先带旧凭据启动");
                Ok(())
            }
            Err(err) => Err(err),
        }
    }

    /// 当前账号的玩家档案。给 `xcl_core::launch::PlayerProfile` 用。
    ///
    /// 启动前确认第三方账号的登录状态还有效。
    ///
    /// 每次启动都走一遍登录（「登录」子任务），
    /// 只是它拿存下来的密码重新认证，所以看起来「怎么那么快」。
    /// 我们做得更省：先问一句，能不重登就不重登。
    ///
    /// 1. `/authserver/validate` —— 一次 POST，几十毫秒，问 token 还有效吗；
    /// 2. 失效才 `/authserver/refresh` —— 用 accessToken + clientToken 换新的，写回账号文件；
    /// 3. refresh 也不行、但存了密码 —— 才 `/authserver/authenticate` 整份重登。
    ///
    /// 离线账号不联网，直接返回。网络不通不拦启动：宁可带旧凭据让游戏自己报错，
    /// 也别因为一次抖动把人挡在门外；只有服务器明确说「这个 token 不认」才算过期。
    pub(crate) async fn ensure_authlib_session(&self) -> Result<(), AppError> {
        let account = {
            let store = self.lock_accounts();
            store.active().cloned()
        };
        let Some(account) = account else {
            return Ok(());
        };
        if !account.is_authlib() {
            return Ok(());
        }
        let (Some(server_url), Some(access_token), Some(client_token)) = (
            account.server_url.clone(),
            account.access_token.clone(),
            account.client_token.clone(),
        ) else {
            // 缺凭据的情况交给 `player_profile` 报，那里的文案更具体
            return Ok(());
        };

        let client = YggdrasilClient::new(&server_url)?;
        match client.validate(&access_token, &client_token).await {
            Ok(true) => return Ok(()),
            Ok(false) => {}
            Err(err) => {
                // 服务器连不上 / 返回了怪东西：先按「还有效」处理
                warn!(error = %err, "校验登录状态失败，先带旧凭据启动");
                return Ok(());
            }
        }

        // token 过期：先试着刷新（不需要密码）
        let profile = AuthlibProfile {
            id: account.uuid.clone(),
            name: account.username.clone(),
        };
        if let Ok(AuthlibLoginResult::LoggedIn(session)) = client
            .refresh(&access_token, &client_token, &profile)
            .await
        {
            return self.store_session(&account.id, session);
        }

        // 刷新也不行，只有「记住了密码」才能整份重登
        if let (Some(email), Some(password)) = (account.email.clone(), account.password.clone()) {
            if let Ok(result) = client
                .authenticate(&email, &password, Some(&client_token))
                .await
            {
                // NeedProfile 也照用：角色已经定过（`player_profile` 用的是存下的 uuid）
                let session = match result {
                    AuthlibLoginResult::LoggedIn(session) => session,
                    AuthlibLoginResult::NeedProfile { session, .. } => session,
                };
                return self.store_session(&account.id, session);
            }
        }

        // 自家账号不存密码：联机会话还在，就让服务端重新签一张
        if is_xcl_account(&account) && sync_xcl_account(self).await.is_ok() {
            return Ok(());
        }

        Err(AppError::validation(
            "登录状态已过期",
            format!("{} 的登录凭据已经失效了", account.username),
        )
        .with_hint("在启动页点账号卡片重新登录一次；勾上「记住密码」以后就能自动续期"))
    }

    /// 把一次会话的新 token 写回账号文件。
    fn store_session(&self, id: &str, session: AuthlibSession) -> Result<(), AppError> {
        let mut store = self.lock_accounts();
        let Some(mut account) = store.find(id).cloned() else {
            return Ok(());
        };
        account.access_token = Some(session.access_token);
        account.client_token = Some(session.client_token);
        store.upsert(account);
        save(&self.layout, &store)
    }

    /// `version_id` 用来决定离线皮肤的 UUID 规则：1.19.3 起游戏换了默认
    /// 皮肤的选择算法，必须按版本分别调整 `--uuid`。
    ///
    /// 两种情况直接报错，不带病启动：
    /// - 第三方账号缺 token —— 带着空 token 启动，游戏里只会弹一句
    ///   「无法登录」，不知道去哪修；
    /// - 一个账号都没有 —— 约定：没有账号就不许启动
    ///   （启动按钮也会禁用），这里是后端的最后一道门。
    pub(crate) fn player_profile(
        &self,
        version_id: &str,
    ) -> Result<xcl_core::launch::PlayerProfile, AppError> {
        use xcl_core::launch::PlayerProfile;
        let store = self.lock_accounts();
        match store.active() {
            Some(account) if account.is_authlib() => {
                let token = account.access_token.clone().ok_or_else(|| {
                    AppError::validation(
                        "这个账号还没有登录凭据",
                        format!("{} 的登录状态已失效", account.username),
                    )
                    .with_hint("在启动页点账号卡片，对这个账号点「刷新登录」；不行就删掉重新登录")
                })?;
                Ok(PlayerProfile {
                    name: account.username.clone(),
                    uuid: account.uuid.clone(),
                    access_token: token,
                    // authlib 兼容 Mojang 协议，userType 用 mojang，
                    // 第三方服务器统计上按 mojang 归类更老实
                    user_type: "mojang".to_string(),
                })
            }
            Some(account) if account.is_microsoft() => {
                let creds = account.msa.as_ref().ok_or_else(|| {
                    AppError::validation(
                        "这个账号还没有登录凭据",
                        format!("{} 的登录状态已失效", account.username),
                    )
                    .with_hint("在启动页点账号卡片，对这个微软账号重新登录一次")
                })?;
                Ok(PlayerProfile {
                    name: account.username.clone(),
                    uuid: account.uuid.clone(),
                    access_token: creds.mc_access_token.clone(),
                    // 微软正版走官方服务，userType 用 msa（uuid 也是官方档案的，
                    // 不能做离线皮肤那套末 5 位微调）
                    user_type: "msa".to_string(),
                })
            }
            Some(account) => {
                // 选了 Steve / Alex 就按版本规则调整末 5 位，再作为 --uuid 传给游戏。
                // 游戏没有单独的 skinModel 参数，离线默认皮肤只认 UUID。
                let uuid = crate::skin::launch_uuid(&account.uuid, account.skin_model, version_id);
                Ok(PlayerProfile::offline_with_uuid(
                    account.username.clone(),
                    uuid,
                ))
            }
            None => Err(AppError::validation(
                "还没有添加任何账号",
                "启动游戏前需要先添加一个账号",
            )
            .with_hint("在启动页点「管理账号」，添加离线账号或用第三方登录")),
        }
    }

    /// 当前账号需要的额外 JVM 参数（authlib-injector）。
    ///
    /// 离线账号返回空。第三方账号按主流做法：
    /// `-javaagent` 挂上 injector + 服务器地址，`prefetched` 带上首页内容
    /// 省一次 JVM 内请求，再信任系统根证书（部分第三方站点证书链不全）。
    pub(crate) async fn authlib_jvm_args(&self) -> Result<Vec<String>, AppError> {
        let account = {
            let store = self.lock_accounts();
            store.active().cloned()
        };
        let Some(account) = account else {
            return Ok(Vec::new());
        };
        if !account.is_authlib() {
            return Ok(Vec::new());
        }
        let Some(server_url) = account.server_url.clone() else {
            return Ok(Vec::new());
        };

        let jar = self.ensure_authlib_jar().await?;
        // authlib-injector 是 AGPL-3.0，但其例外条款明确允许「以未经修改的
        // 二进制形式打包、并作为 javaagent 加载」—— 我们正是这么用的。
        // 参数格式照协议文档：
        // javaagent 后面跟 `=<服务器 URL>`，prefetched 是省一次 JVM 内请求的
        // 可选优化（内容为 GET 服务器首页的原始响应）。
        let mut args = vec![
            format!("-javaagent:{}={}", jar.display(), server_url),
            "-Dauthlibinjector.side=client".to_string(),
        ];
        // 信任 Windows 系统根证书：部分第三方站点的证书链不完整。
        // 只在 Windows 上加 —— 这个 trustStore 类型是 Windows 特有的。
        if cfg!(windows) {
            args.push("-Djavax.net.ssl.trustStoreType=WINDOWS-ROOT".to_string());
        }

        // 预取首页内容。失败不拦着启动 —— injector 自己会再拉一次
        if let Ok(client) = YggdrasilClient::new(&server_url) {
            if let Some(body) = client.prefetch().await {
                args.push(format!(
                    "-Dauthlibinjector.yggdrasil.prefetched={}",
                    base64_encode(&body)
                ));
            }
        }
        Ok(args)
    }

    /// 数据根下有没有可用的 authlib-injector.jar。
    ///
    /// 只看文件存在且不是 0 字节；不联网、不校验版本。
    pub fn authlib_jar_present(&self) -> bool {
        authlib_jar_usable(&self.layout.authlib_jar())
    }

    /// 后台预取：启动时和登录成功后调用。
    ///
    /// 有 jar 就立即返回，没有才下载；失败不影响账号，真正启动第三方账号前
    /// `authlib_jvm_args` 还会再保证一次。
    pub async fn prefetch_authlib_jar(&self) -> Result<PathBuf, AppError> {
        self.ensure_authlib_jar().await
    }

    /// 保证数据根下有可用的 authlib-injector.jar。
    ///
    /// 有就不管：只要文件存在且不是 0 字节，就直接用，不联网、不校验版本。
    /// 没有才从官方 artifact 清单取下载地址（官方优先、BMCLAPI 兜底），
    /// 下载后做 SHA-256 校验。这样正常启动完全不碰网络，只有缺文件时才下。
    async fn ensure_authlib_jar(&self) -> Result<PathBuf, AppError> {
        // 启动预取、登录预取和启动前保证可能并发；串行化，后到的那个
        // 拿到锁时文件已经就位，会直接返回。
        let _guard = self.authlib_jar_lock.lock().await;
        let target = self.layout.authlib_jar();
        if authlib_jar_usable(&target) {
            return Ok(target);
        }

        let (artifact, from_mirror) = self
            .fetch_authlib_artifact(AUTHLIB_META_TIMEOUT)
            .await
            .map_err(|err| {
                AppError::network("获取第三方登录组件失败", err.to_string())
                    .with_hint("检查网络后重试；离线账号不受影响")
            })?;

        let mut urls = authlib_download_urls(&artifact.download_url);
        if urls.is_empty() {
            return Err(AppError::network(
                "第三方登录组件地址无效",
                "服务器没有返回下载地址",
            ));
        }
        // 清单是从镜像拿到的，下载也先走镜像，避免官方地址再挂 8 秒。
        if from_mirror {
            urls.reverse();
        }

        // 单独建一个短超时客户端：默认 60s × 3 次对几百 KB 的小文件太久了。
        let client = xcl_net::HttpClient::new(self.http().policy())?
            .with_retry_policy(xcl_net::RetryPolicy {
                max_retries: 0,
                base_delay: Duration::from_millis(300),
            })
            .with_attempt_timeout(AUTHLIB_DOWNLOAD_TIMEOUT);
        let bytes = client.get_from_candidates(&urls).await.map_err(|err| {
            AppError::network("下载第三方登录组件失败", err.to_string())
                .with_hint("检查网络后重试；离线账号不受影响")
        })?;

        let actual = sha256_hex(&bytes);
        if !actual.eq_ignore_ascii_case(&artifact.checksums.sha256) {
            return Err(AppError::validation(
                "第三方登录组件校验失败",
                "下载的文件和服务器给出的 SHA-256 不一致",
            )
            .with_hint("请重试；如果反复失败，检查网络是否被劫持"));
        }

        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| AppError::io(&e, "创建数据目录"))?;
        }
        let tmp = target.with_extension("jar.tmp");
        fs::write(&tmp, &bytes).map_err(|e| AppError::io(&e, "写入 authlib-injector.jar"))?;
        if let Err(err) = fs::rename(&tmp, &target) {
            let _ = fs::remove_file(&tmp);
            return Err(AppError::io(&err, "保存 authlib-injector.jar"));
        }
        info!(version = %artifact.version, "已下载 authlib-injector");
        Ok(target)
    }

    /// 拉 artifact 清单，返回 `(清单, 是否来自 BMCLAPI)`。
    async fn fetch_authlib_artifact(
        &self,
        overall: Duration,
    ) -> Result<(AuthlibArtifact, bool), AppError> {
        let outcome = self
            .http()
            .race_text(
                AUTHLIB_META_OFFICIAL,
                AUTHLIB_META_MIRROR,
                AUTHLIB_META_HEDGE,
                overall,
            )
            .await?;
        let artifact = serde_json::from_slice(&outcome.body).map_err(|e| {
            AppError::parse("第三方登录组件信息格式错误", e.to_string())
                .with_hint("稍后重试；已安装的旧组件仍会使用")
        })?;
        Ok((artifact, outcome.winner == RaceWinner::Secondary))
    }

    // ---- 内部 ----

    fn lock_accounts(&self) -> std::sync::RwLockWriteGuard<'_, AccountStore> {
        self.accounts
            .write()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn lock_msa_login(&self) -> std::sync::MutexGuard<'_, Option<MsaPendingLogin>> {
        self.msa_login.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn store_authlib_account(
        &self,
        account: Account,
    ) -> Result<AuthlibLoginOutcome, AppError> {
        let mut store = self.lock_accounts();
        store.upsert(account.clone());
        store.set_active(&account.id);
        save(&self.layout, &store)?;
        Ok(AuthlibLoginOutcome::LoggedIn(view(&account, Some(&account.id))))
    }
}

/// artifact 清单。字段名照官方 API 的用法。
#[derive(Debug, Deserialize)]
struct AuthlibArtifact {
    #[serde(default)]
    version: String,
    download_url: String,
    checksums: AuthlibChecksums,
}

#[derive(Debug, Deserialize)]
struct AuthlibChecksums {
    sha256: String,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

/// 文件存在且不是 0 字节。0 字节通常是上次写入失败留下的，按缺失处理。
fn authlib_jar_usable(path: &std::path::Path) -> bool {
    path.is_file() && fs::metadata(path).map(|m| m.len() > 0).unwrap_or(false)
}

/// 官方优先、BMCLAPI 兜底。BMCLAPI 镜像的路径前缀与官方域名一一对应，
/// 所以同一个 artifact 地址可以互相改写。
fn authlib_download_urls(download_url: &str) -> Vec<String> {
    let official = download_url.replace(AUTHLIB_MIRROR_HOST, AUTHLIB_OFFICIAL_HOST);
    let mirror = official.replace(AUTHLIB_OFFICIAL_HOST, AUTHLIB_MIRROR_HOST);
    let mut urls = Vec::new();
    for url in [official, mirror] {
        if !urls.contains(&url) {
            urls.push(url);
        }
    }
    urls
}

/// 从登录结果里定下用哪个角色。
fn pick_profile(
    session: &AuthlibSession,
    profile_id: Option<&str>,
) -> Result<AuthlibProfile, AppError> {
    if let Some(id) = profile_id {
        return session
            .available_profiles
            .iter()
            .find(|p| p.id == id)
            .cloned()
            .ok_or_else(|| {
                AppError::validation("没有这个角色", format!("账号下找不到 id 为 {id} 的角色"))
            });
    }
    session
        .selected_profile
        .clone()
        .or_else(|| session.available_profiles.first().cloned())
        .ok_or_else(|| {
            AppError::validation(
                "这个账号下没有角色",
                "先去服务器网站创建一个角色再登录",
            )
            .with_hint("例如 LittleSkin 需要在用户中心新建角色")
        })
}

fn build_account(
    server_url: &str,
    email: &str,
    password: &str,
    remember_password: bool,
    session: &AuthlibSession,
    profile: AuthlibProfile,
    existing_token: Option<String>,
) -> Account {
    Account {
        id: xcl_auth::new_id(),
        kind: AccountKind::Authlib,
        username: profile.name,
        uuid: profile.id,
        created_at_ms: xcl_auth::now_ms(),
        skin_model: None,
        server_url: Some(server_url.to_string()),
        email: Some(email.to_string()),
        // 记住密码才落盘；否则刷新 token 时会要求重新登录
        password: remember_password.then(|| password.to_string()),
        access_token: Some(session.access_token.clone()),
        client_token: Some(
            existing_token.unwrap_or_else(|| session.client_token.clone()),
        ),
        msa: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use xcl_core::path::PathLayout;

    fn temp_layout(tag: &str) -> PathLayout {
        let dir = std::env::temp_dir().join(format!("xcl-auth-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        PathLayout::new(dir.clone(), dir.join("cache"))
    }

    #[test]
    fn save_and_load_roundtrip() {
        let layout = temp_layout("roundtrip");
        let mut store = AccountStore::default();
        let mut notch = Account::offline("Notch").unwrap();
        // 固定创建时间，断言排序时可复现
        notch.created_at_ms = 100;
        let notch_id = notch.id.clone();
        store.upsert(notch);
        store.set_active(&notch_id);
        let authlib = Account {
            id: "a1".into(),
            kind: AccountKind::Authlib,
            username: "Hero".into(),
            uuid: "b".repeat(32),
            created_at_ms: 500,
            skin_model: None,
            server_url: Some("https://example.com/api/yggdrasil".into()),
            email: Some("a@b.c".into()),
            password: Some("secret".into()),
            access_token: Some("tok".into()),
            client_token: Some("ct".into()),
            msa: None,
        };
        store.upsert(authlib);
        save(&layout, &store).unwrap();

        let loaded = load(&layout).unwrap();
        assert_eq!(loaded.accounts.len(), 2);
        // 读进来按创建时间排：先 Notch 后 Hero，不因为谁是当前账号而变
        assert_eq!(loaded.accounts[0].username, "Notch");
        assert_eq!(loaded.accounts[1].username, "Hero");
        let found = loaded.find("a1").unwrap();
        assert_eq!(found.username, "Hero");
        assert_eq!(found.access_token.as_deref(), Some("tok"));
        assert_eq!(loaded.active().unwrap().username, "Notch");
    }

    #[test]
    fn missing_file_is_empty_not_error() {
        let layout = temp_layout("missing");
        let store = load(&layout).unwrap();
        assert!(store.accounts.is_empty());
        assert!(store.active().is_none());
    }

    #[test]
    fn view_masks_secrets() {
        let account = Account {
            id: "a1".into(),
            kind: AccountKind::Authlib,
            username: "Hero".into(),
            uuid: "b".repeat(32),
            created_at_ms: 1,
            skin_model: None,
            server_url: Some("https://example.com".into()),
            email: Some("a@b.c".into()),
            password: Some("secret".into()),
            access_token: Some("tok".into()),
            client_token: Some("ct".into()),
            msa: None,
        };
        let v = view(&account, Some("a1"));
        assert!(v.active);
        assert!(v.has_password);
        assert_eq!(v.kind, AccountKind::Authlib);
        // 序列化结果里不能出现密码与 token
        let json = serde_json::to_string(&v).unwrap();
        assert!(!json.contains("secret"));
        assert!(!json.contains("tok"));
    }

    #[test]
    fn pick_profile_prefers_explicit_then_selected_then_first() {
        let session = AuthlibSession {
            access_token: "t".into(),
            client_token: "c".into(),
            available_profiles: vec![
                AuthlibProfile {
                    id: "id1".into(),
                    name: "A".into(),
                },
                AuthlibProfile {
                    id: "id2".into(),
                    name: "B".into(),
                },
            ],
            selected_profile: Some(AuthlibProfile {
                id: "id2".into(),
                name: "B".into(),
            }),
        };
        assert_eq!(pick_profile(&session, Some("id1")).unwrap().name, "A");
        assert_eq!(pick_profile(&session, None).unwrap().name, "B");

        let empty = AuthlibSession {
            access_token: "t".into(),
            client_token: "c".into(),
            available_profiles: Vec::new(),
            selected_profile: None,
        };
        assert!(pick_profile(&empty, None).is_err(), "没有角色要报错");
    }

    #[test]
    fn sha256_hex_matches_known_value() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn zero_byte_jar_is_treated_as_missing() {
        let layout = temp_layout("jar-usable");
        fs::create_dir_all(layout.root()).unwrap();
        let path = layout.authlib_jar();
        fs::write(&path, b"").unwrap();
        assert!(!authlib_jar_usable(&path));
        fs::write(&path, b"x").unwrap();
        assert!(authlib_jar_usable(&path));
    }

    #[test]
    fn authlib_download_urls_prefers_official_then_mirror() {
        let urls = authlib_download_urls(
            "https://bmclapi2.bangbang93.com/mirrors/authlib-injector/artifact/1.2.8/authlib-injector-1.2.8.jar",
        );
        assert_eq!(urls.len(), 2);
        assert_eq!(
            urls[0],
            "https://authlib-injector.yushi.moe/artifact/1.2.8/authlib-injector-1.2.8.jar"
        );
        assert_eq!(
            urls[1],
            "https://bmclapi2.bangbang93.com/mirrors/authlib-injector/artifact/1.2.8/authlib-injector-1.2.8.jar"
        );
    }

    #[test]
    fn authlib_download_urls_keeps_official_first() {
        let urls = authlib_download_urls(
            "https://authlib-injector.yushi.moe/artifact/1.2.8/authlib-injector-1.2.8.jar",
        );
        assert_eq!(urls.len(), 2);
        assert!(urls[0].starts_with("https://authlib-injector.yushi.moe/"));
        assert!(urls[1].starts_with("https://bmclapi2.bangbang93.com/mirrors/authlib-injector/"));
    }

    #[test]
    fn msa_pending_login_paces_polls() {
        // interval=5s：到点前不查、到点才查
        let mut pending = MsaPendingLogin::new("dev".into(), "cid".into(), 900, 5, 1_000);
        assert!(!pending.poll_due(1_000), "刚建好还没到首个间隔");
        assert!(pending.poll_due(6_000));
        pending.note_pending(6_000);
        assert!(!pending.poll_due(6_001));
        assert!(pending.poll_due(11_000));
    }

    #[test]
    fn msa_slow_down_increments_interval_permanently() {
        // RFC 8628：slow_down 后间隔永久 +5 秒，不是只加一次
        let mut pending = MsaPendingLogin::new("dev".into(), "cid".into(), 900, 5, 0);
        pending.note_slow_down(0);
        assert_eq!(pending.interval_ms, 10_000);
        assert!(pending.poll_due(10_000));
        pending.note_slow_down(10_000);
        assert_eq!(pending.interval_ms, 15_000);
    }

    #[test]
    fn msa_poll_tolerates_three_network_failures() {
        // 玩家正在输码：连续 3 次传输失败继续等，第 4 次才终止
        let mut pending = MsaPendingLogin::new("dev".into(), "cid".into(), 900, 5, 0);
        assert!(pending.note_failure(0));
        assert!(pending.note_failure(0));
        assert!(pending.note_failure(0));
        assert!(!pending.note_failure(0), "第 4 次失败该终止");
    }

    #[test]
    fn msa_pending_expiry_only_governs_waiting_phase() {
        let pending = MsaPendingLogin::new("dev".into(), "cid".into(), 900, 5, 0);
        assert!(!pending.is_expired(899_000));
        assert!(pending.is_expired(900_000));
    }

    #[test]
    fn msa_expiry_margin_matches_pcl() {
        // expires_in + now − 3600（提前 1 小时视作过期）
        let before = xcl_auth::now_ms();
        let at = mc_expires_at(86_400);
        let after = xcl_auth::now_ms();
        let expected_low = before + (86_400 - MSA_EXPIRY_MARGIN_SECS) * 1000;
        let expected_high = after + (86_400 - MSA_EXPIRY_MARGIN_SECS) * 1000;
        assert!((expected_low..=expected_high).contains(&at), "提前量算错：{at}");
        // 硬过期 = 记账 + 提前量 = 真实 expires_in
        let creds = MsaCredentials {
            refresh_token: "r".into(),
            mc_access_token: "m".into(),
            mc_expires_ms: at,
        };
        assert_eq!(mc_hard_expires_at(&creds) - at, MSA_EXPIRY_MARGIN_SECS * 1000);
    }

    #[test]
    fn msa_account_save_load_roundtrip() {
        let layout = temp_layout("msa-roundtrip");
        let mut store = AccountStore::default();
        let account = build_msa_account(
            &xcl_auth::msa::McSession {
                mc_access_token: "mc-tok".into(),
                expires_in: 86_400,
                uuid: "a".repeat(32),
                name: "Steve".into(),
            },
            &MsaTokens {
                access_token: "ms-tok".into(),
                refresh_token: "rt-1".into(),
                expires_in: 3_600,
            },
        );
        let id = account.id.clone();
        store.upsert(account);
        store.set_active(&id);
        save(&layout, &store).unwrap();

        let loaded = load(&layout).unwrap();
        let found = loaded.find(&id).unwrap();
        assert!(found.is_microsoft());
        let creds = found.msa.as_ref().unwrap();
        assert_eq!(creds.refresh_token, "rt-1");
        assert_eq!(creds.mc_access_token, "mc-tok");
        assert!(creds.mc_expires_ms > 0);
    }
}
