/**
 * 编辑态的两颗球。
 *
 * 产品要求（2026-11-29 多次强调）：
 * - 两颗球**完全独立**：各自拖动、各自记位置、各自开面板，互不绑定；
 * - 两个面板**可以同时展开**；
 * - 球画在画面上，点一下从球里长成面板。
 *
 * 位置存 `localStorage`（纯 UI 偏好，不进 `home.json`）。两颗球各一个 key。
 *
 * 点击判定：只在 `onPointerDown` 里判断「按下的位置」，松手时如果没超阈值
 * 就算点击。不用 `onClick`（pointerup 之后还会触发一次 click，等于 toggle 两次）。
 */
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { Fab } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import GridOnIcon from "@mui/icons-material/GridOn";

import { toggleCanvas, togglePalette, useHomeEdit } from "../../lib/homeEdit";
import type { HomeCanvas, HomeLayout } from "../../lib/homeLayout";
import { EASE, FAB_MOTION, HOME_MOTION } from "../../motion/tokens";
import CanvasPanel from "./CanvasPanel";
import GrowthPanel, { type BallRect } from "./GrowthPanel";
import WidgetPalette from "./WidgetPalette";
import type { WidgetDefinition } from "./registry";

const BALL_SIZE = 52;
const EDGE = 20;
const PALETTE_POS_KEY = "xcl.home.palette-ball";
const CANVAS_POS_KEY = "xcl.home.canvas-ball";
/** 超过这个距离算拖动，否则算点击。 */
const DRAG_THRESHOLD = 4;

type Pos = { x: number; y: number };

function clampPos(pos: Pos): Pos {
  const maxX = Math.max(EDGE, window.innerWidth - BALL_SIZE - EDGE);
  const maxY = Math.max(EDGE, window.innerHeight - BALL_SIZE - EDGE);
  return {
    x: Math.min(maxX, Math.max(EDGE, pos.x)),
    y: Math.min(maxY, Math.max(EDGE, pos.y)),
  };
}

function defaultPos(offsetY: number): Pos {
  return clampPos({
    x: window.innerWidth - BALL_SIZE - EDGE,
    y: window.innerHeight - BALL_SIZE - EDGE + offsetY,
  });
}

function loadPos(key: string, offsetY: number): Pos {
  try {
    const raw = localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Pos>;
      if (typeof parsed.x === "number" && typeof parsed.y === "number") {
        return clampPos({ x: parsed.x, y: parsed.y });
      }
    }
  } catch {
    // 存坏了就用默认位置
  }
  return defaultPos(offsetY);
}

function savePos(key: string, pos: Pos): void {
  try {
    localStorage.setItem(key, JSON.stringify(pos));
  } catch {
    // 隐私模式下写不进去，忽略
  }
}

/** 一颗独立的球。 */
function Ball(props: {
  label: string;
  icon: React.ReactNode;
  onClick: () => void;
  /** 这颗球自己的位置状态 */
  pos: Pos;
  onPosChange: (pos: Pos) => void;
  /** 面板展开时球缩着淡出（但还在，面板要拿它当锚点） */
  dimmed: boolean;
}) {
  const { label, icon, onClick, pos, onPosChange, dimmed } = props;
  const posRef = useRef(pos);
  posRef.current = pos;
  const sessionRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originX: number;
    originY: number;
    moved: boolean;
  } | null>(null);
  const ballRef = useRef<HTMLButtonElement | null>(null);

  // 进场动画：挂载时从 0.4 弹进来。只播一次（挂载时）。
  // 关键：不 `fill: both` —— 动画播完要让 CSS transition 重新接管 transform/opacity，
  // 否则 dimmed（面板展开时缩着淡出）会被这里钉死的 scale(1) 压住。
  useLayoutEffect(() => {
    const el = ballRef.current;
    if (!el) return;
    el.animate(
      [
        { transform: `scale(${FAB_MOTION.enterScaleFrom})`, opacity: 0 },
        { transform: "scale(1)", opacity: 1 },
      ],
      { duration: FAB_MOTION.enterDuration, easing: EASE.outBack },
    );
  }, []);

  const handlePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    sessionRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originX: posRef.current.x,
      originY: posRef.current.y,
      moved: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const session = sessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    const dx = event.clientX - session.startX;
    const dy = event.clientY - session.startY;
    if (!session.moved && Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
    session.moved = true;
    onPosChange(clampPos({ x: session.originX + dx, y: session.originY + dy }));
  };

  const handlePointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const session = sessionRef.current;
    if (!session || session.pointerId !== event.pointerId) return;
    sessionRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    if (session.moved) {
      onPosChange(posRef.current);
      return;
    }
    onClick();
  };

  const handlePointerCancel = () => {
    sessionRef.current = null;
  };

  return (
    <Fab
      ref={ballRef}
      size="medium"
      color="primary"
      aria-label={label}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerCancel}
      sx={{
        position: "fixed",
        left: pos.x,
        top: pos.y,
        width: BALL_SIZE,
        height: BALL_SIZE,
        zIndex: 1260,
        cursor: "grab",
        touchAction: "none",
        // 面板展开时缩着淡出，但不卸载（面板要拿它当锚点）
        opacity: dimmed ? 0 : 1,
        transform: dimmed ? "scale(0.86)" : "scale(1)",
        transition: `transform ${HOME_MOTION.fade}ms ${EASE.outFluent}, opacity ${HOME_MOTION.fade}ms ${EASE.outFluent}`,
        pointerEvents: dimmed ? "none" : "auto",
      }}
    >
      {icon}
    </Fab>
  );
}

export default function HomeToolDock(props: {
  layout: HomeLayout;
  onDragOut: (
    event: ReactPointerEvent<HTMLElement>,
    definition: WidgetDefinition,
  ) => void;
  onCanvasChange: (next: HomeCanvas) => void;
  onReset: () => void;
}) {
  const { layout, onDragOut, onCanvasChange, onReset } = props;
  const { editing, palette, canvas } = useHomeEdit();

  // 两颗球各自的位置，各自持久化
  const [palettePos, setPalettePos] = useState<Pos>(() => loadPos(PALETTE_POS_KEY, -64));
  const [canvasPos, setCanvasPos] = useState<Pos>(() => loadPos(CANVAS_POS_KEY, 0));
  const [paletteAnchor, setPaletteAnchor] = useState<BallRect | null>(null);
  const [canvasAnchor, setCanvasAnchor] = useState<BallRect | null>(null);
  const [mounted, setMounted] = useState(editing);
  // 进编辑挂载、退出时延迟卸载（播完退场）
  useEffect(() => {
    if (editing) {
      setMounted(true);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), FAB_MOTION.exitDuration);
    return () => window.clearTimeout(timer);
  }, [editing]);

  // 锚点：面板要按球的位置长出来。球尺寸是常量，不测 DOM（球在播 scale 动画，
  // getBoundingClientRect 会拿到缩放后的尺寸）
  useEffect(() => {
    if (!mounted) {
      setPaletteAnchor(null);
      setCanvasAnchor(null);
      return;
    }
    setPaletteAnchor({ x: palettePos.x, y: palettePos.y, w: BALL_SIZE, h: BALL_SIZE });
    setCanvasAnchor({ x: canvasPos.x, y: canvasPos.y, w: BALL_SIZE, h: BALL_SIZE });
  }, [mounted, palettePos, canvasPos]);

  const handlePosCommit = (key: string, pos: Pos, setter: (p: Pos) => void) => {
    setter(pos);
    savePos(key, pos);
  };

  if (!mounted) return null;

  return (
    <>
      <Ball
        label="添加组件"
        icon={<AddIcon />}
        pos={palettePos}
        onPosChange={(p) => handlePosCommit(PALETTE_POS_KEY, p, setPalettePos)}
        onClick={togglePalette}
        dimmed={palette}
      />
      <Ball
        label="画布设置"
        icon={<GridOnIcon />}
        pos={canvasPos}
        onPosChange={(p) => handlePosCommit(CANVAS_POS_KEY, p, setCanvasPos)}
        onClick={toggleCanvas}
        dimmed={canvas}
      />

      {/* 两个面板可以同时展开，各自从自己的球长出来；右上角叉关闭 */}
      <GrowthPanel
        open={palette}
        anchor={paletteAnchor}
        title="组件"
        onClose={togglePalette}
      >
        <WidgetPalette onDragOut={onDragOut} />
      </GrowthPanel>

      <GrowthPanel
        open={canvas}
        anchor={canvasAnchor}
        title="画布"
        onClose={toggleCanvas}
      >
        <CanvasPanel
          canvas={layout.canvas}
          onChange={onCanvasChange}
          onReset={onReset}
        />
      </GrowthPanel>
    </>
  );
}
