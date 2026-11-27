/**
 * 右下角悬浮球队列。
 *
 * 一个页面上可能同时有两个球（下载队列、联机房间）。它们必须自己排成一列，
 * 而不是画在同一个坐标上 —— 完全重合时上面那个会把下面的挡住，另一个永远点不到。
 *
 * 容器自己是 `pointerEvents: none`：球与球之间、球旁边的空白不该吃掉页面点击。
 * `column-reverse` 的意思是「先渲染的贴右下角」—— 下载球沿用原来的落点，
 * 后来加的球往上排。
 *
 * 单个球（`FloatingBall`）的进出场动画从下载球那边搬过来：
 * 进场 `scale(0.4) → 1` + 淡入（outBack 弹一下），退场 `scale(1) → 0.6` + 淡出，
 * 退场动画播完才卸载。参数在 `motion/tokens.ts` 的 `FAB_MOTION`，只动 transform / opacity。
 *
 * 刚弹出来的一小会儿不接点击：它常常正好盖在页面按钮上，
 * 不挡一下会出现「点下载把抽屉点开了」的错觉。
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Box, Fab } from "@mui/material";

import { animationsEnabled } from "../lib/appearance";
import { EASE, FAB_MOTION } from "../motion/tokens";

export function FloatingStack({ children }: { children: ReactNode }) {
  return (
    <Box
      sx={{
        position: "fixed",
        right: 20,
        bottom: 20,
        zIndex: 1250,
        display: "flex",
        flexDirection: "column-reverse",
        alignItems: "center",
        gap: 1.5,
        pointerEvents: "none",
      }}
    >
      {children}
    </Box>
  );
}

export function FloatingBall(props: {
  show: boolean;
  /** 无障碍名称，也是悬停时读屏能念出来的那句话 */
  label: string;
  onClick: () => void;
  children: ReactNode;
}) {
  const { show, label, onClick, children } = props;
  const ref = useRef<HTMLDivElement>(null);
  const [mounted, setMounted] = useState(show);
  /** 刚出现的一小会儿不接点击，避免盖住下面的按钮时被误点 */
  const [interactive, setInteractive] = useState(false);

  // 先挂上再播进场；退场要等动画结束才卸载，所以不能反过来
  useEffect(() => {
    if (show) setMounted(true);
  }, [show]);

  useEffect(() => {
    if (!show) {
      setInteractive(false);
      return;
    }
    const timer = window.setTimeout(() => setInteractive(true), FAB_MOTION.enterDuration);
    return () => window.clearTimeout(timer);
  }, [show]);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!mounted || !el) return;

    // 关掉动画时不做过渡：直接挂/卸
    if (!animationsEnabled()) {
      if (!show) setMounted(false);
      return;
    }

    if (show) {
      const fade = el.animate([{ opacity: 0 }, { opacity: 1 }], {
        duration: FAB_MOTION.enterFade,
        easing: EASE.outFluent,
        fill: "both",
      });
      const grow = el.animate(
        [
          { transform: `scale(${FAB_MOTION.enterScaleFrom})` },
          { transform: "scale(1)" },
        ],
        {
          duration: FAB_MOTION.enterDuration,
          easing: EASE.outBack,
          fill: "both",
        },
      );
      return () => {
        fade.cancel();
        grow.cancel();
      };
    }

    const leave = el.animate(
      [
        { opacity: 1, transform: "scale(1)" },
        { opacity: 0, transform: `scale(${FAB_MOTION.exitScaleTo})` },
      ],
      {
        duration: FAB_MOTION.exitDuration,
        easing: EASE.outFluent,
        fill: "both",
      },
    );
    leave.finished
      .then(() => setMounted(false))
      .catch(() => undefined);
    return () => leave.cancel();
  }, [show, mounted]);

  if (!mounted) return null;

  return (
    <Box
      ref={ref}
      sx={{
        width: 52,
        height: 52,
        flexShrink: 0,
        position: "relative",
        pointerEvents: interactive ? "auto" : "none",
      }}
    >
      <Fab
        size="medium"
        color="primary"
        onClick={onClick}
        aria-label={label}
        sx={{ width: 52, height: 52 }}
      >
        {children}
      </Fab>
    </Box>
  );
}
