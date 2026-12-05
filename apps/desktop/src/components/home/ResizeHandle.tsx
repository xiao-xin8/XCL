/**
 * 组件右下角的三个缩放手柄：右边、底边、右下角。
 *
 * 命中区（14px）比看得见的把手（4~7px）大一圈：鼠标不用抠像素，
 * 但视觉上仍然只有一根细线 + 一个小方块，不会把卡片弄脏。
 *
 * 手柄自己 `stopPropagation`，否则按下手柄会被外壳当成「开始拖动」。
 */
import { Box } from "@mui/material";
import type { PointerEvent as ReactPointerEvent } from "react";

export type ResizeHandleKind = "right" | "bottom" | "corner";

const HIT = 14;

export default function ResizeHandle(props: {
  kind: ResizeHandleKind;
  onStart: (event: ReactPointerEvent<HTMLElement>, kind: ResizeHandleKind) => void;
}) {
  const { kind, onStart } = props;
  const corner = kind === "corner";
  const vertical = kind === "right";

  return (
    <Box
      role="presentation"
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onStart(event, kind);
      }}
      sx={{
        position: "absolute",
        zIndex: 2,
        display: "grid",
        placeItems: "center",
        cursor: corner ? "nwse-resize" : vertical ? "col-resize" : "row-resize",
        touchAction: "none",
        ...(corner
          ? { right: 0, bottom: 0, width: HIT, height: HIT }
          : vertical
            ? { right: 0, top: 0, bottom: 0, width: HIT }
            : { left: 0, right: 0, bottom: 0, height: HIT }),
        "&::after": {
          content: '""',
          borderRadius: corner ? "2px" : "999px",
          bgcolor: "primary.dark",
          opacity: 0.7,
          width: corner ? 7 : vertical ? 4 : "calc(100% - 16px)",
          height: corner ? 7 : vertical ? "calc(100% - 16px)" : 4,
        },
      }}
    />
  );
}
