/**
 * 拖拽幽灵层。
 *
 * 为什么必须 portal 到 `body`：页面外壳（`PageTransition`）是
 * `overflow: clip` + `overflowClipMargin: 12px`，幽灵挂在页面里的话，
 * 拖到内容区边缘会被齐着切掉一条 —— 拖出手感会突然「断了」。
 *
 * 幽灵里放的是**真组件**（同一个 `WidgetShell` + 同一个注册表），
 * 不是缩略图或图标 —— 松手前后长得完全一样，才叫「所见即所得」。
 *
 * 松手时不直接卸载：先淡出 `HOME_MOTION.drop` 再拿掉。那一瞬间画布上
 * 已经出现同一个组件，淡出读起来是「幽灵落成了实体」，不是「凭空消失」。
 *
 * 位置用 `left/top` 而不是 `transform`：幽灵是**每帧跟手**（不是补间动画），
 * 尺寸本来就在变，这一层没有可省的合成层收益；反而用 transform 会和
 * 落位时的 FLIP 抢同一个属性。真正做动画的（生长、淡出、让位）都只用
 * `transform` / `opacity`。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Box } from "@mui/material";

import { EASE, HOME_MOTION } from "../../motion/tokens";

export type GhostBox = {
  /** 视口坐标（`clientX` 那一套） */
  x: number;
  y: number;
  width: number;
  height: number;
};

export default function DragGhost(props: { box: GhostBox | null; children: ReactNode }) {
  const { box, children } = props;
  const [mounted, setMounted] = useState(box !== null);
  const nodeRef = useRef<HTMLDivElement | null>(null);

  // 松手后盒子会变成 null，但淡出期间还得按最后一次的位置画
  const lastBox = useRef<GhostBox | null>(box);
  const lastChildren = useRef<ReactNode>(children);
  if (box) {
    lastBox.current = box;
    lastChildren.current = children;
  }

  useEffect(() => {
    if (box) setMounted(true);
  }, [box]);

  useLayoutEffect(() => {
    if (!mounted || box) return;
    const el = nodeRef.current;
    if (!el) {
      setMounted(false);
      return;
    }
    const leave = el.animate([{ opacity: 1 }, { opacity: 0 }], {
      duration: HOME_MOTION.drop,
      easing: EASE.outFluent,
      fill: "both",
    });
    leave.finished
      .then(() => setMounted(false))
      .catch(() => undefined);
    return () => leave.cancel();
  }, [mounted, box]);

  if (!mounted) return null;
  const view = box ?? lastBox.current;
  if (!view) return null;

  return createPortal(
    <Box
      ref={nodeRef}
      sx={{
        position: "fixed",
        left: view.x,
        top: view.y,
        width: view.width,
        height: view.height,
        // 高于编辑面板与球队列，拖拽时不该被任何东西盖住
        zIndex: 1300,
        pointerEvents: "none",
      }}
    >
      {lastChildren.current}
    </Box>,
    document.body,
  );
}
