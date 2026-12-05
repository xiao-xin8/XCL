/**
 * 「进入编辑」组件。
 *
 * 这是进编辑的**第一条路**，也是个普通组件 —— 用户删掉它之后，就只剩
 * 设置页里那个固定入口（`requestEditEntry`）。产品上是刻意的：
 * 首页该由用户自己决定放什么，包括「要不要一个编辑入口」。
 *
 * 编辑态里它反过来变成「完成编辑」：再点一下退出编辑态。这样进和出是
 * 同一个入口，不用在别处再找一个「退出」按钮。
 */
import { Box, Button } from "@mui/material";

import { BUTTON_SX } from "../../../lib/buttons";
import { exitEdit, requestEditEntry } from "../../../lib/homeEdit";
import type { WidgetContext, WidgetDefinition } from "../registry";

export default function EditEntryWidget(props: WidgetContext) {
  const { preview, editing } = props;

  if (preview) {
    return (
      <Box
        sx={{
          height: 1,
          display: "grid",
          placeItems: "center",
          color: "text.disabled",
        }}
      >
        <Box sx={{ fontSize: 12.5 }}>编辑入口</Box>
      </Box>
    );
  }

  return (
    <Box sx={{ height: 1, display: "flex", alignItems: "center" }}>
      {editing ? (
        <Button variant="contained" fullWidth onClick={exitEdit} sx={{ ...BUTTON_SX }}>
          完成编辑
        </Button>
      ) : (
        <Button variant="outlined" fullWidth onClick={requestEditEntry} sx={{ ...BUTTON_SX }}>
          编辑首页
        </Button>
      )}
    </Box>
  );
}

export const editEntryWidget: WidgetDefinition = {
  kind: "edit-entry",
  name: "编辑入口",
  description: "点一下进编辑模式（删掉它也能从设置里进）",
  icon: (
    <Box
      sx={{
        width: 18,
        height: 18,
        borderRadius: "4px",
        border: "1px solid",
        borderColor: "divider",
        display: "grid",
        placeItems: "center",
        fontSize: 12,
        color: "text.secondary",
      }}
    >
      ✎
    </Box>
  ),
  defaultSize: { w: 2, h: 1 },
  minSize: { w: 2, h: 1 },
  maxSize: { w: 6, h: 2 },
  Component: EditEntryWidget,
};
