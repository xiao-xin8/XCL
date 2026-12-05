/**
 * 首页：一张可自由编排的小组件画布。
 *
 * 这里只做「串起来」：读布局 → 画网格 → 拖拽手势 → 编辑态的球和面板。
 * 具体算法在 `lib/homeLayout.ts`（格位 / 让位），状态在 `lib/homeStore.ts`
 * （预览 / 提交 / 撤销 / 落盘），手势在 `useWidgetDrag.ts`。
 *
 * 两个刻意的做法：
 * - 滚动容器上标 `data-page-block`：`pageMotion` 收下这一块就不再往里走。
 *   不标的话十几个组件卡会被当成十几个块、按 +25ms 错峰落下，
 *   最后一个要等半秒才出现。
 * - 离开首页时立刻 `flushHome`：防抖计时器可能在组件卸载之后才到，
 *   而那会儿已经没人等它了。
 */
import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from "react";
import { Box, Fade } from "@mui/material";

import ErrorState from "../ErrorState";
import Loading from "../Loading";
import { playEnter } from "../../motion/pageMotion";
import { HOME_MOTION } from "../../motion/tokens";
import { exitEdit, selectWidget, useHomeEdit } from "../../lib/homeEdit";
import {
  beginGesture,
  cancelGesture,
  commitLayout,
  endGesture,
  flushHome,
  loadHome,
  previewLayout,
  resetHome,
  useHome,
} from "../../lib/homeStore";
import { newWidgetId, removeWidget, type WidgetPlacement } from "../../lib/homeLayout";
import DragGhost from "./DragGhost";
import GridCanvas from "./GridCanvas";
import HomeToolDock from "./HomeToolDock";
import WidgetShell from "./WidgetShell";
import { clampWidgetSize, getWidget, type WidgetDefinition } from "./registry";
import { useWidgetDrag } from "./useWidgetDrag";
import { registerBuiltinWidgets } from "./widgets";

// 模块加载即登记：别等到首帧渲染时画布才去查注册表
registerBuiltinWidgets();

export default function HomePage() {
  const { layout, loaded, error } = useHome();
  const edit = useHomeEdit();
  const hostRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void loadHome();
    return () => {
      void flushHome();
    };
  }, []);

  // 转圈换成内容时补一次块入场（`PageTransition` 首帧扫到的是转圈，不是内容）
  useEffect(() => {
    if (!loaded) return;
    const el = rootRef.current;
    if (el) playEnter(el);
  }, [loaded]);

  const drag = useWidgetDrag({
    layout,
    hostRef,
    onPreview: previewLayout,
    onBegin: beginGesture,
    onCommit: endGesture,
    onCancel: cancelGesture,
  });

  /** 组件栏按下：造一个「还没落地」的组件，交给手势去预览。 */
  const handleDragOut = (
    event: ReactPointerEvent<HTMLElement>,
    definition: WidgetDefinition,
  ) => {
    const size = clampWidgetSize(definition, layout.canvas.columns, definition.defaultSize);
    const placement: WidgetPlacement = {
      id: newWidgetId(),
      kind: definition.kind,
      x: 0,
      y: 0,
      w: size.w,
      h: size.h,
      options: {},
    };
    drag.beginCreate(event, placement);
  };

  /** 删除一个组件。删除也要进撤销栈，拖错了能退回来。 */
  const handleDelete = (id: string) => {
    commitLayout(removeWidget(layout, id));
    selectWidget(null);
  };

  // 选中组件后按 Delete / Backspace 也能删。输入框里不拦，否则删字符都删不掉
  useEffect(() => {
    if (!edit.editing || !edit.selectedId) return;
    const selected = edit.selectedId;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      const target = event.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.isContentEditable)
      ) {
        return;
      }
      event.preventDefault();
      handleDelete(selected);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [edit.editing, edit.selectedId, layout]);

  // Esc 退出编辑态（编辑入口组件被删掉时，这是兜底的退出方式）
  useEffect(() => {
    if (!edit.editing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        exitEdit();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [edit.editing]);

  const ghostTarget = drag.dropTarget ?? drag.ghostPlacement;
  const ghostDefinition = ghostTarget ? getWidget(ghostTarget.kind) : null;

  if (!loaded) {
    return (
      <Box sx={{ flex: 1, display: "grid", placeItems: "center" }}>
        <Loading />
      </Box>
    );
  }

  return (
    <Box
      ref={rootRef}
      sx={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}
    >
      <Box
        data-page-block
        sx={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          scrollbarGutter: "stable",
          px: 2,
          py: 2,
        }}
      >
        {error && (
          <Fade in timeout={HOME_MOTION.fade}>
            <Box sx={{ mb: 1 }}>
              <ErrorState
                variant="banner"
                severity="warning"
                title="首页布局"
                message={error}
              />
            </Box>
          </Fade>
        )}

        <Box ref={hostRef} sx={{ position: "relative" }}>
          <GridCanvas
            layout={layout}
            editing={edit.editing}
            selectedId={edit.selectedId}
            onSelect={selectWidget}
            onMoveStart={(event, placement) => drag.beginMove(event, placement)}
            onResizeStart={(event, placement, handle) =>
              drag.beginResize(event, placement, handle)
            }
            onDelete={handleDelete}
            dropTarget={drag.dropTarget}
          />
        </Box>
      </Box>

      {/* 幽灵挂在 body 上（见 DragGhost），内容是**真组件**而不是缩略图。
          盒子为 null 时它自己播一段淡出再卸载，不会「啪」地消失。 */}
      <DragGhost box={drag.ghost}>
          {ghostTarget && ghostDefinition ? (
            <WidgetShell selected={false} editing={false} preview>
              <ghostDefinition.Component
                w={ghostTarget.w}
                h={ghostTarget.h}
                options={ghostTarget.options}
                preview
                editing={false}
              />
            </WidgetShell>
          ) : (
            <Box
              sx={{
                height: 1,
                borderRadius: 1,
                bgcolor: "background.paper",
                border: "1px solid",
                borderColor: "divider",
              }}
            />
          )}
      </DragGhost>

      {/*
        球是画在画面上的、可拖动的；点一下从球里长出面板。
        这一整块（球 + 面板）跟着首页一起挂载，所以在两个球的位置上
        不需要 App 层的球队列参与。
      */}
      <HomeToolDock
        layout={layout}
        onDragOut={handleDragOut}
        onCanvasChange={(next) => commitLayout({ ...layout, canvas: next })}
        onReset={() => void resetHome()}
      />
    </Box>
  );
}