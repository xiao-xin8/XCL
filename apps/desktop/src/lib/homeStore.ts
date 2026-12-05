/**
 * 首页布局的运行时状态：加载、手势预览、提交、撤销、防抖落盘。
 *
 * 拆成「预览」和「提交」两段是刻意的：
 * - 拖动过程中每一帧都调 `previewLayout`，它**不动撤销栈、不写盘**，
 *   否则一次拖动会往历史里塞几十份快照，撤销一次只退一个像素；
 * - 松手时 `endGesture` 才把「手势开始时的快照」压进撤销栈，并触发落盘，
 *   于是一次拖动 = 一步撤销。
 *
 * 落盘走 400ms 防抖 + 序号挡旧响应（和 `lib/config.ts` 同一个套路）：
 * 慢响应回来时如果状态已经又变了，不许覆盖。
 */
import { invoke } from "@tauri-apps/api/core";
import { useSyncExternalStore } from "react";

import {
  createDefaultLayout,
  normalizeLayout,
  type HomeLayout,
} from "./homeLayout";

export type HomeState = {
  layout: HomeLayout;
  /** 是否已经从磁盘读回来（第一次进首页时用来决定要不要摊 Loading） */
  loaded: boolean;
  /** 有未落盘的改动 */
  dirty: boolean;
  /** 最近一次读写失败的原因；成功后清空 */
  error: string | null;
  undoDepth: number;
  redoDepth: number;
};

/** 落盘防抖。拖一下松手要立刻写，连续微调不该每帧写。 */
const SAVE_DEBOUNCE = 400;
/** 撤销栈上限。布局快照很小，50 步足够，也不会把内存拖起来。 */
const HISTORY_LIMIT = 50;

let state: HomeState = {
  layout: createDefaultLayout(),
  loaded: false,
  dirty: false,
  error: null,
  undoDepth: 0,
  redoDepth: 0,
};

const listeners = new Set<() => void>();
const undoStack: HomeLayout[] = [];
const redoStack: HomeLayout[] = [];

/** 写入序号：挡「慢响应覆盖新状态」。 */
let saveSeq = 0;
let saveTimer: ReturnType<typeof setTimeout> | null = null;
let loading: Promise<void> | null = null;
/** 手势开始时的快照；非空表示正在拖。 */
let gestureBase: HomeLayout | null = null;

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot(): HomeState {
  return state;
}

function setState(patch: Partial<HomeState>): void {
  state = { ...state, ...patch, undoDepth: undoStack.length, redoDepth: redoStack.length };
  emit();
}

function errorText(err: unknown, fallback: string): string {
  if (typeof err === "string" && err.trim()) return err;
  if (err && typeof err === "object") {
    const record = err as { message?: unknown; title?: unknown };
    if (typeof record.message === "string" && record.message.trim()) return record.message;
    if (typeof record.title === "string" && record.title.trim()) return record.title;
  }
  return fallback;
}

/** 只比较几何与画布参数，不比较 options —— 拖拽期间 options 永远不会变。 */
function sameGeometry(a: HomeLayout, b: HomeLayout): boolean {
  const left = a.widgets;
  const right = b.widgets;
  if (left.length !== right.length) return false;
  if (
    a.canvas.columns !== b.canvas.columns ||
    a.canvas.rowHeight !== b.canvas.rowHeight ||
    a.canvas.gap !== b.canvas.gap ||
    // 点阵是纯视觉，但它同样是「用户改过的状态」，漏了会导致开关点了不生效
    a.canvas.dots !== b.canvas.dots
  ) {
    return false;
  }
  for (let i = 0; i < left.length; i += 1) {
    const one = left[i];
    const two = right[i];
    if (
      one.id !== two.id ||
      one.kind !== two.kind ||
      one.x !== two.x ||
      one.y !== two.y ||
      one.w !== two.w ||
      one.h !== two.h
    ) {
      return false;
    }
  }
  return true;
}

function pushHistory(snapshot: HomeLayout): void {
  undoStack.push(snapshot);
  if (undoStack.length > HISTORY_LIMIT) undoStack.shift();
}

// ---------------------------------------------------------------- 读盘

/** 读一次布局。重复调用复用同一个 Promise（首页反复挂载不会重复请求）。 */
export function loadHome(): Promise<void> {
  if (loading) return loading;
  loading = (async () => {
    try {
      const raw = await invoke<HomeLayout>("home_get");
      state = {
        layout: normalizeLayout(raw),
        loaded: true,
        dirty: false,
        error: null,
        undoDepth: 0,
        redoDepth: 0,
      };
      undoStack.length = 0;
      redoStack.length = 0;
      emit();
    } catch (err) {
      // 读失败也给一份空画布：界面得能用，错误交给调用方展示
      state = {
        layout: createDefaultLayout(),
        loaded: true,
        dirty: false,
        error: errorText(err, "读取首页布局失败"),
        undoDepth: 0,
        redoDepth: 0,
      };
      emit();
    }
  })();
  return loading;
}

/** 只有测试或「切换数据目录」的极端场景才需要重新读。 */
export function resetLoadedFlag(): void {
  loading = null;
}

// ---------------------------------------------------------------- 手势

/** 手势开始：记一份快照，撤销时整段一起退。 */
export function beginGesture(): void {
  if (!gestureBase) gestureBase = state.layout;
}

/** 拖动中：只换布局，不动历史、不写盘。 */
export function previewLayout(next: HomeLayout): void {
  const normalized = normalizeLayout(next);
  if (sameGeometry(normalized, state.layout)) return;
  state = { ...state, layout: normalized };
  emit();
}

/** 松手：把「手势开始 → 现在」作为一步压进历史，触发落盘。 */
export function endGesture(): void {
  const base = gestureBase;
  gestureBase = null;
  if (!base) return;
  if (sameGeometry(base, state.layout)) return;
  pushHistory(base);
  redoStack.length = 0;
  setState({ dirty: true });
  scheduleSave();
}

/** 手势被取消（Esc / pointercancel）：退回快照。 */
export function cancelGesture(): void {
  const base = gestureBase;
  gestureBase = null;
  if (!base) return;
  state = { ...state, layout: base };
  emit();
}

// ---------------------------------------------------------------- 一次性修改

/** 增删组件、改画布参数这类「一步到位」的改动。 */
export function commitLayout(next: HomeLayout): void {
  const normalized = normalizeLayout(next);
  if (sameGeometry(normalized, state.layout)) return;
  pushHistory(state.layout);
  redoStack.length = 0;
  setState({ layout: normalized, dirty: true });
  scheduleSave();
}

export function undo(): void {
  const previous = undoStack.pop();
  if (!previous) return;
  redoStack.push(state.layout);
  // 走 setState 而不是直接赋值：撤销深度要让按钮立刻变灰/变亮
  setState({ layout: previous, dirty: true });
  scheduleSave();
}

export function redo(): void {
  const next = redoStack.pop();
  if (!next) return;
  pushHistory(state.layout);
  setState({ layout: next, dirty: true });
  scheduleSave();
}

/** 恢复默认画布。先本地清空（点了立刻有反应），再让后端落盘。 */
export async function resetHome(): Promise<void> {
  pushHistory(state.layout);
  redoStack.length = 0;
  setState({ layout: createDefaultLayout(), dirty: false });
  try {
    const saved = await invoke<HomeLayout>("home_reset");
    setState({ layout: normalizeLayout(saved), dirty: false, error: null });
  } catch (err) {
    setState({ error: errorText(err, "恢复默认画布失败") });
  }
}

// ---------------------------------------------------------------- 落盘

function scheduleSave(): void {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    void flushHome();
  }, SAVE_DEBOUNCE);
}

/**
 * 立刻落盘。返回时磁盘已经是当前的布局（或者失败原因已经写进 state）。
 *
 * 切页签、关窗口前应该调一次 —— 防抖计时器可能在生命周期结束之后才到。
 */
export async function flushHome(): Promise<void> {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  if (!state.dirty) return;

  const seq = ++saveSeq;
  const snapshot = state.layout;
  try {
    const saved = await invoke<HomeLayout>("home_save", { layout: snapshot });
    if (seq !== saveSeq) return;
    const stillDirty = !sameGeometry(state.layout, snapshot);
    state = {
      ...state,
      // 用后端归一后的结果对齐（被夹过的坐标以后端为准）
      layout: stillDirty ? state.layout : normalizeLayout(saved),
      dirty: stillDirty,
      error: null,
    };
    emit();
    if (stillDirty) scheduleSave();
  } catch (err) {
    if (seq !== saveSeq) return;
    setState({ error: errorText(err, "保存首页布局失败") });
  }
}

/** 组件里订阅布局。 */
export function useHome(): HomeState {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
