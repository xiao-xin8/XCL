/**
 * 空白组件：占个位，什么也不显示。
 *
 * 现在故意只有它一个 —— 先把画布、拖拽、落盘跑通，具体组件（最近游玩、
 * 游玩日历……）以后再一个个加。它同时也是「未注册 kind」的兜底长相。
 */
import { Box, Typography } from "@mui/material";

import type { WidgetContext, WidgetDefinition } from "../registry";

export default function BlankWidget(props: WidgetContext) {
  const { w, h, preview, editing } = props;
  return (
    <Box
      sx={{
        height: 1,
        display: "grid",
        placeItems: "center",
        gap: 0.5,
        color: "text.disabled",
        textAlign: "center",
        px: 1,
      }}
    >
      <Typography sx={{ fontSize: 12.5, fontVariantNumeric: "tabular-nums" }}>
        {w} × {h}
      </Typography>
      {(preview || editing) && (
        <Typography sx={{ fontSize: 11.5, color: "text.disabled" }}>
          {preview ? "放到这里" : "空白组件"}
        </Typography>
      )}
    </Box>
  );
}

export const blankWidget: WidgetDefinition = {
  kind: "blank",
  name: "空白",
  description: "一块空的占位，先占着位置",
  icon: (
    <Box
      sx={{
        width: 18,
        height: 18,
        borderRadius: "4px",
        border: "1px dashed",
        borderColor: "divider",
      }}
    />
  ),
  defaultSize: { w: 3, h: 2 },
  minSize: { w: 1, h: 1 },
  maxSize: { w: 12, h: 8 },
  Component: BlankWidget,
};
