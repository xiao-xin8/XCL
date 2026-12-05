/**
 * 从球里长出来的面板 —— 长出来之后**还能拖着走**。
 *
 * 交互模型（产品要求）：
 * - 点球：面板从球心 `scale(0.18) → 1` 长出来，位置贴着球；
 * - 长出来之后：按住面板顶部标题栏能把它**拖到画面上任意位置**，松手记住；
 * - 关掉：`scale(1) → 0.18` 缩回球，位置也复位到球旁（下次展开重新从球旁长）。
 *
 * 位置状态存在 `pos` 里，展开时用「球推算的初始位置」，拖动时改成「自由位置」。
 * 收起时清掉自由位置，让下一次展开重新贴着球 —— 否则用户把面板拖到屏幕另一头，
 * 下次它会在那边凭空长出来，没有「从球来」的因果。
 *
 * 三条必须守住的规矩：
 * 1. 挂到 `body`（portal）—— 页面外壳是 `overflow: clip`，贴在组件树里会被裁。
 * 2. 只动 `transform` / `opacity` 做生长 / 收回；拖动时位置写 `left/top`
 *    （每帧跟手，不是补间动画，没有合成层收益可言）。
 * 3. 关的时候**先播完动画再卸载**，期间继续渲染最后一次的内容，不播空壳。
 */
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { Box, IconButton, Paper } from "@mui/material";
import CloseIcon from "@mui/icons-material/Close";
import { alpha } from "@mui/material/styles";

import { EASE, HOME_MOTION } from "../../motion/tokens";

/** 面板宽度。够放两列组件条目，也不至于盖住半个画布。 */
const PANEL_WIDTH = 400;
/** 面板与视口边缘的最小距离 */
const MARGIN = 12;
/** 面板与球之间的间距 */
const GAP = 12;
/** 面板最大高度 */
const MAX_HEIGHT = 640;
/** 太矮就没法用了，低于这个值宁可从球下方展开 */
const MIN_HEIGHT = 320;
/** 拖动手柄的命中高度（整条标题栏） */
const HEADER_HEIGHT = 44;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

export type BallRect = { x: number; y: number; w: number; h: number };

type Size = { width: number; height: number };

export default function GrowthPanel(props: {
  open: boolean;
  /** 球组的视口矩形；`null` 时退回右下角 */
  anchor: BallRect | null;
  title: string;
  /** 右上角叉：收起这张面板（不是退出编辑态） */
  onClose: () => void;
  children: ReactNode;
}) {
  const { open, anchor, title, onClose, children } = props;
  const [mounted, setMounted] = useState(open);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const contentElRef = useRef<HTMLDivElement | null>(null);

  /** 面板左上角的视口坐标；`null` = 还没算出来 / 已收起 */
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  /** 面板尺寸，跟 pos 一起算出来，拖动时不再重算 */
  const [size, setSize] = useState<Size>({ width: PANEL_WIDTH, height: MIN_HEIGHT });
  const dragSession = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
  } | null>(null);

  // 关闭期间还要把最后的内容画出来，否则收回动画演的是一张空面板
  const lastContent = useRef<ReactNode>(children);
  const lastTitle = useRef(title);
  if (open) {
    lastContent.current = children;
    lastTitle.current = title;
  }

  // 打开：挂上再播（反了就没有起始帧）
  useEffect(() => {
    if (open) setMounted(true);
  }, [open]);

  // 位置基准：展开时按球算初始位置。收起时**不立刻清 pos** ——
  // 收回动画还要拿它画最后一帧，等动画 `finished` 之后再清（见下面的 effect）。
  useEffect(() => {
    if (!open) return;
    const viewWidth = window.innerWidth;
    const viewHeight = window.innerHeight;
    const width = Math.min(PANEL_WIDTH, viewWidth - MARGIN * 2);
    const ball = anchor ?? {
      x: viewWidth - 88,
      y: viewHeight - 128,
      w: 52,
      h: 116,
    };
    const spaceAbove = ball.y - MARGIN - GAP;
    const spaceBelow = viewHeight - (ball.y + ball.h) - MARGIN - GAP;
    const placeAbove = spaceAbove >= MIN_HEIGHT || spaceAbove >= spaceBelow;
    const height = clamp(
      placeAbove ? spaceAbove : spaceBelow,
      MIN_HEIGHT,
      Math.min(MAX_HEIGHT, viewHeight - MARGIN * 2),
    );
    const left = clamp(ball.x + ball.w - width, MARGIN, viewWidth - width - MARGIN);
    const top = placeAbove ? Math.max(MARGIN, ball.y - GAP - height) : ball.y + ball.h + GAP;
    setSize({ width, height });
    setPos({ x: left, y: top });
  }, [open, anchor]);

  // 进入 / 退出（生长 / 收回）
  useLayoutEffect(() => {
    if (!mounted) return;
    const el = panelRef.current;
    if (!el) return;

    if (!open) {
      // 收回：播 scale→0.18 缩回球，播完才清 pos 并卸载
      const leave = el.animate(
        [
          { transform: "scale(1)", opacity: 1 },
          { transform: "scale(0.18)", opacity: 0 },
        ],
        { duration: HOME_MOTION.grow, easing: EASE.inFluent, fill: "both" },
      );
      const finish = () => {
        setPos(null);
        setMounted(false);
      };
      leave.finished.then(finish).catch(finish);
      return () => leave.cancel();
    }

    const enter = el.animate(
      [
        { transform: "scale(0.18)", opacity: 0 },
        { transform: "scale(1)", opacity: 1 },
      ],
      { duration: HOME_MOTION.grow, easing: EASE.outBack, fill: "both" },
    );
    return () => enter.cancel();
  }, [mounted, open]);

  // 组件栏 ↔ 画布：内容交叉淡入，不是「啪」地换
  useLayoutEffect(() => {
    const el = contentElRef.current;
    if (!el) return;
    const anim = el.animate([{ opacity: 0 }, { opacity: 1 }], {
      duration: HOME_MOTION.fade,
      easing: EASE.outFluent,
      fill: "both",
    });
    return () => anim.cancel();
  }, [title]);

  // ---- 拖动手柄：标题栏 ----
  const handleHeaderDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (event.button !== 0) return;
      const panel = panelRef.current;
      if (!panel) return;
      const rect = panel.getBoundingClientRect();
      // 如果正在播生长动画，rect 是缩放后的；用 pos 里的真实坐标更稳
      const baseX = pos?.x ?? rect.left;
      const baseY = pos?.y ?? rect.top;
      dragSession.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        originX: baseX,
        originY: baseY,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [pos],
  );

  const handleHeaderMove = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const session = dragSession.current;
    if (!session || session.pointerId !== event.pointerId) return;
    const dx = event.clientX - session.startX;
    const dy = event.clientY - session.startY;
    setPos(clampPos({ x: session.originX + dx, y: session.originY + dy }, size));
  }, [size]);

  const handleHeaderUp = useCallback((event: ReactPointerEvent<HTMLElement>) => {
    const session = dragSession.current;
    if (!session || session.pointerId !== event.pointerId) return;
    dragSession.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  }, []);

  if (!mounted) return null;
  if (!pos) return null;

  // 球心在面板坐标系里的位置 —— 生长的起点（只在展开那一刻有意义）
  const ball = anchor ?? {
    x: window.innerWidth - 88,
    y: window.innerHeight - 128,
    w: 52,
    h: 116,
  };
  const originX = clamp(ball.x + ball.w / 2 - pos.x, 8, size.width - 8);
  const originY = clamp(ball.y + ball.h / 2 - pos.y, 8, size.height - 8);

  return createPortal(
    <Paper
      ref={panelRef}
      elevation={0}
      sx={{
        position: "fixed",
        left: pos.x,
        top: pos.y,
        width: size.width,
        height: size.height,
        zIndex: 1260,
        display: "flex",
        flexDirection: "column",
        transformOrigin: `${originX}px ${originY}px`,
        borderRadius: 1,
        border: "1px solid",
        borderColor: "divider",
        bgcolor: (theme) => alpha(theme.palette.background.paper, 0.86),
        backdropFilter: "blur(18px)",
        overflow: "hidden",
      }}
    >
      {/* 标题栏同时是拖动手柄 */}
      <Box
        onPointerDown={handleHeaderDown}
        onPointerMove={handleHeaderMove}
        onPointerUp={handleHeaderUp}
        onPointerCancel={handleHeaderUp}
        sx={{
          height: HEADER_HEIGHT,
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          px: 2,
          cursor: "grab",
          userSelect: "none",
          touchAction: "none",
        }}
      >
        <Box sx={{ fontSize: 13, fontWeight: 600, flex: 1, minWidth: 0 }}>{lastTitle.current}</Box>
        {/* 右上角叉：收起这张面板。叉自己不吃拖动。 */}
        <IconButton
          size="small"
          aria-label="关闭"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={onClose}
          sx={{ color: "text.secondary", p: 0.5, ml: 1 }}
        >
          <CloseIcon sx={{ fontSize: 18 }} />
        </IconButton>
      </Box>

      <Box
        key={lastTitle.current}
        ref={contentElRef}
        sx={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          scrollbarGutter: "stable",
          px: 1.5,
          pb: 1.5,
        }}
      >
        {lastContent.current}
      </Box>
    </Paper>,
    document.body,
  );
}

function clampPos(pos: { x: number; y: number }, size: Size) {
  const maxX = Math.max(MARGIN, window.innerWidth - size.width - MARGIN);
  const maxY = Math.max(MARGIN, window.innerHeight - size.height - MARGIN);
  return {
    x: clamp(pos.x, MARGIN, maxX),
    y: clamp(pos.y, MARGIN, maxY),
  };
}
