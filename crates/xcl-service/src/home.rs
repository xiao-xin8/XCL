//! 首页（可编辑的小组件画布）的布局数据。
//!
//! 存 `<root>/home.json`，是**纯数据**：只描述「哪个组件放在第几列第几行、占几格」，
//! 完全不认识具体组件。组件长什么样、有哪些可选项，全在前端注册表里 ——
//! 这样加一个新组件不需要动一行 Rust。
//!
//! 三个刻意的决定：
//!
//! 1. 坐标存**格**，不存像素。像素落盘在换分辨率、改列数、缩放窗口之后全是死数。
//! 2. 后端只做「通用」校验（数量、坐标非负、宽高上限、id 唯一），
//!    不做 kind 白名单 —— 白名单会让「加组件」变成一件要改后端的事。
//! 3. `HomeLayout` 能独立序列化成一份 JSON（`to_json` / `from_json`），
//!    这就是以后「导出 / 导入首页」的入口，不需要再发明一套结构。
//!    导出时外面包一层 `{ schema, exportedAt, layout }` 即可，布局本身不感知。

use std::collections::HashSet;
use std::fs;

use serde::{Deserialize, Serialize};
use xcl_core::{AppError, PathLayout};

/// 文件结构版本。布局结构变了就 +1，`normalized` 里按它做迁移。
pub const SCHEMA: u32 = 1;

/// 画布上最多放多少个组件。够用，也能挡住「脏数据把界面拖死」。
const MAX_WIDGETS: usize = 200;
/// 列数上下限。产品默认 12 列。
const MIN_COLUMNS: u32 = 4;
const MAX_COLUMNS: u32 = 32;
/// 行高（px）上下限。
const MIN_ROW_HEIGHT: u32 = 32;
const MAX_ROW_HEIGHT: u32 = 160;
/// 格子间隙上限（px）。
const MAX_GAP: u32 = 40;
/// 单个组件最多占多少行，以及最深的行号。都是防脏数据，不是产品限制。
const MAX_WIDGET_ROWS: u32 = 64;
const MAX_ROW_INDEX: u32 = 512;

/// 画布参数：网格怎么切。
///
/// 只有 `row_height` 是绝对像素（一格的基准高），格子宽度永远由「容器宽度 ÷ 列数」
/// 现算 —— 存宽度的话，用户拉一下窗口所有组件的坐标就都错了。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HomeCanvas {
    /// 列数。所有组件的 `x` / `w` 都以它为上界。
    pub columns: u32,
    /// 一格的基准高度（px）。
    pub row_height: u32,
    /// 格子之间的间隙（px）。
    pub gap: u32,
    /// 是否画网格点阵。纯视觉，不影响布局。
    pub dots: bool,
}

impl Default for HomeCanvas {
    fn default() -> Self {
        Self {
            columns: 12,
            row_height: 56,
            gap: 10,
            dots: true,
        }
    }
}

/// 一个组件在画布上的位置与大小，单位都是「格」。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct WidgetPlacement {
    /// 稳定 id，由前端生成。React key、拖拽目标、撤销栈都靠它。
    pub id: String,
    /// 组件类型，取值由前端注册表定义（如 `recent-play`）。
    ///
    /// 后端**不认白名单**，只要求非空 —— 否则每加一个组件都要重新发一次服务端。
    pub kind: String,
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
    /// 这个组件自己的配置。结构由前端定义，后端原样存回。
    pub options: serde_json::Value,
}

impl Default for WidgetPlacement {
    fn default() -> Self {
        Self {
            id: String::new(),
            kind: String::new(),
            x: 0,
            y: 0,
            w: 1,
            h: 1,
            options: serde_json::Value::Null,
        }
    }
}

/// 整份首页布局。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct HomeLayout {
    pub schema: u32,
    pub canvas: HomeCanvas,
    pub widgets: Vec<WidgetPlacement>,
}

impl Default for HomeLayout {
    fn default() -> Self {
        Self {
            schema: SCHEMA,
            canvas: HomeCanvas::default(),
            widgets: Vec::new(),
        }
    }
}

impl HomeLayout {
    /// 读盘。文件不存在 = 空画布（第一次打开都没有它），不算错误。
    /// 文件坏了也退回空布局：布局丢了比启动不了好，下次写入会重建。
    pub fn load(layout: &PathLayout) -> Self {
        let path = layout.home_file();
        let text = match fs::read_to_string(&path) {
            Ok(text) => text,
            Err(err) => {
                if err.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(path = %path.display(), error = %err, "读取首页布局失败，按空布局处理");
                }
                return Self::default();
            }
        };
        match Self::from_json(&text) {
            Ok(next) => next,
            Err(err) => {
                tracing::warn!(path = %path.display(), error = %err, "首页布局损坏，按空布局处理");
                Self::default()
            }
        }
    }

    /// 落盘：临时文件 + rename，和 `config.toml` / `favorites.toml` 同一套，
    /// 避免写到一半断电留下半截文件。
    pub fn save(&self, layout: &PathLayout) -> Result<(), AppError> {
        let path = layout.home_file();
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, self.to_json()?).map_err(|err| AppError::io(&err, "写入首页布局"))?;
        fs::rename(&tmp, &path).map_err(|err| AppError::io(&err, "替换首页布局"))?;
        Ok(())
    }

    /// 序列化成可导出的一份 JSON。
    pub fn to_json(&self) -> Result<String, AppError> {
        serde_json::to_string_pretty(self)
            .map_err(|err| AppError::parse("首页布局无法写入", err.to_string()))
    }

    /// 从 JSON 读入（同时归一）。导入 / 导出功能直接复用它。
    pub fn from_json(text: &str) -> Result<Self, AppError> {
        serde_json::from_str::<Self>(text)
            .map(Self::normalized)
            .map_err(|err| AppError::parse("首页布局无法解析", err.to_string()))
    }

    /// 把任意来源（磁盘、前端、导入文件）的布局夹成一份可渲染的数据。
    ///
    /// 前端也会做一遍同样的夹取，这里是最后一道闸：宁可静默修正，
    /// 也不要把越界坐标写回磁盘，否则下次打开就是一个飞出画布的组件。
    pub fn normalized(mut self) -> Self {
        self.schema = SCHEMA;
        self.canvas.columns = self.canvas.columns.clamp(MIN_COLUMNS, MAX_COLUMNS);
        self.canvas.row_height = self.canvas.row_height.clamp(MIN_ROW_HEIGHT, MAX_ROW_HEIGHT);
        self.canvas.gap = self.canvas.gap.min(MAX_GAP);

        let columns = self.canvas.columns;
        self.widgets.truncate(MAX_WIDGETS);

        let mut seen: HashSet<String> = HashSet::with_capacity(self.widgets.len());
        let mut kept: Vec<WidgetPlacement> = Vec::with_capacity(self.widgets.len());
        for mut item in self.widgets.drain(..) {
            item.id = item.id.trim().to_string();
            item.kind = item.kind.trim().to_string();
            // 没有 id 或没有类型 = 画不出来的条目，留着只会让前端每帧报错
            if item.id.is_empty() || item.kind.is_empty() {
                continue;
            }
            // 重复 id：保留第一个。前端拿它当 React key，重复会直接毁掉列表
            if !seen.insert(item.id.clone()) {
                continue;
            }
            item.w = item.w.clamp(1, columns);
            item.h = item.h.clamp(1, MAX_WIDGET_ROWS);
            // 保证右边不出界。`w` 已经夹到 ≤ columns，所以这里不会下溢
            item.x = item.x.min(columns - item.w);
            item.y = item.y.min(MAX_ROW_INDEX);
            kept.push(item);
        }
        self.widgets = kept;
        self
    }
}

impl crate::AppState {
    /// 读首页布局。纯本地，不联网。
    pub fn home_get(&self) -> HomeLayout {
        self.home
            .read()
            .unwrap_or_else(|err| err.into_inner())
            .clone()
    }

    /// 整份保存，返回**归一后**的布局。
    ///
    /// 为什么整份写而不是 patch：画布只有一个编辑者（本机这位用户），
    /// patch 反而要额外处理乱序到达；而「让位」一次就会改动多个组件的位置，
    /// 整份提交比逐条 diff 更不容易出现半新半旧的状态。
    ///
    /// 返回值让前端能立刻对齐：被夹过的坐标以后端为准。
    pub fn home_save(&self, layout: HomeLayout) -> Result<HomeLayout, AppError> {
        let next = layout.normalized();
        let mut guard = self.home.write().unwrap_or_else(|err| err.into_inner());
        next.save(&self.layout)?;
        *guard = next.clone();
        Ok(next)
    }

    /// 恢复默认（空画布 + 默认网格）。
    pub fn home_reset(&self) -> Result<HomeLayout, AppError> {
        self.home_save(HomeLayout::default())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(id: &str, x: u32, y: u32, w: u32, h: u32) -> WidgetPlacement {
        WidgetPlacement {
            id: id.to_string(),
            kind: "blank".to_string(),
            x,
            y,
            w,
            h,
            options: serde_json::Value::Null,
        }
    }

    #[test]
    fn default_layout_round_trips() {
        let layout = HomeLayout::default();
        let text = layout.to_json().expect("序列化");
        let back = HomeLayout::from_json(&text).expect("反序列化");
        assert_eq!(back, layout);
    }

    #[test]
    fn normalize_clamps_geometry() {
        let mut layout = HomeLayout::default();
        layout.canvas.columns = 1;
        layout.canvas.row_height = 1;
        layout.canvas.gap = 999;
        layout.widgets = vec![sample("a", 999, 999, 999, 999)];

        let next = layout.normalized();
        assert_eq!(next.canvas.columns, MIN_COLUMNS);
        assert_eq!(next.canvas.row_height, MIN_ROW_HEIGHT);
        assert_eq!(next.canvas.gap, MAX_GAP);

        let item = &next.widgets[0];
        assert_eq!(item.w, MIN_COLUMNS);
        assert_eq!(item.h, MAX_WIDGET_ROWS);
        // 宽 4 列时最右只能从 0 开始
        assert_eq!(item.x, 0);
        assert_eq!(item.y, MAX_ROW_INDEX);
    }

    #[test]
    fn normalize_drops_broken_and_duplicate() {
        let mut layout = HomeLayout::default();
        layout.widgets = vec![
            sample("a", 0, 0, 2, 1),
            sample("a", 4, 0, 2, 1),
            sample("", 0, 0, 2, 1),
            WidgetPlacement {
                kind: String::new(),
                ..sample("b", 0, 0, 2, 1)
            },
            sample("c", 0, 0, 2, 1),
        ];

        let next = layout.normalized();
        let ids: Vec<&str> = next.widgets.iter().map(|w| w.id.as_str()).collect();
        assert_eq!(ids, vec!["a", "c"]);
        // 重复 id 保留第一个（位置 0,0 而不是 4,0）
        assert_eq!(next.widgets[0].x, 0);
    }

    #[test]
    fn normalize_caps_widget_count() {
        let mut layout = HomeLayout::default();
        layout.widgets = (0..MAX_WIDGETS + 5)
            .map(|i| sample(&format!("w{i}"), 0, 0, 1, 1))
            .collect();
        assert_eq!(layout.normalized().widgets.len(), MAX_WIDGETS);
    }

    #[test]
    fn broken_json_is_an_error() {
        assert!(HomeLayout::from_json("{").is_err());
        assert!(HomeLayout::from_json("[]").is_err());
    }

    #[test]
    fn empty_object_falls_back_to_defaults() {
        // 只写了一个空对象也要能读：全靠 serde 的容器级 default
        let layout = HomeLayout::from_json("{}").expect("空对象");
        assert_eq!(layout.schema, SCHEMA);
        assert_eq!(layout.canvas, HomeCanvas::default());
        assert!(layout.widgets.is_empty());
    }
}
