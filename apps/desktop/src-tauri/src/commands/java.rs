//! Java 运行时探测与安装命令。

use super::*;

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
