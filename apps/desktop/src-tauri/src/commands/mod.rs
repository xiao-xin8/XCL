//! Tauri 命令。
//!
//! 约定：
//! - 命令一律是一层转发，不含业务逻辑。
//! - 命名 `<域>_<动作>`，例如 `version_list`、`download_start`。
//! - 返回 `Result<T, AppError>`，`AppError` 是可直接展示的成品文案。

use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use xcl_core::AppError;
use xcl_service::backups::{
    BackupProgressCtx, BackupProgressSink, BackupResult, BackupScope, BackupSettings, BackupView,
    RestoreResult,
};
use xcl_service::connect::ConnectModuleStatus;
use xcl_service::connect_account::AccountView;
use xcl_service::connect_session::{ConnectStateView, StateSink as ConnectStateSink};
use xcl_service::download::{ProgressSink, TaskView};
use xcl_service::favorites::FavoriteEntry;
use xcl_service::install::InstallPreview;
use xcl_service::java_runtime::JavaComponent as JavaRuntimeComponent;
use xcl_service::launch::{LaunchEvent, LaunchStatus};
use xcl_service::loader::{LoaderListView, LoaderRef};
use xcl_service::memory::{MemoryStats, TrimReport};
use xcl_service::content::{ContentKind, ContentListView, ContentToggleView};
use xcl_service::saves::SaveListView;
use xcl_service::storage::UnusedReport;
use xcl_service::resources::{
    InstallTargetView, LocalTargetView, ModItemView, ModSearchView, ResourceDependencyView,
    ResourceFilesView, ResourceGroupsView, ResourceProjectView,
};
use xcl_service::local::LocalVersion;
use xcl_service::update::{UpdateSink, UpdateView};
use xcl_update::ChangelogRelease;
use xcl_service::versions::{SourceTestView, VersionListView};
use xcl_service::AppState;

/// 下载进度事件名。前端只监听这一个，不需要知道内部任务结构。
const DOWNLOAD_EVENT: &str = "download://progress";

/// 手动备份的进度（按输入字节）。只对界面里手动发起的备份发。
const BACKUP_EVENT: &str = "backup://progress";

/// 联机组件状态变化（装好了 / 装失败了）。前端据此切换「下载」与「创建房间」两种界面。
const CONNECT_MODULE_EVENT: &str = "connect://module";

/// 联机会话状态变化（连接中 / 已连接 / 失败）。
const CONNECT_STATE_EVENT: &str = "connect://state";

/// 游戏事件名（日志 + 状态混在一条流里，用 `kind` 区分）。
const LAUNCH_EVENT: &str = "launch://event";

/// 更新状态事件名。前端只监听这一条，整份视图一次推过去。
const UPDATE_EVENT: &str = "update://state";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub name: &'static str,
    pub version: &'static str,
    pub target_os: &'static str,
    pub target_arch: &'static str,
    pub debug: bool,
    /// 站点根（皮肤/披风商店的清单与图片）；没注入时为空串。
    pub site_game: &'static str,
    /// 启动器官网；没注入时为空串。
    pub site_home: &'static str,
}

/// 一条待写入的缩略图：`data` 是 `data:image/png;base64,...`。
#[derive(serde::Deserialize)]
pub struct ThumbEntry {
    pub url: String,
    pub data: String,
}

/// 应用基础信息。
#[tauri::command]
pub fn app_info() -> AppInfo {
    AppInfo {
        name: "Xin Craft Launcher",
        version: env!("CARGO_PKG_VERSION"),
        target_os: std::env::consts::OS,
        target_arch: std::env::consts::ARCH,
        debug: cfg!(debug_assertions),
        site_game: xcl_core::config::SITE_GAME_ENDPOINT,
        site_home: xcl_core::config::SITE_HOME_ENDPOINT,
    }
}

/// 回显，用于确认命令调用链路正常。
#[tauri::command]
pub fn ping(message: String) -> String {
    format!("pong: {message}")
}

/// 前端首帧画好了：这时才让主窗口露面。
///
/// 窗口在 conf 里是 `visible:false`，启动阶段一直藏着 —— WebView 还没画过一帧时
/// 就显示，会先露出一块纯色底（最大化启动时还要连带播一次动画），看起来就是
/// 「黑窗口弹一下再全屏」。所以显示这一步交给界面自己发起，超时兜底见
/// `window::arm_show`。
#[tauri::command]
pub fn app_ready(app: AppHandle) {
    crate::window::show_now(&app);
}

mod settings;
mod version;
mod resource;
mod save;
mod java;
mod account;
mod launch;
mod update;
mod connect;
mod connect_account;
mod rooms;
mod appearance;
mod texture;
mod home;

pub use settings::*;
pub use version::*;
pub use resource::*;
pub use save::*;
pub use java::*;
pub use account::*;
pub use launch::*;
pub use update::*;
pub use connect::*;
pub use connect_account::*;
pub use rooms::*;
pub use appearance::*;
pub use texture::*;
pub use home::*;
