//! 设置、缓存与维护类命令。

use super::*;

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
