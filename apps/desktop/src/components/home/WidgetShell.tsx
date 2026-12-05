/**
 * 组件外壳。
 *
 * 所有组件共用这一个壳：圆角、描边、选中态、拖拽起点、三个缩放手柄。
 * 组件自己只画内容，不要外面再套一层 `Paper` —— 否则圆角会套两层。
 *
 * 规矩（来自 `docs/UI.md`）：
 * - 外层卡片圆角写 `borderRadius: 1`（= 16px），内部一律直角；
 * - 不投影，靠 1px `divider` 划边界；选中换成 `primary.dark` 描边，
 *   不是彩色包边、也不加 `boxShadow`；
 * - 按钮上不写 hover。
 *
 * 所有过渡都必须有：
 * - 选中 → 描边颜色 `HOME_MOTION.select` 过渡（不是"啪"地变）；
 * - 手柄 / 删除按钮是条件出现的元素，用 `useFadeIn` 从 0 关键帧播；
 * - 删除时先播退场（缩一点 + 淡出），播完才真正从布局里去掉。
 *
 * 拖拽中的「幽灵」也用这个壳（`preview`），这样松手前后长得一模一样，
 * 不会出现「拖的时候是一张卡、落下去变成另一张」。
 */
import { memo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Box, Fade, IconButton, Paper } from "@mui/material";
import DeleteOutlineOutlinedIcon from "@mui/icons-material/DeleteOutlineOutlined";

import { EASE, HOME_MOTION } from "../../motion/tokens";
import ResizeHandle, { type ResizeHandleKind } from "./ResizeHandle";

export type WidgetShellProps = {
  selected: boolean;
  editing: boolean;
  /** true = 这是拖拽/添加的预览幽灵：不接事件、不显示手柄 */
  preview?: boolean;
  onSelect?: () => void;
  onMoveStart?: (event: ReactPointerEvent<HTMLElement>) => void;
  onResizeStart?: (
    event: ReactPointerEvent<HTMLElement>,
    handle: ResizeHandleKind,
  ) => void;
  /** 选中时右上角出现删除按钮；不传就不显示（预览里没有） */
  onDelete?: () => void;
  children: ReactNode;
};

function WidgetShell(props: WidgetShellProps) {
  const {
    selected,
    editing,
    preview = false,
    onSelect,
    onMoveStart,
    onResizeStart,
    onDelete,
    children,
  } = props;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const [removing, setRemoving] = useState(false);

  const handleDelete = () => {
    if (removing) return;
    setRemoving(true);
    const el = rootRef.current;
    if (!el) {
      onDelete?.();
      return;
    }
    const anim = el.animate(
      [
        { transform: "scale(1)", opacity: 1 },
        { transform: "scale(0.92)", opacity: 0 },
      ],
      { duration: HOME_MOTION.remove, easing: EASE.inFluent, fill: "both" },
    );
    // 播完才让上层把组件从布局里去掉，否则会先「啪」地空一块
    anim.finished
      .then(() => onDelete?.())
      .catch(() => undefined);
  };

  return (
    <Paper
      ref={rootRef}
      elevation={0}
      onPointerDown={(event) => {
        if (!editing || preview || removing) return;
        onSelect?.();
        onMoveStart?.(event);
      }}
      sx={{
        position: "relative",
        height: 1,
        overflow: "hidden",
        borderRadius: 1,
        border: "1px solid",
        borderColor: selected && editing ? "primary.dark" : "divider",
        bgcolor: "background.paper",
        cursor: editing && !preview ? "grab" : "default",
        userSelect: "none",
        touchAction: "none",
        transition: `border-color ${HOME_MOTION.select}ms ${EASE.outFluent}`,
        pointerEvents: removing ? "none" : undefined,
      }}
    >
      <Box sx={{ p: 1.5, height: 1, minHeight: 0 }}>{children}</Box>

      {/*
        删除按钮与缩放手柄都是「选中才出现」的东西，所以用 `Fade` 而不是
        条件渲染 —— 取消选中时它们也要淡出去，不能凭空消失。
        `Fade` 直接作用在子元素上（不额外包一层），所以子元素可以保持绝对定位。
      */}
      <Fade
        in={editing && selected && !preview && Boolean(onDelete)}
        unmountOnExit
        timeout={HOME_MOTION.select}
      >
        <IconButton
          size="small"
          aria-label="删除组件"
          onPointerDown={(event) => {
            // 别让它变成一次「开始拖动」
            event.stopPropagation();
          }}
          onClick={(event) => {
            event.stopPropagation();
            handleDelete();
          }}
          sx={{
            position: "absolute",
            top: 4,
            right: 4,
            zIndex: 2,
            p: 0.25,
            color: "text.secondary",
            bgcolor: "background.paper",
          }}
        >
          <DeleteOutlineOutlinedIcon sx={{ fontSize: 16 }} />
        </IconButton>
      </Fade>

      <Fade
        in={editing && selected && !preview && Boolean(onResizeStart)}
        unmountOnExit
        timeout={HOME_MOTION.select}
      >
        <Box
          sx={{
            position: "absolute",
            inset: 0,
            pointerEvents: "none",
            "& > *": { pointerEvents: "auto" },
          }}
        >
          <ResizeHandle kind="right" onStart={onResizeStart ?? (() => undefined)} />
          <ResizeHandle kind="bottom" onStart={onResizeStart ?? (() => undefined)} />
          <ResizeHandle kind="corner" onStart={onResizeStart ?? (() => undefined)} />
        </Box>
      </Fade>
    </Paper>
  );
}

export default memo(WidgetShell);
