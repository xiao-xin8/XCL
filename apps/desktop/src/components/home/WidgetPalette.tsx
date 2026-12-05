/**
 * 组件栏的内容：从这儿把组件拖进画布。
 *
 * 不管外壳 —— 球、面板位置、生长动画都在 `HomeToolDock` / `GrowthPanel` 里，
 * 这里只铺列表。
 *
 * 关键交互（产品明确要求）：**一拖出来就是真组件的预览**，不是图标。
 * 按住条目就调 `beginCreate`，幽灵立刻用注册表里的真组件渲染、跟着指针走；
 * 进入画布后落点与让位实时算，松手前画布已经是结果状态。
 *
 * 所以这里只负责「按下时把定义交给外面」，不自己管拖拽 —— 手势全在
 * `useWidgetDrag` 里，组件栏和画布共用同一套。
 */
import { Box, ListItemButton, Typography } from "@mui/material";
import type { PointerEvent as ReactPointerEvent } from "react";

import { listWidgets, type WidgetDefinition } from "./registry";

export default function WidgetPalette(props: {
  onDragOut: (
    event: ReactPointerEvent<HTMLElement>,
    definition: WidgetDefinition,
  ) => void;
}) {
  const { onDragOut } = props;
  const definitions = listWidgets();

  return (
    <Box>
      <Typography
        sx={{
          fontSize: 11.5,
          color: "text.secondary",
          px: 1.5,
          pb: 1,
          lineHeight: 1.6,
        }}
      >
        按住拖到画布上，拖到哪儿就在哪儿预览。
      </Typography>

      <Box sx={{ display: "flex", flexDirection: "column", gap: 0.5 }}>
        {definitions.map((definition) => (
          <ListItemButton
            key={definition.kind}
            onPointerDown={(event) => onDragOut(event, definition)}
            sx={{
              borderRadius: 1,
              px: 1.5,
              py: 1.25,
              gap: 1.5,
              alignItems: "flex-start",
              userSelect: "none",
              touchAction: "none",
              cursor: "grab",
            }}
          >
            <Box
              sx={{
                width: 18,
                height: 18,
                flexShrink: 0,
                display: "grid",
                placeItems: "center",
                mt: 0.25,
              }}
            >
              {definition.icon}
            </Box>
            <Box sx={{ minWidth: 0 }}>
              <Box sx={{ fontSize: 13, fontWeight: 600 }}>{definition.name}</Box>
              {definition.description && (
                <Box sx={{ fontSize: 11.5, color: "text.secondary", lineHeight: 1.5 }}>
                  {definition.description}
                </Box>
              )}
            </Box>
          </ListItemButton>
        ))}
      </Box>
    </Box>
  );
}
