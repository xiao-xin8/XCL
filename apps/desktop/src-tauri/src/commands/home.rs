//! 首页（可编辑的小组件画布）布局命令。
//!
//! 只做转发，不含业务：归一、落盘都在 `xcl_service::home` 里。

use super::*;
use xcl_service::home::HomeLayout;

/// 读首页布局。文件不存在就是空画布，不是错误。
#[tauri::command]
pub fn home_get(state: State<'_, Arc<AppState>>) -> HomeLayout {
    state.home_get()
}

/// 整份保存布局。
///
/// 返回归一后的结果：前端把越界坐标发上来（拖到画布外、改小列数之后没重排）
/// 会被夹回合法范围，前端拿返回值直接覆盖本地状态，界面和磁盘立刻一致。
#[tauri::command]
pub fn home_save(
    state: State<'_, Arc<AppState>>,
    layout: HomeLayout,
) -> Result<HomeLayout, AppError> {
    state.home_save(layout)
}

/// 恢复默认画布（空布局 + 默认网格）。只动 `home.json`，不碰组件自己的数据。
#[tauri::command]
pub fn home_reset(state: State<'_, Arc<AppState>>) -> Result<HomeLayout, AppError> {
    state.home_reset()
}
