//! 资源搜索、收藏与整合包安装命令。

use super::*;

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
