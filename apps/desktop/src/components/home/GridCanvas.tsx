/**
 * 画布：把「格位」画成真实像素。
 *
 * 只做三件事：量自己的宽度（格子宽度跟着变、坐标不动）、铺网格点阵、
 * 把每个组件按 `pixelRect` 绝对定位。
 *
 * 为什么用绝对定位而不是 CSS Grid：组件可以重叠着拖、可以被拒绝落点、
 * 中途还要画幽灵 —— CSS Grid 的自动排版会抢走这些控制权。格子只是
 * 坐标系，排布由我们自己算（`lib/homeLayout.ts`）。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Box, Fade, Typography } from "@mui/material";
import { alpha } from "@mui/material/styles";

import {
  gridMetrics,
  pixelRect,
  widgetRows,
  type HomeLayout,
  type WidgetPlacement,
} from "../../lib/homeLayout";
import { EASE, HOME_MOTION } from "../../motion/tokens";
import type { ResizeHandleKind } from "./ResizeHandle";
import WidgetShell from "./WidgetShell";
import { getWidget } from "./registry";

/** 画布最小高度：空画布也要有地方接拖放。 */
const MIN_HEIGHT = 240;

export type GridCanvasProps = {
  layout: HomeLayout;
  editing: boolean;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
  onMoveStart: (
    event: ReactPointerEvent<HTMLElement>,
    placement: WidgetPlacement,
  ) => void;
  onResizeStart: (
    event: ReactPointerEvent<HTMLElement>,
    placement: WidgetPlacement,
    handle: ResizeHandleKind,
  ) => void;
  /** 删除一个组件（编辑态选中后右上角的按钮） */
  onDelete: (id: string) => void;
  /** 拖拽中：当前会落在哪一格。画一块淡色占位，让人看清「松手会去哪」。 */
  dropTarget?: WidgetPlacement | null;
};

export default function GridCanvas(props: GridCanvasProps) {
  const { layout, editing, selectedId, onSelect, onMoveStart, onResizeStart, onDelete, dropTarget } =
    props;
  const hostRef = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(0);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    setWidth(host.clientWidth);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) setWidth(entry.contentRect.width);
    });
    observer.observe(host);
    return () => observer.disconnect();
  }, []);

  const metrics = gridMetrics(layout.canvas, width);
  const rows = widgetRows(layout);
  const height = Math.max(MIN_HEIGHT, rows * metrics.stepY - metrics.gap);
  const ready = width > 0;
  const dots = layout.canvas.dots && ready;

  // ---- FLIP：让位 / 落位的位置变化用 transform 播出来，不瞬移 ----
  const nodesRef = useRef(new Map<string, HTMLDivElement>());
  const positionsRef = useRef(new Map<string, { left: number; top: number }>());
  const runningRef = useRef(new WeakMap<HTMLDivElement, Animation>());
  const metricsRef = useRef(metrics);
  metricsRef.current = metrics;

  useLayoutEffect(() => {
    const previous = positionsRef.current;
    const current = new Map<string, { left: number; top: number }>();
    const m = metricsRef.current;

    for (const placement of layout.widgets) {
      const rect = pixelRect(placement, m);
      current.set(placement.id, { left: rect.left, top: rect.top });
    }

    for (const [id, position] of current) {
      const before = previous.get(id);
      if (!before) continue;
      const dx = before.left - position.left;
      const dy = before.top - position.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;

      const node = nodesRef.current.get(id);
      if (!node) continue;
      // 同一元素上叠两层 transform 动画会互相打架，先掐掉上一段
      runningRef.current.get(node)?.cancel();
      const animation = node.animate(
        [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }],
        // 这一组不受「动画强度」开关影响：它是操作反馈，不是装饰
        { duration: HOME_MOTION.settle, easing: EASE.outFluent },
      );
      runningRef.current.set(node, animation);
    }

    positionsRef.current = current;
  }, [layout]);

  // 窗口宽度或画布参数变了：只重置基准，不播动画（否则拉一下窗口满屏乱飞）
  useEffect(() => {
    const m = metricsRef.current;
    const next = new Map<string, { left: number; top: number }>();
    for (const placement of layout.widgets) {
      const rect = pixelRect(placement, m);
      next.set(placement.id, { left: rect.left, top: rect.top });
    }
    positionsRef.current = next;
  }, [metrics.stepX, metrics.stepY, layout.widgets]);

  return (
    <Box
      ref={hostRef}
      // 点空白处取消选中。只认「真的点在画布上」，组件内部的冒泡不算
      onPointerDown={(event) => {
        if (!editing) return;
        if (event.target === event.currentTarget || event.target === hostRef.current) {
          onSelect(null);
        }
      }}
      sx={{
        position: "relative",
        width: 1,
        minHeight: MIN_HEIGHT,
        height: ready ? height : MIN_HEIGHT,
        borderRadius: 1,
        ...(dots
          ? {
              backgroundImage: (theme) =>
                `radial-gradient(circle, ${alpha(theme.palette.text.primary, 0.12)} 1px, transparent 1px)`,
              backgroundSize: `${metrics.stepX}px ${metrics.stepY}px`,
              backgroundPosition: "0 0",
            }
          : {}),
      }}
    >
      {/* 空态是条件出现的：删掉最后一个组件时要淡进来，拖进第一个时要淡出去 */}
      <Fade
        in={ready && layout.widgets.length === 0}
        unmountOnExit
        timeout={HOME_MOTION.fade}
      >
        <Box
          sx={{
            position: "absolute",
            inset: 0,
            display: "grid",
            placeItems: "center",
            color: "text.disabled",
            pointerEvents: "none",
          }}
        >
          <Typography sx={{ fontSize: 12.5 }}>还没有组件</Typography>
        </Box>
      </Fade>

      {ready &&
        layout.widgets.map((placement) => {
          const definition = getWidget(placement.kind);
          const rect = pixelRect(placement, metrics);
          return (
            <Box
              key={placement.id}
              ref={(node: HTMLDivElement | null) => {
                if (node) nodesRef.current.set(placement.id, node);
                else nodesRef.current.delete(placement.id);
              }}
              sx={{
                position: "absolute",
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
              }}
            >
              <WidgetShell
                selected={selectedId === placement.id}
                editing={editing}
                onSelect={() => onSelect(placement.id)}
                onMoveStart={(event) => onMoveStart(event, placement)}
                onResizeStart={(event, handle) => onResizeStart(event, placement, handle)}
                onDelete={() => onDelete(placement.id)}
              >
                {definition ? (
                  <definition.Component
                    w={placement.w}
                    h={placement.h}
                    options={placement.options}
                    preview={false}
                    editing={editing}
                  />
                ) : (
                  <Box
                    sx={{
                      height: 1,
                      display: "grid",
                      placeItems: "center",
                      color: "text.disabled",
                    }}
                  >
                    <Typography sx={{ fontSize: 12.5 }}>
                      未知组件 {placement.kind}
                    </Typography>
                  </Box>
                )}
              </WidgetShell>
            </Box>
          );
        })}

      {ready &&
        dropTarget &&
        (() => {
          const rect = pixelRect(dropTarget, metrics);
          return (
            <Box
              sx={{
                position: "absolute",
                pointerEvents: "none",
                borderRadius: 1,
                border: "1px dashed",
                borderColor: "primary.dark",
                bgcolor: (theme) => alpha(theme.palette.primary.main, 0.18),
                left: rect.left,
                top: rect.top,
                width: rect.width,
                height: rect.height,
                zIndex: 0,
              }}
            />
          );
        })()}
    </Box>
  );
}
