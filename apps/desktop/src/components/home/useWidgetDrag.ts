/**
 * 拖拽手势。三种模式共用一套状态机：
 *
 * - `move`   拖动已有组件
 * - `resize` 拖手柄改尺寸
 * - `create` 从组件栏拖一个新组件进画布
 *
 * 三条设计约束，都是为了让手感不烂：
 *
 * 1. **越阈值才算拖**：`move` / `create` 要移动超过 4px 才进入拖拽态，
 *    否则「点一下选中」会被误判成「拖了一像素」。
 * 2. **幽灵自由跟手，落点按格吸附**：幽灵用 `left/top` 跟着指针走（顺滑），
 *    画布上的落点、让位、占位框全按格算（干净）。两者分离，各取所需。
 * 3. **算让位用 workingRef，不用 props.layout**：一次 `pointermove` 里布局
 *    已经变了，但 React 还没重渲染 —— 拿旧 props 算会让位跳一格再跳回来。
 *
 * 事件挂在 `window` 上而不是靠 pointer capture：指针拖出窗口时 `pointerup`
 * 收不到，用 `blur` / `pointercancel` / `Esc` 三条兜底，不会卡在拖拽态。
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

import {
  addWidget,
  cellFromPoint,
  gridMetrics,
  pixelRect,
  placeWidget,
  resizeWidget,
  type HomeLayout,
  type PushDirection,
  type WidgetPlacement,
} from "../../lib/homeLayout";
import type { GhostBox } from "./DragGhost";
import type { ResizeHandleKind } from "./ResizeHandle";

/** 超过这个距离才算拖动，否则当点击。 */
const DRAG_THRESHOLD = 4;

type DragMode = "move" | "resize" | "create";

type Session = {
  mode: DragMode;
  pointerId: number;
  /** 被拖的组件（`create` 时是新组件，还不在布局里） */
  placement: WidgetPlacement;
  handle: ResizeHandleKind | null;
  /** 指针在组件内的偏移（视口像素），拖起来不会「跳一下」 */
  grabX: number;
  grabY: number;
  startClientX: number;
  startClientY: number;
  originX: number;
  originY: number;
  originW: number;
  originH: number;
  /** 是否已经越过阈值 */
  active: boolean;
};

export type WidgetDragOptions = {
  layout: HomeLayout;
  /** 画布容器，用来把视口坐标换成画布内坐标 */
  hostRef: RefObject<HTMLDivElement | null>;
  /** 拖动中算出新布局（已接受的目标）→ 交给 `homeStore.previewLayout` */
  onPreview: (next: HomeLayout) => void;
  /** 手势开始 → `homeStore.beginGesture`（记撤销快照） */
  onBegin: () => void;
  /** 手势结束且真的动过 → `homeStore.endGesture` */
  onCommit: () => void;
  /** 手势取消 / 只是一次点击 → `homeStore.cancelGesture` */
  onCancel: () => void;
};

export type WidgetDrag = {
  ghost: GhostBox | null;
  /** 幽灵对应的格位，交给 `GridCanvas` 画落点框 */
  dropTarget: WidgetPlacement | null;
  /**
   * 幽灵里要画哪个组件。
   *
   * 优先用 `dropTarget`（拖到哪儿就长哪儿的尺寸），拖在画布外时退回
   * 手势开始时的定义 —— 幽灵不能因为「还没进画布」就变成空白。
   */
  ghostPlacement: WidgetPlacement | null;
  dragging: boolean;
  beginMove: (
    event: ReactPointerEvent<HTMLElement>,
    placement: WidgetPlacement,
  ) => void;
  beginResize: (
    event: ReactPointerEvent<HTMLElement>,
    placement: WidgetPlacement,
    handle: ResizeHandleKind,
  ) => void;
  beginCreate: (
    event: ReactPointerEvent<HTMLElement>,
    placement: WidgetPlacement,
  ) => void;
};

export function useWidgetDrag(options: WidgetDragOptions): WidgetDrag {
  const [ghost, setGhost] = useState<GhostBox | null>(null);
  const [dropTarget, setDropTarget] = useState<WidgetPlacement | null>(null);
  const [ghostPlacement, setGhostPlacement] = useState<WidgetPlacement | null>(null);
  const [dragging, setDragging] = useState(false);

  const sessionRef = useRef<Session | null>(null);
  /** 手势中被接受的最新布局。不等 React 渲染回来。 */
  const workingRef = useRef(options.layout);
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // 不在手势里时，外部布局就是唯一真相
  useEffect(() => {
    if (!sessionRef.current) workingRef.current = options.layout;
  }, [options.layout]);

  const start = useCallback((session: Session, initial: GhostBox) => {
    sessionRef.current = session;
    workingRef.current = optionsRef.current.layout;
    setGhost(initial);
    setDropTarget(null);
    setGhostPlacement(session.placement);
    setDragging(true);
    optionsRef.current.onBegin();
  }, []);

  const finish = useCallback((commit: boolean) => {
    const had = sessionRef.current !== null;
    sessionRef.current = null;
    setGhost(null);
    setDropTarget(null);
    setGhostPlacement(null);
    setDragging(false);
    if (!had) return;
    if (commit) optionsRef.current.onCommit();
    else optionsRef.current.onCancel();
  }, []);

  const beginMove = useCallback(
    (event: ReactPointerEvent<HTMLElement>, placement: WidgetPlacement) => {
      if (event.button !== 0) return;
      const host = optionsRef.current.hostRef.current;
      if (!host) return;
      const hostRect = host.getBoundingClientRect();
      const metric = gridMetrics(optionsRef.current.layout.canvas, hostRect.width);
      const rect = pixelRect(placement, metric);
      start(
        {
          mode: "move",
          pointerId: event.pointerId,
          placement,
          handle: null,
          grabX: event.clientX - (hostRect.left + rect.left),
          grabY: event.clientY - (hostRect.top + rect.top),
          startClientX: event.clientX,
          startClientY: event.clientY,
          originX: placement.x,
          originY: placement.y,
          originW: placement.w,
          originH: placement.h,
          active: false,
        },
        {
          x: hostRect.left + rect.left,
          y: hostRect.top + rect.top,
          width: rect.width,
          height: rect.height,
        },
      );
    },
    [start],
  );

  const beginResize = useCallback(
    (event: ReactPointerEvent<HTMLElement>, placement: WidgetPlacement, handle: ResizeHandleKind) => {
      if (event.button !== 0) return;
      const host = optionsRef.current.hostRef.current;
      if (!host) return;
      const hostRect = host.getBoundingClientRect();
      const metric = gridMetrics(optionsRef.current.layout.canvas, hostRect.width);
      const rect = pixelRect(placement, metric);
      start(
        {
          mode: "resize",
          pointerId: event.pointerId,
          placement,
          handle,
          grabX: 0,
          grabY: 0,
          startClientX: event.clientX,
          startClientY: event.clientY,
          originX: placement.x,
          originY: placement.y,
          originW: placement.w,
          originH: placement.h,
          // 手柄一按下就是明确的意图，不需要越阈值
          active: true,
        },
        {
          x: hostRect.left + rect.left,
          y: hostRect.top + rect.top,
          width: rect.width,
          height: rect.height,
        },
      );
    },
    [start],
  );

  const beginCreate = useCallback(
    (event: ReactPointerEvent<HTMLElement>, placement: WidgetPlacement) => {
      if (event.button !== 0) return;
      const host = optionsRef.current.hostRef.current;
      if (!host) return;
      const hostRect = host.getBoundingClientRect();
      const metric = gridMetrics(optionsRef.current.layout.canvas, hostRect.width);
      const width = placement.w * metric.cellW + Math.max(0, placement.w - 1) * metric.gap;
      const height = placement.h * metric.cellH + Math.max(0, placement.h - 1) * metric.gap;
      start(
        {
          mode: "create",
          pointerId: event.pointerId,
          placement,
          handle: null,
          // 从组件栏拖出来不是从组件内部抓的，让组件中心对准指针
          grabX: width / 2,
          grabY: height / 2,
          startClientX: event.clientX,
          startClientY: event.clientY,
          originX: placement.x,
          originY: placement.y,
          originW: placement.w,
          originH: placement.h,
          active: false,
        },
        {
          x: event.clientX - width / 2,
          y: event.clientY - height / 2,
          width,
          height,
        },
      );
    },
    [start],
  );

  // 这两个 ref 存最新的处理函数：effect 只绑一次，但每次渲染都要用最新闭包
  const moveRef = useRef<(event: PointerEvent) => void>(() => {});
  const upRef = useRef<() => void>(() => {});

  moveRef.current = (event: PointerEvent) => {
    const session = sessionRef.current;
    const host = optionsRef.current.hostRef.current;
    if (!session || !host) return;

    const dx = event.clientX - session.startClientX;
    const dy = event.clientY - session.startClientY;
    if (!session.active) {
      if (session.mode !== "resize" && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      session.active = true;
    }

    const hostRect = host.getBoundingClientRect();
    const canvas = workingRef.current.canvas;
    const metric = gridMetrics(canvas, hostRect.width);
    if (metric.cellW <= 0) return;

    if (session.mode === "resize") {
      const base = pixelRect(
        { x: session.originX, y: session.originY, w: session.originW, h: session.originH },
        metric,
      );
      const corner = session.handle === "corner";
      const horizontal = corner || session.handle === "right";
      const vertical = corner || session.handle === "bottom";

      const width = horizontal
        ? Math.max(metric.cellW * 0.6, base.width + dx)
        : base.width;
      const height = vertical
        ? Math.max(metric.cellH * 0.6, base.height + dy)
        : base.height;
      setGhost({
        x: hostRect.left + base.left,
        y: hostRect.top + base.top,
        width,
        height,
      });

      const nextW = horizontal
        ? Math.round((width + metric.gap) / (metric.cellW + metric.gap))
        : session.originW;
      const nextH = vertical
        ? Math.round((height + metric.gap) / (metric.cellH + metric.gap))
        : session.originH;

      const result = resizeWidget(workingRef.current, session.placement.id, nextW, nextH, "y");
      if (result.rejected) {
        setDropTarget(null);
        return;
      }
      workingRef.current = result.layout;
      optionsRef.current.onPreview(result.layout);
      const landed = result.layout.widgets.find((item) => item.id === session.placement.id);
      setDropTarget(landed ? { ...landed } : null);
      return;
    }

    // move / create：幽灵自由跟手
    const live = workingRef.current.widgets.find((item) => item.id === session.placement.id);
    const sizeW = live?.w ?? session.placement.w;
    const sizeH = live?.h ?? session.placement.h;
    const ghostX = event.clientX - session.grabX;
    const ghostY = event.clientY - session.grabY;
    setGhost({
      x: ghostX,
      y: ghostY,
      width: sizeW * metric.cellW + Math.max(0, sizeW - 1) * metric.gap,
      height: sizeH * metric.cellH + Math.max(0, sizeH - 1) * metric.gap,
    });

    const inside =
      event.clientX >= hostRect.left &&
      event.clientX <= hostRect.right &&
      event.clientY >= hostRect.top &&
      event.clientY <= hostRect.bottom;
    if (session.mode === "create" && !inside) {
      // 还没进画布：幽灵跟着走，但画布不做任何反应
      setDropTarget(null);
      return;
    }

    const cell = cellFromPoint(ghostX - hostRect.left, ghostY - hostRect.top, metric);
    const direction: PushDirection =
      Math.abs(cell.x - session.originX) > Math.abs(cell.y - session.originY) ? "x" : "y";

    const result =
      session.mode === "create"
        ? addWidget(
            workingRef.current,
            { ...session.placement, w: sizeW, h: sizeH, x: cell.x, y: cell.y },
            direction,
          )
        : placeWidget(workingRef.current, session.placement.id, cell.x, cell.y, direction);

    if (result.rejected) {
      // 落点推不开：幽灵继续跟手，画布不预览，松手就回原位
      setDropTarget(null);
      return;
    }

    workingRef.current = result.layout;
    optionsRef.current.onPreview(result.layout);
    const landed = result.layout.widgets.find((item) => item.id === session.placement.id);
    setDropTarget(landed ? { ...landed } : null);
  };

  upRef.current = () => {
    const session = sessionRef.current;
    if (!session) return;
    finish(session.active);
  };

  useEffect(() => {
    if (!dragging) return;
    const onMove = (event: PointerEvent) => moveRef.current(event);
    const onUp = () => upRef.current();
    const onCancel = () => finish(false);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") finish(false);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
    // 指针拖出窗口后松手收不到 pointerup，靠失焦兜底
    window.addEventListener("blur", onCancel);

    // 拖拽中全局禁选中：否则划过页面会把文字选蓝
    const previousSelect = document.body.style.userSelect;
    document.body.style.userSelect = "none";
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("blur", onCancel);
      document.body.style.userSelect = previousSelect;
    };
  }, [dragging, finish]);

  return { ghost, dropTarget, ghostPlacement, dragging, beginMove, beginResize, beginCreate };
}
