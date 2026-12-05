/**
 * 画布设置的内容：网格怎么切。
 *
 * 不管外壳（球、面板位置、生长动画都在 `HomeToolDock` / `GrowthPanel` 里）。
 *
 * 这几个参数都是全局的（不是某个组件的），改了立刻重排 —— 组件坐标是格，
 * 所以改列数不会把布局弄丢，只会把放不下的往回收（归一在前端和后端各做一次）。
 *
 * 行控件复用设置页那套，行高、字号、控件宽度和别处一致；不自己画一套。
 */
import { Box, Button } from "@mui/material";

import { BUTTON_SX } from "../../lib/buttons";
import { CANVAS_LIMITS, type HomeCanvas } from "../../lib/homeLayout";
import SettingGroup from "../settings/SettingGroup";
import { SliderRow, SwitchRow } from "../settings/controls";

export default function CanvasPanel(props: {
  canvas: HomeCanvas;
  onChange: (next: HomeCanvas) => void;
  onReset: () => void;
}) {
  const { canvas, onChange, onReset } = props;
  const patch = (next: Partial<HomeCanvas>) => onChange({ ...canvas, ...next });

  return (
    <Box>
      <SettingGroup title="网格">
        <SliderRow
          title="列数"
          desc="组件宽度以它为单位。"
          value={canvas.columns}
          min={CANVAS_LIMITS.minColumns}
          max={CANVAS_LIMITS.maxColumns}
          onChange={(columns) => patch({ columns })}
          format={(value) => `${value} 列`}
          width={100}
        />
        <SliderRow
          title="行高"
          desc="一格的基准高度。"
          value={canvas.rowHeight}
          min={CANVAS_LIMITS.minRowHeight}
          max={CANVAS_LIMITS.maxRowHeight}
          step={2}
          onChange={(rowHeight) => patch({ rowHeight })}
          format={(value) => `${value} px`}
          width={100}
        />
        <SliderRow
          title="间隙"
          desc="越小越密。"
          value={canvas.gap}
          min={0}
          max={CANVAS_LIMITS.maxGap}
          onChange={(gap) => patch({ gap })}
          format={(value) => `${value} px`}
          width={100}
        />
        <SwitchRow
          title="显示网格点"
          desc="只是背景提示，关掉不影响吸附。"
          checked={canvas.dots}
          onChange={(dots) => patch({ dots })}
        />
      </SettingGroup>

      <Box sx={{ px: 1.5, pt: 1 }}>
        <Button fullWidth onClick={onReset} sx={{ ...BUTTON_SX, fontSize: 12.5 }}>
          恢复默认画布
        </Button>
      </Box>
    </Box>
  );
}
