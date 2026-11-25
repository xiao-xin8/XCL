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

/// 数据目录布局，供设置页展示与排错。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PathsInfo {
    pub root: String,
    pub versions: String,
    pub libraries: String,
    pub assets: String,
    pub config: String,
    /// 缓存根（`%LOCALAPPDATA%\XCL\cache`，不进便携包）
    pub cache: String,
}

#[tauri::command]
pub fn app_paths(state: State<'_, Arc<AppState>>) -> Result<PathsInfo, AppError> {
    let layout = &state.layout;
    Ok(PathsInfo {
        root: layout.root().display().to_string(),
        versions: layout.versions_dir().display().to_string(),
        libraries: layout.libraries_dir().display().to_string(),
        assets: layout.assets_dir().display().to_string(),
        config: layout.config_file().display().to_string(),
        cache: layout.cache_root().display().to_string(),
    })
}

// ---------- 设置 ----------

/// 读当前配置（含默认值补全后的完整结构）。
#[tauri::command]
pub fn config_get(state: State<'_, Arc<AppState>>) -> Result<xcl_core::Config, AppError> {
    Ok(state.config())
}

/// 局部改配置：只传改动过的字段，其余保持现状（后端递归合并 + 归一 + 落盘）。
///
/// 返回落盘后的完整配置，前端直接覆盖本地状态 —— 钳制后的值以后端为准。
#[tauri::command]
pub fn config_patch(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    patch: serde_json::Value,
) -> Result<xcl_core::Config, AppError> {
    let next = state.patch_config(patch)?;
    // 日志级别改完立刻生效，不用重启
    crate::logging::set_level(next.log.level);
    // 托盘同理：开关一拨，图标立刻出现/消失
    crate::tray::sync(&app);
    Ok(next)
}

/// 恢复默认配置。只动 `config.toml`，账号、实例、缓存都不碰。
#[tauri::command]
pub fn config_reset(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_core::Config, AppError> {
    let next = state.reset_config()?;
    crate::logging::set_level(next.log.level);
    crate::tray::sync(&app);
    Ok(next)
}

/// 把设置导出成 TOML 文件。返回保存到的路径；取消返回 `None`。
#[tauri::command]
pub async fn config_export(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<Option<String>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    // 先序列化再弹窗：序列化失败就别白选一次路径
    let text = xcl_service::config::to_toml(&state.config())?;

    let dialog = app
        .dialog()
        .file()
        .add_filter("XCL 设置", &["toml"])
        .set_file_name("xcl-config.toml");
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|e| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开保存对话框失败",
                e.to_string(),
            )
        })?;

    let Some(path) = picked else {
        return Ok(None);
    };
    let path = path.to_string();
    std::fs::write(&path, text).map_err(|e| AppError::io(&e, "写入设置文件"))?;
    Ok(Some(path))
}

/// 从 TOML 文件导入设置，整份覆盖当前配置。返回导入后的配置；取消返回 `None`。
#[tauri::command]
pub async fn config_import(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<Option<xcl_core::Config>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let dialog = app.dialog().file().add_filter("XCL 设置", &["toml"]);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|e| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开文件选择器失败",
                e.to_string(),
            )
        })?;

    let Some(path) = picked else {
        return Ok(None);
    };
    let text = std::fs::read_to_string(path.to_string())
        .map_err(|e| AppError::io(&e, "读取设置文件"))?;
    let next = state.update_config(xcl_service::config::from_toml(&text)?)?;
    crate::logging::set_level(next.log.level);
    Ok(Some(next))
}

/// 下载源连通性测试：真拉一次版本清单并解析，返回耗时与命中的源。
#[tauri::command]
pub async fn download_source_test(
    state: State<'_, Arc<AppState>>,
) -> Result<SourceTestView, AppError> {
    state.test_source().await
}

/// 选一张图片当背景：复制进 `data/background/`（只留一张），返回 data URL。
#[tauri::command]
pub async fn background_pick(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<Option<String>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let dialog = app
        .dialog()
        .file()
        .add_filter("图片", &["png", "jpg", "jpeg", "webp", "bmp", "gif"]);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|e| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开图片选择器失败",
                e.to_string(),
            )
        })?;

    let Some(path) = picked else {
        return Ok(None);
    };
    // 复制 + 清目录是同步 IO，放到阻塞线程里做
    let state = Arc::clone(state.inner());
    let source = std::path::PathBuf::from(path.to_string());
    let url = tauri::async_runtime::spawn_blocking(move || state.set_background(&source))
        .await
        .map_err(|e| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "保存背景图失败",
                e.to_string(),
            )
        })??;
    Ok(Some(url))
}

/// 当前背景图的 data URL（没设置 / 文件丢了都返回 null）。
#[tauri::command]
pub fn background_image(state: State<'_, Arc<AppState>>) -> Result<Option<String>, AppError> {
    state.background_data_url()
}

/// 移除背景图：清空目录并清掉配置。
#[tauri::command]
pub fn background_clear(state: State<'_, Arc<AppState>>) -> Result<(), AppError> {
    state.clear_background()
}

/// 用系统文件管理器打开启动器自己的目录（数据根 / 缓存根）。
#[tauri::command]
pub fn app_open_dir(
    state: State<'_, Arc<AppState>>,
    dir: xcl_service::folders::AppDir,
) -> Result<(), AppError> {
    state.open_app_dir(dir)
}

// ---------- 缓存 ----------

/// 各类缓存的体积。前端只负责格式化。
#[tauri::command]
pub fn storage_info(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<xcl_service::storage::CacheEntry>, AppError> {
    Ok(state.cache_entries())
}

/// 清理指定缓存。缓存不属于数据，删了只会让下次重新下载。
///
/// 返回清理结果：`pending` 表示界面内核的缓存只登记了请求，需要重启才真正删掉。
#[tauri::command]
pub fn storage_clear(
    state: State<'_, Arc<AppState>>,
    kind: xcl_service::storage::CacheKind,
) -> Result<xcl_service::storage::ClearResult, AppError> {
    state.cache_clear(kind)
}

/// 重启应用。
///
/// 只给「清理浏览器内核缓存」用：那部分文件运行时删会把界面搞崩，
/// 必须让新进程在 WebView2 创建之前完成清理。命令不会返回 —— `restart()` 直接换进程。
///
/// 正在下载时拦一道：重启会直接掐掉传输，虽然有断点续传，也不能招呼都不打。
#[tauri::command]
pub fn restart_app(
    app: tauri::AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<(), AppError> {
    use xcl_service::download::TaskPhase;

    let busy = state
        .tasks()
        .list()
        .iter()
        .any(|task| task.phase == TaskPhase::Running);
    if busy {
        return Err(AppError::validation("还有下载没完成", "等任务结束再清理浏览器缓存")
            .with_hint("缓存清理已经登记，下次启动会自动完成"));
    }

    // ⚠️ 不能省。AppHandle::restart() 是 spawn + std::process::exit(0)，
    // 跳过了 RunEvent::Exit；单实例插件的 named mutex 平时就靠那个事件释放。
    // 不手动 destroy，新进程会被当成「已经有一个在跑」而直接退出 ——
    // 表现就是「点完清理，软件关了，再也没起来」。
    tauri_plugin_single_instance::destroy(&app);
    app.restart();
}

/// 版本清单：Rust 侧已完成拉取、解析、分组与排序，并带 TTL 缓存。
/// `force = true` 时绕过缓存（对应界面上的"刷新"）。
#[tauri::command]
pub async fn version_list(
    state: State<'_, Arc<AppState>>,
    force: Option<bool>,
) -> Result<VersionListView, AppError> {
    state.version_list(force.unwrap_or(false)).await
}

/// 安装清单摘要：文件数量与体积，供详情面板展示。
///
/// `loader` 有值时算的是「这个原版 + 这个加载器」的清单（只有加载器自己的库）。
#[tauri::command]
pub async fn install_preview(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    loader: Option<LoaderRef>,
) -> Result<InstallPreview, AppError> {
    state.install_preview(&version_id, loader.as_ref()).await
}

/// 搜索社区资源（Modrinth / CurseForge 互斥，一次只查一个源）。
///
/// `kind` 是资源类型（`mod` / `resourcepack`），只影响平台侧的枚举值；
/// 不传按 Mod 处理。
#[tauri::command]
pub async fn mod_search(
    state: State<'_, Arc<AppState>>,
    source: String,
    query: String,
    offset: usize,
    sort: String,
    game_version: Option<String>,
    loader: Option<String>,
    kind: Option<String>,
) -> Result<ModSearchView, AppError> {
    state
        .mod_search(
            &source,
            &query,
            offset,
            &sort,
            game_version.as_deref(),
            loader.as_deref(),
            kind.as_deref(),
        )
        .await
}

/// 下载页 Mod 的「版本筛选」选项：大版本线，新的在前。
#[tauri::command]
pub async fn mod_version_lines(state: State<'_, Arc<AppState>>) -> Result<Vec<String>, AppError> {
    state.mod_version_lines().await
}

/// 设置页「内存分配」的实时数据：系统已用 / 总量 + 游戏将分配多少。
///
/// 自动模式按「这个版本的 mod 数」算：
/// - 全局设置页不传 `versionId`，用上次选中的版本；
/// - 版本设置页传自己那个版本。
#[tauri::command]
pub async fn memory_stats(
    state: State<'_, Arc<AppState>>,
    version_id: Option<String>,
) -> Result<MemoryStats, AppError> {
    Ok(state.memory_stats(version_id.as_deref()))
}

/// 扫描「没有任何版本引用」的库与资源。只统计，不动文件。
#[tauri::command]
pub async fn storage_unused_scan(
    state: State<'_, Arc<AppState>>,
) -> Result<UnusedReport, AppError> {
    Ok(state.storage_unused_scan_async().await)
}

/// 删掉未被引用的库与资源，返回实际删掉的量。
#[tauri::command]
pub async fn storage_unused_clean(
    state: State<'_, Arc<AppState>>,
) -> Result<UnusedReport, AppError> {
    state.storage_unused_clean_async().await
}

/// 设置 → 高级：手动清一次内存。
///
/// 只清不需要管理员的那一层（各进程不活跃的工作集换进备用列表）。
/// 返回清到了多少个进程、可用内存前后差了多少。
#[tauri::command]
pub async fn memory_trim(state: State<'_, Arc<AppState>>) -> Result<TrimReport, AppError> {
    state.trim_memory().await
}

/// 收藏页的数据：纯本地过滤，不发任何网络请求。
///
/// `kind` 为空表示不筛类型；`query` 同时匹配标题和作者。
#[tauri::command]
pub async fn favorites_list(
    state: State<'_, Arc<AppState>>,
    kind: Option<String>,
    query: Option<String>,
) -> Result<Vec<FavoriteEntry>, AppError> {
    Ok(state.favorites_list(kind.as_deref(), query.as_deref()))
}

/// 收藏 / 取消收藏。返回操作后「是否已收藏」。
///
/// `info` 是卡片快照：收藏时必须带（没有它收藏页画不出东西），
/// 取消时可以不传。
#[tauri::command]
pub async fn favorite_set(
    state: State<'_, Arc<AppState>>,
    source: String,
    kind: String,
    id: String,
    info: Option<ModItemView>,
    on: bool,
) -> Result<bool, AppError> {
    state.favorite_set(&source, &kind, &id, info, on)
}

/// 资源详情页左侧的「项目详情」卡。
#[tauri::command]
pub async fn resource_project(
    state: State<'_, Arc<AppState>>,
    source: String,
    id: String,
    kind: Option<String>,
) -> Result<ResourceProjectView, AppError> {
    state.resource_project(&source, &id, kind.as_deref()).await
}

/// 资源详情页的左侧列表：哪些本地版本能装这个资源。
///
/// 一行 = 一个本地版本（不是远程文件）。空数组表示一个都装不上。
#[tauri::command]
pub async fn resource_targets(
    state: State<'_, Arc<AppState>>,
    source: String,
    id: String,
    kind: Option<String>,
) -> Result<Vec<LocalTargetView>, AppError> {
    state.resource_targets(&source, &id, kind.as_deref()).await
}

/// 侧栏的文件列表。
///
/// - `manual = false`：给 `versionId`，返回那个本地版本能用的文件（新到旧，带默认项）；
/// - `manual = true`：忽略 `versionId`，返回全量（截断到 50 条，`truncated` 会说明）。
#[tauri::command]
pub async fn resource_files(
    state: State<'_, Arc<AppState>>,
    source: String,
    id: String,
    version_id: Option<String>,
    manual: Option<bool>,
    kind: Option<String>,
) -> Result<ResourceFilesView, AppError> {
    state
        .resource_files(
            &source,
            &id,
            version_id.as_deref(),
            manual.unwrap_or(false),
            kind.as_deref(),
        )
        .await
}

/// 手动模式左侧：全量文件，按 MC 版本分组（新的在前）。
#[tauri::command]
pub async fn resource_file_groups(
    state: State<'_, Arc<AppState>>,
    source: String,
    id: String,
) -> Result<ResourceGroupsView, AppError> {
    state.resource_file_groups(&source, &id).await
}

/// 手动模式右栏：本地所有能装的版本（口径跟着 `kind` 走）。
#[tauri::command]
pub async fn resource_install_targets(
    state: State<'_, Arc<AppState>>,
    kind: Option<String>,
) -> Result<Vec<InstallTargetView>, AppError> {
    state.resource_install_targets(kind.as_deref())
}

/// 右栏依赖区块：选中的文件声明了哪些依赖。
///
/// `targetVersionId` 可空：手动模式还没选安装位置时只返回依赖项目/关系，
/// 选了本地版本后再传，才会补具体文件与已安装状态。资源包恒为空。
#[tauri::command]
pub async fn resource_dependencies(
    state: State<'_, Arc<AppState>>,
    source: String,
    id: String,
    file_id: String,
    target_version_id: Option<String>,
    kind: Option<String>,
) -> Result<Vec<ResourceDependencyView>, AppError> {
    state
        .resource_dependencies(
            &source,
            &id,
            &file_id,
            target_version_id.as_deref(),
            kind.as_deref(),
        )
        .await
}

/// 下载一个文件（Mod）。
///
/// `targetVersionId` 与 `targetDir` 二选一：前者落到该版本的游戏目录 `/mods/`，
/// 后者直接用（不再套子目录）。目标已有同名文件时直接报错，不重复下载。
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn resource_install(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    source: String,
    id: String,
    file_id: String,
    target_version_id: Option<String>,
    target_dir: Option<String>,
    kind: Option<String>,
) -> Result<TaskView, AppError> {
    let state = Arc::clone(state.inner());
    let sink: ProgressSink = Arc::new(move |view| {
        let _ = app.emit(DOWNLOAD_EVENT, &view);
    });
    state
        .resource_install(
            &source,
            &id,
            &file_id,
            target_version_id.as_deref(),
            target_dir.as_deref(),
            kind.as_deref(),
            sink,
        )
        .await
}

/// 装一个整合包。
///
/// 装出来的是一个新实例（`versions/<包名>/`），不需要选目标版本，
/// 所以入参只有「哪个源、哪个项目、哪个文件版本」三样。
#[tauri::command]
pub async fn modpack_install(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    source: String,
    id: String,
    version_id: String,
) -> Result<TaskView, AppError> {
    let state = Arc::clone(state.inner());
    let sink: ProgressSink = Arc::new(move |view| {
        let _ = app.emit(DOWNLOAD_EVENT, &view);
    });
    state.modpack_install(&source, &id, &version_id, sink).await
}

/// 可选的加载器类型（只返回后端真的能装的）。
#[tauri::command]
pub fn loader_kinds(state: State<'_, Arc<AppState>>) -> Vec<xcl_service::loader::LoaderKindView> {
    state.loader_kinds()
}

/// 加载器可选版本（已按 minor 分组，带「已安装」标记）。
///
/// `game` 传了就顺便算出「这个原版 + 这个加载器」的实例是否存在。
#[tauri::command]
pub async fn loader_versions(
    state: State<'_, Arc<AppState>>,
    kind: String,
    game: Option<String>,
) -> Result<LoaderListView, AppError> {
    state.loader_versions(&kind, game.as_deref()).await
}

/// 开始安装。立刻返回初始任务（总文件数/总体积），进度通过事件推送。
///
/// `loader` 有值时先写加载器 JSON 再走同一条下载链路，返回的任务和普通安装没有区别。
#[tauri::command]
pub async fn install_start(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version_id: String,
    loader: Option<LoaderRef>,
) -> Result<TaskView, AppError> {
    let state = Arc::clone(state.inner());
    let sink: ProgressSink = Arc::new(move |view| {
        // 前端可能已经关掉面板，事件发不出去也无所谓，不当作错误
        let _ = app.emit(DOWNLOAD_EVENT, &view);
    });
    match loader {
        Some(loader) => {
            state
                .install_loader(
                    xcl_service::loader::LoaderInstall {
                        game: version_id,
                        loader,
                        instance_id: None,
                        extra_files: Vec::new(),
                        task_id: None,
                    },
                    sink,
                )
                .await
        }
        None => state.start_install(&version_id, None, sink).await,
    }
}

/// 取消下载任务。
#[tauri::command]
pub fn install_cancel(state: State<'_, Arc<AppState>>, task_id: String) -> bool {
    state.cancel_install(&task_id)
}

/// 当前所有下载任务。界面重新挂载时用它恢复进度条。
#[tauri::command]
pub fn install_tasks(state: State<'_, Arc<AppState>>) -> Vec<TaskView> {
    state.install_tasks()
}

/// 忘掉一条已结束的任务（队列里的「删除」）。
#[tauri::command]
pub fn install_forget(state: State<'_, Arc<AppState>>, task_id: String) -> bool {
    state.forget_task(&task_id)
}

// ---------- 本地版本与启动 ----------

/// 本机已安装的版本（纯本地扫描，不联网）。
#[tauri::command]
pub fn installed_versions(state: State<'_, Arc<AppState>>) -> Vec<LocalVersion> {
    xcl_service::local::scan(&state.layout)
}

/// 删掉一个本机版本（只删 `versions/<id>`，共享库与资源不动）。
#[tauri::command]
pub fn version_delete(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<(), AppError> {
    state.delete_version(&version_id)
}

/// 改版本名（目录名 + JSON id + 子版本 inheritsFrom 一起改），返回新名字。
#[tauri::command]
pub fn version_rename(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    new_id: String,
) -> Result<String, AppError> {
    state.rename_version(&version_id, &new_id)
}

/// 写版本描述，空串等于清掉。
#[tauri::command]
pub fn version_set_description(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    description: String,
) -> Result<(), AppError> {
    state.set_version_description(&version_id, &description)
}

/// 收藏 / 取消收藏。
#[tauri::command]
pub fn version_set_favorite(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    favorite: bool,
) -> Result<(), AppError> {
    state.set_version_favorite(&version_id, favorite)
}

/// 单个版本的启动设置：覆盖项、最终生效值、全局值。
#[tauri::command]
pub fn version_settings_get(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<xcl_service::version_settings::VersionSettingsView, AppError> {
    state.version_settings(&version_id)
}

/// 改单个版本的设置：只传要改的字段，`null` = 恢复跟随全局。
#[tauri::command]
pub fn version_settings_patch(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    patch: serde_json::Value,
) -> Result<xcl_service::version_settings::VersionSettingsView, AppError> {
    state.patch_version_settings(&version_id, &patch)
}

/// 版本占用与内容统计（目录大小、Mod / 存档 / 截图数量、上次启动）。
#[tauri::command]
pub fn version_stats(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<xcl_service::version_settings::VersionStats, AppError> {
    state.version_stats(&version_id)
}

/// 存自定义图标（PNG data URL，前端已缩到 128×128）。
#[tauri::command]
pub fn version_set_icon(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    data_url: String,
) -> Result<(), AppError> {
    state.set_version_icon(&version_id, &data_url)
}

/// 恢复默认图标。
#[tauri::command]
pub fn version_clear_icon(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<(), AppError> {
    state.clear_version_icon(&version_id)
}

/// 某个版本的隔离状态、原因与游戏目录。
#[tauri::command]
pub fn version_isolation(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<xcl_service::isolation::IsolationView, AppError> {
    state.version_isolation(&version_id)
}

/// 手动设置隔离；`isolate = null` 表示恢复跟随全局策略。
#[tauri::command]
pub fn version_set_isolation(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    isolate: Option<bool>,
) -> Result<xcl_service::isolation::IsolationView, AppError> {
    state.set_version_isolation(&version_id, isolate)
}

/// 用系统文件管理器打开版本相关的文件夹。
#[tauri::command]
pub fn version_open_folder(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder: xcl_service::folders::VersionFolder,
) -> Result<(), AppError> {
    state.open_version_folder(&version_id, folder)
}

/// 当前版本的存档列表。只读扫描 `saves/`，并读每个世界的 `level.dat`。
#[tauri::command]
pub async fn save_list(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<SaveListView, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.list_saves(&version_id))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "扫描存档失败",
                err.to_string(),
            )
        })?
}

/// 列出这个版本的全部存档备份（所有世界）。
#[tauri::command]
pub async fn save_backup_list(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<Vec<BackupView>, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.list_save_backups(&version_id))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "读取备份列表失败",
                err.to_string(),
            )
        })?
}

/// 手动创建一份备份。
#[tauri::command]
pub async fn save_backup_create(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    scope: BackupScope,
    note: String,
    job_id: String,
) -> Result<BackupResult, AppError> {
    let state = Arc::clone(state.inner());
    let sink: BackupProgressSink = Arc::new(move |progress| {
        let _ = app.emit(BACKUP_EVENT, &progress);
    });
    let progress = BackupProgressCtx { job_id, sink };
    tauri::async_runtime::spawn_blocking(move || {
        state.create_save_backup(
            &version_id,
            &folder_name,
            scope,
            &note,
            Some(progress),
        )
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "创建备份失败",
            err.to_string(),
        )
    })?
}

/// 恢复一份备份。恢复前会按设置再备份当前状态。
#[tauri::command]
pub async fn save_backup_restore(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    backup_id: String,
) -> Result<RestoreResult, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.restore_save_backup(&version_id, &folder_name, &backup_id)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "恢复备份失败",
            err.to_string(),
        )
    })?
}

#[tauri::command]
pub async fn save_backup_delete(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    backup_id: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.delete_save_backup(&version_id, &folder_name, &backup_id)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "删除备份失败",
            err.to_string(),
        )
    })?
}

#[tauri::command]
pub async fn save_backup_settings_get(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<BackupSettings, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.backup_settings(&version_id))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "读取备份设置失败",
                err.to_string(),
            )
        })?
}

#[tauri::command]
pub async fn save_backup_settings_set(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    settings: BackupSettings,
) -> Result<BackupSettings, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.save_backup_settings(&version_id, settings)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "保存备份设置失败",
            err.to_string(),
        )
    })?
}

#[tauri::command]
pub async fn save_backup_clear(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.clear_save_backups(&version_id))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "清空备份失败",
                err.to_string(),
            )
        })?
}

#[tauri::command]
pub async fn save_backup_prune(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.prune_save_backups(&version_id))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "清理自动备份失败",
                err.to_string(),
            )
        })?
}

#[tauri::command]
pub fn save_backup_open_dir(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: Option<String>,
) -> Result<(), AppError> {
    state.open_save_backup_dir(&version_id, folder_name.as_deref())
}

/// 渲染存档地图的一张瓦片（128×128），返回 PNG 的 data URL。
/// 前端用 `L.TileLayer` 的子类逐张要，Leaflet 负责拼贴、淡入、缩放过渡。
#[tauri::command]
pub async fn save_map_tile(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    zoom: u32,
    tile_x: i32,
    tile_z: i32,
) -> Result<xcl_service::map::MapTile, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.render_save_tile(&version_id, &folder_name, &dimension, zoom, tile_x, tile_z)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "渲染地图失败",
            err.to_string(),
        )
    })?
}

/// 一个存档里有哪些维度可看（主世界 / 下界 / 末地）。
#[tauri::command]
pub fn save_map_dimensions(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
) -> Result<Vec<xcl_service::map::MapDimension>, AppError> {
    state.available_dimensions(&version_id, &folder_name)
}

/// 一个存档某个维度、指定方块范围内的实体（只生物 + 玩家）。
#[tauri::command]
pub async fn save_map_entities(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    min_x: f64,
    min_z: f64,
    max_x: f64,
    max_z: f64,
) -> Result<Vec<xcl_service::entities::MapEntity>, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.map_entities(&version_id, &folder_name, &dimension, min_x, min_z, max_x, max_z)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "读取实体失败",
            err.to_string(),
        )
    })?
}

/// 单人存档的玩家当前位置（打开地图时标「你在这」）。
#[tauri::command]
pub fn save_map_player_pos(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
) -> Result<Option<(f64, f64)>, AppError> {
    state.map_player_pos(&version_id, &folder_name)
}

/// 解析一个 `.litematic` 蓝图文件，返回方块列表供地图预览。
#[tauri::command]
pub async fn blueprint_load(
    state: State<'_, Arc<AppState>>,
    path: String,
) -> Result<xcl_service::blueprint::Blueprint, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.load_blueprint(&path))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "解析蓝图失败",
                err.to_string(),
            )
        })?
}

/// 弹系统文件选择器选 `.litematic` 蓝图，选完直接解析。取消返回 `None`。
#[tauri::command]
pub async fn blueprint_pick(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<Option<xcl_service::blueprint::Blueprint>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let dialog = app.dialog().file().add_filter("蓝图", &["litematic"]);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开文件选择器失败",
                err.to_string(),
            )
        })?;
    let Some(path) = picked else {
        return Ok(None);
    };

    let state = Arc::clone(state.inner());
    let source = path.to_string();
    tauri::async_runtime::spawn_blocking(move || state.load_blueprint(&source))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "解析蓝图失败",
                err.to_string(),
            )
        })?
        .map(Some)
}

/// 把蓝图方块写回存档（粘贴到指定锚点）。写前备份、游戏运行中拒绝、只写已有 chunk。
#[tauri::command]
pub async fn blueprint_paste(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    anchor_x: i32,
    anchor_y: Option<i32>,
    anchor_z: i32,
    blocks: Vec<xcl_service::blueprint::BlueprintBlock>,
) -> Result<xcl_service::paste::PasteStats, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.paste_blocks(
            &version_id,
            &folder_name,
            &dimension,
            anchor_x,
            anchor_y,
            anchor_z,
            &blocks,
        )
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            "写回存档失败",
            err.to_string(),
        )
    })?
}

/// 读某个 chunk 的 16×16 高度表（每列最高非空气方块 Y），供地图悬停显示。
#[tauri::command]
pub async fn save_map_heights(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    chunk_x: i32,
    chunk_z: i32,
) -> Result<Vec<Option<i32>>, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.map_heights(&version_id, &folder_name, &dimension, chunk_x, chunk_z)
    })
    .await
    .map_err(|err| {
        AppError::new(xcl_core::ErrorCode::Unknown, "读取高度失败", err.to_string())
    })?
}

/// 读若干个 chunk 的地表壳方块，供编辑地图右侧的 3D 预览。
#[tauri::command]
pub async fn save_map_terrain(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    chunks: Vec<(i32, i32)>,
    depth: u8,
) -> Result<Vec<xcl_service::terrain::TerrainChunk>, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.read_terrain(&version_id, &folder_name, &dimension, &chunks, depth)
    })
    .await
    .map_err(|err| {
        AppError::new(xcl_core::ErrorCode::Unknown, "读取地形失败", err.to_string())
    })?
}

/// 当前版本的全部方块清单（名字 + 中文名），给编辑面板的「添加方块」用。
///
/// 来源是本地中文本地化表，不扫存档（扫 region 会卡到没法用）。
#[tauri::command]
pub async fn save_block_catalog(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<xcl_service::block_textures::BlockEntry>, AppError> {
    let state = Arc::clone(state.inner());
    let list = tauri::async_runtime::spawn_blocking(move || state.block_catalog())
        .await
        .map_err(|err| {
            AppError::new(xcl_core::ErrorCode::Unknown, "读取方块清单失败", err.to_string())
        })?;
    Ok(list)
}

/// 按世界坐标矩形范围批量填充 / 铲除方块（`block` 传 `minecraft:air` 就是铲除）。
#[tauri::command]
pub async fn save_edit_fill(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
    dimension: String,
    min: [i32; 3],
    max: [i32; 3],
    block: String,
) -> Result<xcl_service::edit::FillStats, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.fill_region(&version_id, &folder_name, &dimension, min, max, &block)
    })
    .await
    .map_err(|err| {
        AppError::new(xcl_core::ErrorCode::Unknown, "批量编辑失败", err.to_string())
    })?
}

/// 批量取方块贴图 + 中文名（从本地客户端 jar 读，不联网）。
#[tauri::command]
pub async fn save_block_textures(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    names: Vec<String>,
) -> Result<Vec<xcl_service::block_textures::BlockTexture>, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.block_textures(&version_id, &names))
        .await
        .map_err(|err| {
            AppError::new(xcl_core::ErrorCode::Unknown, "读取方块贴图失败", err.to_string())
        })?
}

/// 用系统文件管理器打开某个存档目录。
#[tauri::command]
pub fn save_open_folder(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
) -> Result<(), AppError> {
    state.open_save_folder(&version_id, &folder_name)
}

/// 删除一个存档：移到版本目录的 `XCL/trash/saves/`，可恢复。
#[tauri::command]
pub async fn save_delete(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    folder_name: String,
) -> Result<SaveListView, AppError> {
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.delete_save(&version_id, &folder_name))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "删除存档失败",
                err.to_string(),
            )
        })?
}

/// 当前版本的本地内容列表（Mod / 资源包 / 光影 / 材质包）。只读扫描，不联网。
#[tauri::command]
pub async fn content_list(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    kind: ContentKind,
) -> Result<ContentListView, AppError> {
    let label = kind.label();
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || state.list_contents(&version_id, kind))
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                format!("扫描{label}失败"),
                err.to_string(),
            )
        })?
}

/// 启用 / 禁用：只改文件名后缀，不动内容。
#[tauri::command]
pub async fn content_toggle(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    kind: ContentKind,
    file_name: String,
) -> Result<ContentToggleView, AppError> {
    let label = kind.label();
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.toggle_content(&version_id, kind, &file_name)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            format!("切换{label}状态失败"),
            err.to_string(),
        )
    })?
}

/// 删除：移到版本目录的 `XCL/trash/<类型>/`，可恢复。
#[tauri::command]
pub async fn content_delete(
    state: State<'_, Arc<AppState>>,
    version_id: String,
    kind: ContentKind,
    file_name: String,
) -> Result<ContentListView, AppError> {
    let label = kind.label();
    let state = Arc::clone(state.inner());
    tauri::async_runtime::spawn_blocking(move || {
        state.delete_content(&version_id, kind, &file_name)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            format!("删除{label}失败"),
            err.to_string(),
        )
    })?
}

/// 从本地文件安装一条内容。取消返回 `None`。
#[tauri::command]
pub async fn content_install_local(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version_id: String,
    kind: ContentKind,
) -> Result<Option<ContentListView>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let label = kind.label();
    let dialog = app
        .dialog()
        .file()
        .add_filter(label, kind.extensions());
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|err| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开文件选择器失败",
                err.to_string(),
            )
        })?;
    let Some(path) = picked else {
        return Ok(None);
    };

    let state = Arc::clone(state.inner());
    let source = std::path::PathBuf::from(path.to_string());
    tauri::async_runtime::spawn_blocking(move || {
        state.install_content_file(&version_id, kind, &source)
    })
    .await
    .map_err(|err| {
        AppError::new(
            xcl_core::ErrorCode::Unknown,
            format!("安装{label}失败"),
            err.to_string(),
        )
    })?
    .map(Some)
}

/// 本机可用的 Java 列表。设置页展示 + 排错用。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JavaInfo {
    pub path: String,
    pub version: String,
    pub major: u32,
}

#[tauri::command]
pub async fn java_list(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<JavaInfo>, AppError> {
    // 系统里的 + 我们下载到 data/java/ 的，都要列出来
    let roots = state.java_runtime_roots();
    Ok(xcl_launch::detect_all_with(&roots)
        .await
        .into_iter()
        .map(|java| JavaInfo {
            path: java.path.display().to_string(),
            version: java.version,
            major: java.major,
        })
        .collect())
}

/// 本机探测到的所有 Java（含 `data/java/` 下我们自己下的）。
///
/// 与 `java_list` 的区别：这里带 `managed` 标记，前端能区分
/// 「自己装的」和「XCL 下到 data/java 的」。
#[tauri::command]
pub async fn java_detected(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<xcl_service::java_runtime::SystemJava>, AppError> {
    Ok(state.java_detected().await)
}

/// 可下载的 Java 运行时列表（Mojang 官方 java-runtime）。
#[tauri::command]
pub async fn java_components(
    state: State<'_, Arc<AppState>>,
) -> Result<Vec<JavaRuntimeComponent>, AppError> {
    state.java_components().await
}

/// 下载并安装一个 Java 运行时。进度复用 `download://progress`。
#[tauri::command]
pub async fn java_install(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    component: String,
) -> Result<TaskView, AppError> {
    let state = Arc::clone(state.inner());
    let sink: ProgressSink = Arc::new(move |view| {
        let _ = app.emit(DOWNLOAD_EVENT, &view);
    });
    state.java_install(&component, sink).await
}

/// 删除一个已安装的 Java 运行时。
#[tauri::command]
pub fn java_remove(state: State<'_, Arc<AppState>>, component: String) -> Result<(), AppError> {
    state.java_remove(&component)
}

/// 这个版本缺 Java 时，推荐一个可下载的组件；不缺就返回 null。
#[tauri::command]
pub async fn java_suggest(
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<Option<JavaRuntimeComponent>, AppError> {
    Ok(state.java_suggest(&version_id).await)
}

// ---------- 账号 ----------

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

// ---------- 皮肤 ----------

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

/// 启动游戏。立刻返回 `running` 快照，之后日志与终态走 `launch://event`。
#[tauri::command]
pub async fn launch_start(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    version_id: String,
) -> Result<LaunchStatus, AppError> {
    let state = Arc::clone(state.inner());
    // 缺 Java 时启动链路会自己开下载，那个任务也要推给统一的任务列表
    let app_for_downloads = app.clone();
    let sink: xcl_service::launch::LaunchSink = Arc::new(move |event: LaunchEvent| {
        let _ = app.emit(LAUNCH_EVENT, &event);
    });
    let downloads: ProgressSink = Arc::new(move |view| {
        let _ = app_for_downloads.emit(DOWNLOAD_EVENT, &view);
    });
    state.launch_start(&version_id, sink, downloads).await
}

/// 结束正在运行的游戏。参数可以是会话 id，也可以是版本 id。
#[tauri::command]
pub fn launch_stop(state: State<'_, Arc<AppState>>, target: String) -> bool {
    state.launch_stop(&target)
}

/// 当前在跑的会话。界面重新挂载时用它恢复状态。
#[tauri::command]
pub fn launch_sessions(state: State<'_, Arc<AppState>>) -> Vec<LaunchStatus> {
    state.launch_sessions()
}

/// 选一个文件夹（手动安装的「下载到自定义文件夹」）。
///
/// 用 `tauri-plugin-dialog` 的阻塞接口 + `spawn_blocking`：系统对话框本来
/// 就是阻塞的，放到阻塞线程里等不会卡住 Tauri 的异步运行时。
/// 只在 Rust 侧用它，所以 capabilities 不用加 `dialog:*` 权限。
#[tauri::command]
pub async fn pick_folder(app: AppHandle) -> Result<Option<String>, AppError> {
    use tauri_plugin_dialog::DialogExt;

    let dialog = app.dialog().file();
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_folder())
        .await
        .map_err(|e| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开文件夹选择器失败",
                e.to_string(),
            )
        })?;

    let Some(path) = picked else {
        return Ok(None);
    };
    Ok(Some(path.to_string()))
}

/// 回显，用于确认命令调用链路正常。
#[tauri::command]
pub fn ping(message: String) -> String {
    format!("pong: {message}")
}

// ---------- 自更新 ----------

/// 更新状态事件名。前端只监听这一条，整份视图一次推过去。
const UPDATE_EVENT: &str = "update://state";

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

// ---------------------------------------------------------------------------
// 联机组件
// ---------------------------------------------------------------------------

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

/// 起房主。房间名与密码必填；`port` 是房主游戏的端口，会编进邀请码（0 = 还没扫到）。
#[tauri::command]
pub async fn connect_start_host(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    room: String,
    secret: String,
    port: u16,
) -> Result<ConnectStateView, AppError> {
    let state = Arc::clone(state.inner());
    let sink = connect_state_sink(app);
    xcl_service::connect_session::start_host(&state, room, secret, port, sink).await
}

/// 起加入方。端口在邀请码里，不需要额外参数。
#[tauri::command]
pub async fn connect_start_guest(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    code: String,
) -> Result<ConnectStateView, AppError> {
    let state = Arc::clone(state.inner());
    let sink = connect_state_sink(app);
    xcl_service::connect_session::start_guest(&state, &code, sink).await
}

/// 房主扫到 / 手填了游戏端口：重编邀请码并推给界面。
#[tauri::command]
pub async fn connect_set_port(port: u16) -> Result<ConnectStateView, AppError> {
    xcl_service::connect_session::set_host_port(port).await
}

fn connect_state_sink(app: AppHandle) -> ConnectStateSink {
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

// ---------- 联机账号（进节点的账号，不是 Minecraft 账号） ----------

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

// ---------- 账号外观：皮肤 / 披风 / 头像 / 素材库 ----------

/// 弹一张 PNG 选择框；取消返回 `None`。
async fn pick_png(app: &AppHandle, label: &str) -> Result<Option<String>, AppError> {
    use tauri_plugin_dialog::DialogExt;
    let dialog = app.dialog().file().add_filter(label, &["png"]);
    let picked = tauri::async_runtime::spawn_blocking(move || dialog.blocking_pick_file())
        .await
        .map_err(|e| {
            AppError::new(
                xcl_core::ErrorCode::Unknown,
                "打开图片选择器失败",
                e.to_string(),
            )
        })?;
    Ok(picked.map(|p| p.to_string()))
}

/// 当前账号的外观（皮肤 / 披风 / 头像 URL）。
#[tauri::command]
pub async fn connect_account_appearance(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::connect_account::AppearanceView, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::appearance(&state).await
}

/// 当前外观的 3D 预览数据（base64，直接喂 SkinViewer3D）。
#[tauri::command]
pub async fn connect_account_skin_render(
    state: State<'_, Arc<AppState>>,
) -> Result<xcl_service::skin::SkinRender, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::skin_render(&state).await
}

/// 上传皮肤 / 披风；`remove=true` 时卸下，不弹选择框。
#[tauri::command]
pub async fn connect_account_upload_skin(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    kind: String,
    model: String,
    remove: bool,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    if remove {
        return xcl_service::connect_account::upload_skin(&state, "", &kind, &model, true).await;
    }
    let Some(path) = pick_png(&app, "皮肤图片").await? else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };
    xcl_service::connect_account::upload_skin(&state, &path, &kind, &model, false).await
}

/// 上传头像；取消返回 `{cancelled:true}`。
#[tauri::command]
pub async fn connect_account_upload_avatar(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    let Some(path) = pick_png(&app, "头像图片").await? else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };
    xcl_service::connect_account::upload_avatar(&state, &path).await
}

/// 上传头像（字节版）：前端 canvas 压缩后传，不再让 Rust 弹框读原图。
#[tauri::command]
pub async fn connect_account_upload_avatar_bytes(
    state: State<'_, Arc<AppState>>,
    bytes: Vec<u8>,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::upload_avatar_bytes(&state, &bytes).await
}

/// 上传素材（字节版）：前端已缩到 64×64 / 64×32 并重编码为 PNG。
#[tauri::command]
pub async fn connect_account_upload_texture_bytes(
    state: State<'_, Arc<AppState>>,
    kind: String,
    name: String,
    public: bool,
    bytes: Vec<u8>,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::upload_texture_bytes(&state, &bytes, &kind, &name, public).await
}

/// 素材库：`scope` = mine|public，`kind` = skin|cape。
#[tauri::command]
pub async fn connect_account_textures(
    state: State<'_, Arc<AppState>>,
    kind: String,
    scope: String,
) -> Result<Vec<xcl_service::connect_account::TextureView>, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::textures(&state, &kind, &scope).await
}

/// 上传素材到素材库。
#[tauri::command]
pub async fn connect_account_upload_texture(
    app: AppHandle,
    state: State<'_, Arc<AppState>>,
    kind: String,
    name: String,
    public: bool,
) -> Result<serde_json::Value, AppError> {
    let state = Arc::clone(state.inner());
    let Some(path) = pick_png(&app, "素材图片").await? else {
        return Ok(serde_json::json!({ "cancelled": true }));
    };
    xcl_service::connect_account::upload_texture(&state, &path, &kind, &name, public).await
}

/// 穿上一份素材。
#[tauri::command]
pub async fn connect_account_equip_texture(
    state: State<'_, Arc<AppState>>,
    id: String,
    model: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::equip_texture(&state, &id, &model).await
}

/// 按 URL 设置皮肤/披风（站点静态素材用）。
#[tauri::command]
pub async fn connect_account_apply_texture_url(
    state: State<'_, Arc<AppState>>,
    url: String,
    kind: String,
    model: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::apply_texture_url(&state, &url, &kind, &model).await
}

/// 复位皮肤/披风成默认（卸下）。
#[tauri::command]
pub async fn connect_account_remove_texture(
    state: State<'_, Arc<AppState>>,
    kind: String,
) -> Result<(), AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::remove_texture(&state, &kind).await
}

/// 已购的站点素材 id 列表。
#[tauri::command]
pub async fn connect_account_owned(
    state: State<'_, Arc<AppState>>,
    kind: String,
) -> Result<Vec<String>, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::owned(&state, &kind).await
}

/// 记录一份已购素材。
#[tauri::command]
pub async fn connect_account_own(
    state: State<'_, Arc<AppState>>,
    kind: String,
    id: String,
) -> Result<Vec<String>, AppError> {
    let state = Arc::clone(state.inner());
    xcl_service::connect_account::own(&state, &kind, &id).await
}

// ---------- 外观贴图的源图 ----------
//
// 由后端统一取图并落盘（和账号皮肤共用一个 blob 缓存），前端拿 dataURL 直接渲染。
// 这样「点一下换皮肤」不用再等 WebView 出网，也绕开了跨域。

/// 批量取源图。返回 `url → dataURL`，取不到的 url 不出现。
#[tauri::command]
pub async fn texture_sources_get(
    state: State<'_, Arc<AppState>>,
    urls: Vec<String>,
) -> Result<std::collections::HashMap<String, String>, AppError> {
    let state = Arc::clone(state.inner());
    Ok(xcl_service::texture_source::get_many(&state.layout, &urls).await)
}

// ---------- 外观缩略图磁盘缓存 ----------
//
// 渲染在 WebView 里（skinview3d），这里只管存取成品 PNG。读是批量的：
// 打开外观页时一次问完整屏，命中就直接出图，不再一张一张走 IPC。

/// 一条待写入的缩略图：`data` 是 `data:image/png;base64,...`。
#[derive(serde::Deserialize)]
pub struct ThumbEntry {
    pub url: String,
    pub data: String,
}

/// 批量读缩略图缓存。返回 `url → dataURL`，没命中的 url 不出现。
#[tauri::command]
pub async fn thumb_cache_get(
    state: State<'_, Arc<AppState>>,
    kind: String,
    size: u32,
    urls: Vec<String>,
) -> Result<std::collections::HashMap<String, String>, AppError> {
    let layout = state.layout.clone();
    tauri::async_runtime::spawn_blocking(move || {
        xcl_service::thumb_cache::get_many(&layout, &kind, size, &urls)
    })
    .await
    .map_err(|err| AppError::parse("读取缩略图缓存失败", err.to_string()))
}

/// 批量写缩略图缓存，返回真正写成功的条数（坏的、太大的直接跳过）。
#[tauri::command]
pub async fn thumb_cache_put(
    state: State<'_, Arc<AppState>>,
    kind: String,
    size: u32,
    items: Vec<ThumbEntry>,
) -> Result<usize, AppError> {
    let layout = state.layout.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let pairs: Vec<(String, String)> = items.into_iter().map(|it| (it.url, it.data)).collect();
        xcl_service::thumb_cache::put_many(&layout, &kind, size, &pairs)
    })
    .await
    .map_err(|err| AppError::parse("写入缩略图缓存失败", err.to_string()))?
}
