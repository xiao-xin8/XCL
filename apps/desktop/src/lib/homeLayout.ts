/**
 * 首页画布的纯逻辑：格位、让位、归一、序列化。
 *
 * 这里**只有类型和函数** —— 不碰 React、不碰 Tauri，所以能被 `node --test`
 * 直接跑（见 `homeLayout.test.ts`）。
 *
 * 为什么非要这样拆：让位算法是这个功能的手感根源，它要处理「拖到画布外」
 * 「四个组件挤同一格」「推到右边界」「连锁推倒一整列」这些边界，靠人手拖
 * 是试不完的。做成纯函数，就能在纸上把所有情况跑一遍。
 *
 * 坐标一律是**格**。像素只出现在 `gridMetrics` / `pixelRect` 里，由渲染层用。
 * 落盘也是格（`home.json`），所以换分辨率、改列数、缩窗口都不会把布局弄坏。
 *
 * 精度约定：整格。`w` / `h` 都是整数，不做半格 —— 半格会让 `home.json` 里出现
 * 1.5 这种值，后端（`u32`）存不了，前端每个比较也都要考虑浮点误差。
 */

/** 与 Rust 侧 `home::SCHEMA` 必须一致。 */
export const HOME_SCHEMA = 1;

/** 组件自己的配置。结构由各组件定义，画布只负责原样存取。 */
export type JsonObject = Record<string, unknown>;

export type HomeCanvas = {
  /** 列数。所有组件的 `x` / `w` 都以它为上界。 */
  columns: number;
  /** 一格的基准高度（px）。宽度由「容器宽度 ÷ 列数」现算，不存。 */
  rowHeight: number;
  /** 格子之间的间隙（px）。 */
  gap: number;
  /** 是否画网格点阵。纯视觉。 */
  dots: boolean;
};

export type WidgetPlacement = {
  /** 稳定 id：React key、拖拽目标、撤销栈都靠它。 */
  id: string;
  /** 组件类型，取值由 `home/registry` 定义。画布不认识具体组件。 */
  kind: string;
  x: number;
  y: number;
  w: number;
  h: number;
  options: JsonObject;
};

export type HomeLayout = {
  schema: number;
  canvas: HomeCanvas;
  widgets: WidgetPlacement[];
};

/** 与 `xcl-service/src/home.rs` 的常量一一对应。改一边必须改另一边。 */
export const CANVAS_LIMITS = {
  minColumns: 4,
  maxColumns: 32,
  minRowHeight: 32,
  maxRowHeight: 160,
  maxGap: 40,
  maxWidgets: 200,
  maxWidgetRows: 64,
  maxRowIndex: 512,
} as const;

export const DEFAULT_CANVAS: HomeCanvas = {
  columns: 12,
  rowHeight: 56,
  gap: 10,
  dots: true,
};

// ---------------------------------------------------------------- 基础工具

export function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * 新组件的 id。
 *
 * 时间戳 + 随机后缀：同一毫秒里连拖两个也不会撞。id 一旦写进
 * `home.json` 就是稳定键，改名等于让撤销栈和旧布局失效。
 */
export function newWidgetId(): string {
  return `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 两个格位矩形是否相交（边贴边不算）。 */
export function intersects(
  a: { x: number; y: number; w: number; h: number },
  b: { x: number; y: number; w: number; h: number },
): boolean {
  return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
}

/** 画布实际需要多少行（含组件占的最后一格）。空画布也算 1 行。 */
export function widgetRows(layout: HomeLayout): number {
  return layout.widgets.reduce((max, item) => Math.max(max, item.y + item.h), 1);
}

// ---------------------------------------------------------------- 归一

export function createDefaultLayout(): HomeLayout {
  return { schema: HOME_SCHEMA, canvas: { ...DEFAULT_CANVAS }, widgets: [] };
}

/**
 * 把任意来源（磁盘、前端、导入文件）的布局夹成可渲染的数据。
 *
 * 规则必须和 Rust 的 `HomeLayout::normalized` 完全一致：两边都做不是重复，
 * 而是「界面立刻正确」和「磁盘上不出现脏数据」各管一头。
 */
export function normalizeLayout(layout: HomeLayout): HomeLayout {
  const rawCanvas = (layout?.canvas ?? {}) as Partial<HomeCanvas>;
  const canvas: HomeCanvas = {
    columns: clampNumber(
      rawCanvas.columns ?? DEFAULT_CANVAS.columns,
      CANVAS_LIMITS.minColumns,
      CANVAS_LIMITS.maxColumns,
    ),
    rowHeight: clampNumber(
      rawCanvas.rowHeight ?? DEFAULT_CANVAS.rowHeight,
      CANVAS_LIMITS.minRowHeight,
      CANVAS_LIMITS.maxRowHeight,
    ),
    gap: clampNumber(rawCanvas.gap ?? DEFAULT_CANVAS.gap, 0, CANVAS_LIMITS.maxGap),
    dots: rawCanvas.dots ?? DEFAULT_CANVAS.dots,
  };

  const seen = new Set<string>();
  const widgets: WidgetPlacement[] = [];
  const rawList = Array.isArray(layout?.widgets) ? layout.widgets : [];

  for (const raw of rawList) {
    if (widgets.length >= CANVAS_LIMITS.maxWidgets) break;
    const id = String(raw?.id ?? "").trim();
    const kind = String(raw?.kind ?? "").trim();
    // 没有 id 或没有类型 = 画不出来的条目
    if (!id || !kind) continue;
    // 重复 id 保留第一个：React key 重复会直接毁掉列表
    if (seen.has(id)) continue;
    seen.add(id);

    const w = clampNumber(raw.w ?? 1, 1, canvas.columns);
    const h = clampNumber(raw.h ?? 1, 1, CANVAS_LIMITS.maxWidgetRows);
    widgets.push({
      id,
      kind,
      // 右边不出界。`w` 已经 ≤ columns，所以这里不会出现负数
      x: clampNumber(raw.x ?? 0, 0, canvas.columns - w),
      y: clampNumber(raw.y ?? 0, 0, CANVAS_LIMITS.maxRowIndex),
      w,
      h,
      options: isPlainObject(raw.options) ? raw.options : {},
    });
  }

  return { schema: HOME_SCHEMA, canvas, widgets };
}

// ---------------------------------------------------------------- 像素换算

export type GridMetrics = {
  cellW: number;
  cellH: number;
  gap: number;
  stepX: number;
  stepY: number;
  columns: number;
};

/** 容器宽度 + 画布参数 → 一格的像素尺寸。容器变窄时格子跟着缩，坐标不动。 */
export function gridMetrics(canvas: HomeCanvas, width: number): GridMetrics {
  const gap = Math.max(0, canvas.gap);
  const columns = Math.max(1, canvas.columns);
  const usable = Math.max(0, width - gap * (columns - 1));
  const cellW = usable / columns;
  return {
    cellW,
    cellH: canvas.rowHeight,
    gap,
    stepX: cellW + gap,
    stepY: canvas.rowHeight + gap,
    columns,
  };
}

export type PixelRect = { left: number; top: number; width: number; height: number };

/** 格位 → 像素矩形（相对画布左上角）。 */
export function pixelRect(
  place: { x: number; y: number; w: number; h: number },
  m: GridMetrics,
): PixelRect {
  return {
    left: place.x * m.stepX,
    top: place.y * m.stepY,
    width: place.w * m.cellW + Math.max(0, place.w - 1) * m.gap,
    height: place.h * m.cellH + Math.max(0, place.h - 1) * m.gap,
  };
}

/** 画布内的像素坐标 → 最近的一格。 */
export function cellFromPoint(
  px: number,
  py: number,
  m: GridMetrics,
): { x: number; y: number } {
  return {
    x: Math.round(px / Math.max(1, m.stepX)),
    y: Math.round(py / Math.max(1, m.stepY)),
  };
}

// ---------------------------------------------------------------- 让位

/** 往哪个方向推：横向主导的拖动往右推，其余往下推。 */
export type PushDirection = "x" | "y";

export type MoveRecord = { fromX: number; fromY: number; x: number; y: number };

export type PlacementResult = {
  /** 新布局。被拒绝时是传进来的那一份（引用相同，调用方可以直接 `===` 判断）。 */
  layout: HomeLayout;
  /** 所有动过的组件：旧格位 → 新格位。渲染层拿它播 FLIP。 */
  moved: Record<string, MoveRecord>;
  /** true = 推不开（会重叠），调用方应保持原位并给一次拒绝反馈。 */
  rejected: boolean;
};

/**
 * 把一个挡住 `blocker` 的组件推到「刚好不再重叠」的位置。
 *
 * 注意不是「挪一格」：挪一格只保证躲开上一格，两个 2×2 的组件仍然叠着 ——
 * 直接对齐到对方的下边界（或右边界）才是收敛的关键。
 *
 * 横向推顶到画布右边界时改往下推，否则「往右拖一串组件」会把它们全挤成一列。
 */
function pushAway(
  item: WidgetPlacement,
  direction: PushDirection,
  canvas: HomeCanvas,
  blocker: WidgetPlacement,
): WidgetPlacement {
  if (direction === "x") {
    const nextX = blocker.x + blocker.w;
    if (nextX + item.w <= canvas.columns) return { ...item, x: nextX };
    return { ...item, y: blocker.y + blocker.h };
  }
  return { ...item, y: blocker.y + blocker.h };
}

function hasOverlap(widgets: WidgetPlacement[]): boolean {
  for (let i = 0; i < widgets.length; i += 1) {
    for (let j = i + 1; j < widgets.length; j += 1) {
      if (intersects(widgets[i], widgets[j])) return true;
    }
  }
  return false;
}

/**
 * 让位的核心：把 `mover` 放到目标格位，然后按方向把挡住它的组件推开。
 *
 * 规则（故意的，不是随便挑的）：
 * - 只推**与它相交**的组件，不碰无关的；
 * - 被推的组件如果又撞到别人，继续连锁推 —— 所以拖一个组件可以把一列顶下去；
 * - 推到右边界就改往下（见 `pushAway`）；
 * - 一次移动里每个组件最多被推一次，防止两个组件互相顶来顶去；
 * - 最后整体查一次重叠，仍有重叠就判 `rejected`，调用方保持原位。
 *
 * 每个组件最多推一次 + 最后兜底检查，是这套算法能收敛的全部保证。
 */
function settle(
  layout: HomeLayout,
  mover: WidgetPlacement,
  direction: PushDirection,
  original: WidgetPlacement | null,
): PlacementResult {
  const canvas = layout.canvas;
  const others: WidgetPlacement[] = layout.widgets
    .filter((item) => item.id !== mover.id)
    .map((item) => ({ ...item }));

  const moved: Record<string, MoveRecord> = {};
  const queue: WidgetPlacement[] = [mover];
  const touched = new Set<string>();
  let guard = 0;

  while (queue.length > 0) {
    // 上限只是保险丝：正常情况下每一轮至少消耗一个 touched，
    // 而 touched 最多等于组件数
    if ((guard += 1) > 1000) return { layout, moved: {}, rejected: true };
    const current = queue.shift() as WidgetPlacement;
    for (const other of others) {
      if (touched.has(other.id)) continue;
      if (!intersects(current, other)) continue;
      touched.add(other.id);
      const fromX = other.x;
      const fromY = other.y;
      const next = pushAway(other, direction, canvas, current);
      other.x = next.x;
      other.y = next.y;
      moved[other.id] = { fromX, fromY, x: next.x, y: next.y };
      queue.push(other);
    }
  }

  const byId = new Map(others.map((item) => [item.id, item]));
  const widgets = layout.widgets.map((item) =>
    item.id === mover.id ? mover : (byId.get(item.id) ?? item),
  );
  const nextWidgets = original ? widgets : [...widgets, mover];

  if (hasOverlap(nextWidgets)) {
    return { layout, moved: {}, rejected: true };
  }

  if (original) {
    moved[mover.id] = { fromX: original.x, fromY: original.y, x: mover.x, y: mover.y };
  }

  return { layout: { ...layout, widgets: nextWidgets }, moved, rejected: false };
}

/** 把已有组件挪到 `(x, y)`。目标被占就让位，推不开就拒绝。 */
export function placeWidget(
  layout: HomeLayout,
  id: string,
  x: number,
  y: number,
  direction: PushDirection,
): PlacementResult {
  const current = layout.widgets.find((item) => item.id === id);
  if (!current) return { layout, moved: {}, rejected: true };

  const target: WidgetPlacement = {
    ...current,
    x: clampNumber(x, 0, layout.canvas.columns - current.w),
    y: clampNumber(y, 0, CANVAS_LIMITS.maxRowIndex),
  };
  if (target.x === current.x && target.y === current.y) {
    return { layout, moved: {}, rejected: false };
  }
  return settle(layout, target, direction, current);
}

/** 改尺寸。右边/下边变长时，压到的组件同样被推开。 */
export function resizeWidget(
  layout: HomeLayout,
  id: string,
  w: number,
  h: number,
  direction: PushDirection = "y",
): PlacementResult {
  const current = layout.widgets.find((item) => item.id === id);
  if (!current) return { layout, moved: {}, rejected: true };

  const nextW = clampNumber(w, 1, layout.canvas.columns);
  const nextH = clampNumber(h, 1, CANVAS_LIMITS.maxWidgetRows);
  if (nextW === current.w && nextH === current.h) {
    return { layout, moved: {}, rejected: false };
  }

  const target: WidgetPlacement = {
    ...current,
    w: nextW,
    h: nextH,
    // 变宽时可能顶出右边界，先贴回去
    x: Math.min(current.x, layout.canvas.columns - nextW),
  };
  return settle(layout, target, direction, current);
}

/** 新组件落地。和 `placeWidget` 共用让位内核，区别只是它不在 `layout` 里。 */
export function addWidget(
  layout: HomeLayout,
  placement: WidgetPlacement,
  direction: PushDirection = "y",
): PlacementResult {
  const target: WidgetPlacement = {
    ...placement,
    w: clampNumber(placement.w, 1, layout.canvas.columns),
    h: clampNumber(placement.h, 1, CANVAS_LIMITS.maxWidgetRows),
  };
  target.x = clampNumber(target.x, 0, layout.canvas.columns - target.w);
  target.y = clampNumber(target.y, 0, CANVAS_LIMITS.maxRowIndex);
  return settle(layout, target, direction, null);
}

export function removeWidget(layout: HomeLayout, id: string): HomeLayout {
  const widgets = layout.widgets.filter((item) => item.id !== id);
  if (widgets.length === layout.widgets.length) return layout;
  return { ...layout, widgets };
}

/** 找一块能放下 `w × h` 的空位。从左上往右下扫，给「添加组件」当默认落点。 */
export function findFreeSpot(
  layout: HomeLayout,
  w: number,
  h: number,
): { x: number; y: number } {
  const columns = layout.canvas.columns;
  const width = clampNumber(w, 1, columns);
  const height = clampNumber(h, 1, CANVAS_LIMITS.maxWidgetRows);
  for (let y = 0; y <= CANVAS_LIMITS.maxRowIndex; y += 1) {
    for (let x = 0; x <= columns - width; x += 1) {
      const candidate = { x, y, w: width, h: height };
      if (!layout.widgets.some((item) => intersects(candidate, item))) {
        return { x, y };
      }
    }
  }
  // 理论上到不了这里（行号上限 512 × 200 个组件）；真到了就放在最底下
  return { x: 0, y: widgetRows(layout) + 1 };
}

// ---------------------------------------------------------------- 序列化

/** 导出用：格式化的 JSON，人能直接读、也能直接分享。 */
export function layoutToJson(layout: HomeLayout): string {
  return JSON.stringify(normalizeLayout(layout), null, 2);
}

/** 导入用：解析 + 归一。解析失败直接抛，由调用方转成用户能看懂的错误。 */
export function layoutFromJson(text: string): HomeLayout {
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("首页布局不是一个对象");
  }
  return normalizeLayout(parsed as HomeLayout);
}
