/**
 * 首页编辑态的全局开关。
 *
 * 为什么放模块级而不是 Provider：这个状态要被三处同时读写 ——
 * 首页自己（选中、面板）、右下角的球队列（`HomeEditDock` 要决定显不显示球）、
 * 设置页的固定入口（点了要跳到首页并直接进编辑）。为几个布尔值铺一层
 * Provider 不值当，和 `lib/appNav.ts` 是同一个理由。
 *
 * 编辑态是「临时状态」，不落盘：重启启动器一定从浏览态开始，否则用户
 * 一打开就看到一堆虚线和手柄，会以为坏了。
 */
import { useSyncExternalStore } from "react";

import { navigateTo } from "./appNav";

export type HomeEditState = {
  editing: boolean;
  /** 组件栏展开 */
  palette: boolean;
  /** 画布设置展开 */
  canvas: boolean;
  /** 当前选中的组件 id */
  selectedId: string | null;
};

let state: HomeEditState = {
  editing: false,
  palette: false,
  canvas: false,
  selectedId: null,
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): HomeEditState {
  return state;
}

function setState(patch: Partial<HomeEditState>): void {
  state = { ...state, ...patch };
  emit();
}

export function useHomeEdit(): HomeEditState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * 进入编辑。
 *
 * 只把两颗球亮出来，**不默认展开任何面板** —— 球才是编辑的入口，
 * 面板是用户点球之后才从球里长出来的。一进来就弹面板会把球盖掉，
 * 用户连「入口在哪」都看不到。
 */
export function enterEdit(options: { palette?: boolean } = {}): void {
  setState({
    editing: true,
    palette: options.palette ?? false,
    canvas: false,
    selectedId: null,
  });
}

export function exitEdit(): void {
  // 短路：`App` 每次换页签都会调一次，已经退出时不该再触发渲染
  if (!state.editing && !state.palette && !state.canvas && state.selectedId === null) return;
  setState({ editing: false, palette: false, canvas: false, selectedId: null });
}

/** 两个球独立：各开各的面板，互不影响，可以同时展开。 */
export function togglePalette(): void {
  setState({ palette: !state.palette });
}

export function toggleCanvas(): void {
  setState({ canvas: !state.canvas });
}

/** 收起所有面板，留在编辑态（再点球能重新打开）。 */
export function closePanels(): void {
  setState({ palette: false, canvas: false });
}

export function selectWidget(id: string | null): void {
  if (state.selectedId === id) return;
  setState({ selectedId: id });
}

/**
 * 设置页的固定入口：跳到首页并直接进编辑。
 *
 * 顺序不能反：先切编辑态再跳页 —— 首页挂载时读到 `editing = true`，
 * 一进去就是编辑态（亮出两颗球），不会先闪一下浏览态。
 */
export function requestEditEntry(): void {
  enterEdit();
  navigateTo("home");
}
