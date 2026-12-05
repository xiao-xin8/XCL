/**
 * 首页组件注册表。
 *
 * 画布本身不认识任何具体组件：它只拿到一串 `kind` 字符串，来这里查「怎么画」。
 * 所以加一个新组件 = 写一个文件 + 在 `widgets/index.ts` 里登记一行，
 * 画布、拖拽、落盘、后端全都不用动。
 *
 * 约束（写在契约里，别让组件自己猜）：
 * - `Component` 只负责画**内容**，外壳（圆角、描边、选中、拖拽手柄）由
 *   `WidgetShell` 提供，组件不要自己套 `Paper`。
 * - 拿到的是「占几格」而不是像素，尺寸变化时组件自己决定怎么排。
 * - `preview` 为真时**不许发请求、不许改状态**：它出现在拖拽和添加预览里，
 *   一次拖动会把它渲染几十次。
 */
import type { ComponentType, ReactNode } from "react";

import type { JsonObject } from "../../lib/homeLayout";

export type WidgetContext = {
  /** 当前占几格 */
  w: number;
  h: number;
  /** 这个组件自己的配置（来自 `home.json` 的 `options`） */
  options: JsonObject;
  /** true = 拖拽 / 添加预览中 */
  preview: boolean;
  /** true = 处于编辑态，组件内部交互应降级（点了不生效） */
  editing: boolean;
};

export type WidgetSize = { w: number; h: number };

export type WidgetDefinition = {
  /** 唯一标识，落进 `home.json`。改名等于让所有旧布局失效，不要动。 */
  kind: string;
  name: string;
  description?: string;
  /** 组件栏里的图标（18×18 左右） */
  icon: ReactNode;
  defaultSize: WidgetSize;
  minSize: WidgetSize;
  maxSize: WidgetSize;
  Component: ComponentType<WidgetContext>;
};

const registry = new Map<string, WidgetDefinition>();

export function registerWidget(definition: WidgetDefinition): void {
  if (registry.has(definition.kind)) {
    console.warn(`[home] 组件 ${definition.kind} 重复注册，后者覆盖前者`);
  }
  registry.set(definition.kind, definition);
}

export function getWidget(kind: string): WidgetDefinition | null {
  return registry.get(kind) ?? null;
}

/** 组件栏按这个顺序铺。 */
export function listWidgets(): WidgetDefinition[] {
  return [...registry.values()];
}

/**
 * 把尺寸夹进「组件自己声明的上下限」与「画布列数」的交集。
 *
 * 两个上界必须一起取：组件说自己能到 12 格宽，画布只有 8 列时它也只能 8。
 */
export function clampWidgetSize(
  definition: WidgetDefinition,
  columns: number,
  size: WidgetSize,
): WidgetSize {
  const minW = Math.max(1, Math.min(definition.minSize.w, columns));
  const minH = Math.max(1, definition.minSize.h);
  const maxW = Math.max(minW, Math.min(definition.maxSize.w, columns));
  const maxH = Math.max(minH, definition.maxSize.h);
  return {
    w: Math.min(maxW, Math.max(minW, Math.round(size.w))),
    h: Math.min(maxH, Math.max(minH, Math.round(size.h))),
  };
}
