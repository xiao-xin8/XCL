/**
 * 首页画布纯逻辑的测试。
 *
 * 用 Node 自带的 test runner（`node --test`），依赖只有 `node:test` / `node:assert`。
 *
 * ```bash
 * node --test src/lib/homeLayout.test.ts
 * ```
 *
 * 让位算法是「拖拽手感」的全部来源，所以这里把边界情况写死：
 * 空格 / 占位 / 连锁 / 推到右边界 / 变宽压到别人 / 形状不合法。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CANVAS_LIMITS,
  addWidget,
  cellFromPoint,
  createDefaultLayout,
  findFreeSpot,
  gridMetrics,
  intersects,
  layoutFromJson,
  layoutToJson,
  normalizeLayout,
  pixelRect,
  placeWidget,
  removeWidget,
  resizeWidget,
  widgetRows,
} from "./homeLayout.ts";
import type { HomeLayout, WidgetPlacement } from "./homeLayout.ts";

function item(id: string, x: number, y: number, w = 2, h = 2): WidgetPlacement {
  return { id, kind: "blank", x, y, w, h, options: {} };
}

function layout(...items: WidgetPlacement[]): HomeLayout {
  const base = createDefaultLayout();
  return { ...base, widgets: items };
}

function at(result: HomeLayout, id: string): WidgetPlacement {
  const found = result.widgets.find((entry) => entry.id === id);
  assert.ok(found, `找不到组件 ${id}`);
  return found as WidgetPlacement;
}

test("默认布局是空的但有一行", () => {
  const base = createDefaultLayout();
  assert.equal(base.schema, 1);
  assert.equal(base.widgets.length, 0);
  assert.equal(widgetRows(base), 1);
});

test("归一：夹参数、丢坏条目、去重", () => {
  const next = normalizeLayout({
    schema: 99,
    canvas: { columns: 1, rowHeight: 1, gap: 999, dots: true },
    widgets: [
      item("a", 999, 999, 999, 999),
      item("a", 0, 0, 2, 2),
      { ...item("", 0, 0), kind: "" },
      { ...item("b", 0, 0), kind: "" },
    ],
  });

  assert.equal(next.schema, 1);
  assert.equal(next.canvas.columns, CANVAS_LIMITS.minColumns);
  assert.equal(next.canvas.rowHeight, CANVAS_LIMITS.minRowHeight);
  assert.equal(next.canvas.gap, CANVAS_LIMITS.maxGap);

  assert.deepEqual(
    next.widgets.map((entry) => entry.id),
    ["a"],
  );
  const a = at(next, "a");
  assert.equal(a.w, CANVAS_LIMITS.minColumns);
  assert.equal(a.h, CANVAS_LIMITS.maxWidgetRows);
  assert.equal(a.x, 0);
  assert.equal(a.y, CANVAS_LIMITS.maxRowIndex);
});

test("拖到空格：只动自己", () => {
  const base = layout(item("a", 0, 0), item("b", 4, 0));
  const result = placeWidget(base, "a", 4, 2, "y");

  assert.equal(result.rejected, false);
  assert.deepEqual([at(result.layout, "a").x, at(result.layout, "a").y], [4, 2]);
  assert.deepEqual([at(result.layout, "b").x, at(result.layout, "b").y], [4, 0]);
  // 只有自己进 moved
  assert.deepEqual(Object.keys(result.moved), ["a"]);
});

test("拖到占位：被压的推到对方下边界之外", () => {
  const base = layout(item("a", 0, 0), item("b", 0, 2));
  const result = placeWidget(base, "a", 0, 2, "y");

  assert.equal(result.rejected, false);
  const b = at(result.layout, "b");
  // a 现在占 y=2..4，b 必须从 4 开始，不能只挪一格
  assert.equal(b.y, 4);
  assert.equal(intersects(at(result.layout, "a"), b), false);
  assert.deepEqual(result.moved.b, { fromX: 0, fromY: 2, x: 0, y: 4 });
});

test("连锁：一列组件依次被顶下去", () => {
  const base = layout(item("a", 0, 0), item("b", 0, 2), item("c", 0, 4));
  const result = placeWidget(base, "a", 0, 2, "y");

  assert.equal(result.rejected, false);
  assert.equal(at(result.layout, "b").y, 4);
  assert.equal(at(result.layout, "c").y, 6);
  assert.equal(intersects(at(result.layout, "a"), at(result.layout, "b")), false);
  assert.equal(intersects(at(result.layout, "b"), at(result.layout, "c")), false);
});

test("横向推顶到右边界时改往下推", () => {
  const base = { ...createDefaultLayout(), canvas: { ...createDefaultLayout().canvas, columns: 8 } };
  const withItems: HomeLayout = { ...base, widgets: [item("a", 0, 0, 2, 2), item("b", 6, 0, 2, 2)] };
  const result = placeWidget(withItems, "a", 6, 0, "x");

  assert.equal(result.rejected, false);
  const b = at(result.layout, "b");
  // 往右推到 8 就出界了，所以改成推到 a 的下方
  assert.equal(b.x, 6);
  assert.equal(b.y, 2);
});

test("变宽压到别人：下方的被推开", () => {
  const base = layout(item("a", 0, 0, 2, 2), item("b", 0, 2, 2, 2));
  const result = resizeWidget(base, "a", 4, 2);

  assert.equal(result.rejected, false);
  assert.equal(at(result.layout, "a").w, 4);
  assert.equal(at(result.layout, "b").y, 2);
  // a 变宽但没变高，b 本来就在 2，不该被推
  assert.equal(intersects(at(result.layout, "a"), at(result.layout, "b")), false);
});

test("变高压到别人：下方的被推开", () => {
  const base = layout(item("a", 0, 0, 2, 2), item("b", 0, 2, 2, 2));
  const result = resizeWidget(base, "a", 2, 4);

  assert.equal(result.rejected, false);
  assert.equal(at(result.layout, "b").y, 4);
});

test("新组件落地：目标被占时让位", () => {
  const base = layout(item("a", 0, 0));
  const fresh = item("new", 0, 0);
  const result = addWidget(base, fresh);

  assert.equal(result.rejected, false);
  assert.equal(result.layout.widgets.length, 2);
  assert.equal(at(result.layout, "a").y, 2);
  assert.equal(at(result.layout, "new").y, 0);
});

test("新组件落地：压到画布右边时先贴回来", () => {
  const base = createDefaultLayout();
  const result = addWidget(base, item("new", 99, 0, 4, 2));

  assert.equal(result.rejected, false);
  assert.equal(at(result.layout, "new").x, base.canvas.columns - 4);
});

test("找空位：跳过已占用的格子", () => {
  const base = layout(item("a", 0, 0, 4, 2), item("b", 4, 0, 4, 2));
  // 第一行 0..8 被占满，第三个 4×2 落在 x=8
  assert.deepEqual(findFreeSpot(base, 4, 2), { x: 8, y: 0 });
  // 再放一个 4 宽的就没地方了，只能落到第二行
  const full = layout(item("a", 0, 0, 4, 2), item("b", 4, 0, 4, 2), item("c", 8, 0, 4, 2));
  assert.deepEqual(findFreeSpot(full, 4, 2), { x: 0, y: 2 });
});

test("删除组件不动别人的位置", () => {
  const base = layout(item("a", 0, 0), item("b", 0, 4));
  const next = removeWidget(base, "a");
  assert.equal(next.widgets.length, 1);
  assert.equal(at(next, "b").y, 4);
  // 删不存在的 id 返回原引用，方便调用方短路
  assert.equal(removeWidget(base, "nope"), base);
});

test("同一位置拖动是空操作", () => {
  const base = layout(item("a", 0, 0));
  const result = placeWidget(base, "a", 0, 0, "y");
  assert.equal(result.rejected, false);
  assert.equal(result.layout, base);
  assert.deepEqual(result.moved, {});
});

test("JSON 往返：导出再导入是同一份布局", () => {
  const base = layout(item("a", 0, 0, 3, 2), item("b", 3, 0, 4, 1));
  const text = layoutToJson(base);
  const back = layoutFromJson(text);
  assert.deepEqual(back, normalizeLayout(base));
});

test("JSON 导入：不是对象就抛", () => {
  assert.throws(() => layoutFromJson("[]"));
  assert.throws(() => layoutFromJson("null"));
  assert.throws(() => layoutFromJson("{"));
});

test("像素换算：格子随容器宽度缩放，坐标不变", () => {
  const canvas = { ...createDefaultLayout().canvas, columns: 8, gap: 10, rowHeight: 60 };
  const wide = gridMetrics(canvas, 1000);
  const narrow = gridMetrics(canvas, 500);

  assert.ok(wide.cellW > narrow.cellW);
  assert.equal(wide.cellH, 60);

  const place = { x: 2, y: 3, w: 2, h: 2 };
  const rect = pixelRect(place, wide);
  assert.equal(rect.left, 2 * wide.stepX);
  assert.equal(rect.top, 3 * wide.stepY);
  assert.equal(rect.width, 2 * wide.cellW + wide.gap);

  // 反算：矩形左上角应该回到同一格
  assert.deepEqual(cellFromPoint(rect.left, rect.top, wide), { x: 2, y: 3 });
});
