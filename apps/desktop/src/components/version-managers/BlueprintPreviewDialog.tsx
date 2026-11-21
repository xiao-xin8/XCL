import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Divider,
  Stack,
  Typography,
} from "@mui/material";
import { formatCount } from "../../lib/format";
import type { Blueprint } from "../../lib/types";
import BlueprintViewer3D from "./BlueprintViewer3D";

/**
 * 蓝图预览：选完 `.litematic` 后弹的大窗口，先看清蓝图长什么样再决定。
 *
 * 预览是 3D 体素（可旋转缩放），俯视会丢掉高度信息、看立面糊成一片。
 * 窗口刻意比普通对话框大（`maxWidth="lg"`），因为要放 3D 场景。
 */
export default function BlueprintPreviewDialog(props: {
  blueprint: Blueprint | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const { blueprint, onConfirm, onCancel } = props;

  const [w, h, d] = blueprint?.size ?? [0, 0, 0];

  return (
    <Dialog
      open={blueprint !== null}
      onClose={onCancel}
      maxWidth="lg"
      fullWidth
      sx={{
        "& .MuiDialog-paper": {
          borderRadius: 2,
          bgcolor: "surface.paper",
        },
      }}
    >
      <DialogTitle sx={{ fontSize: 16, fontWeight: 700, pb: 1 }}>
        {blueprint?.name ?? "蓝图"}
      </DialogTitle>

      <DialogContent sx={{ pt: 1 }}>
        <Box
          sx={{
            borderRadius: 1,
            border: "1px solid",
            borderColor: "divider",
            bgcolor: "action.hover",
            height: 400,
            display: "grid",
            placeItems: "center",
            overflow: "hidden",
          }}
        >
          {blueprint && blueprint.blocks.length > 0 ? (
            <BlueprintViewer3D blueprint={blueprint} height={400} />
          ) : (
            <Typography sx={{ fontSize: 12, color: "text.secondary" }}>
              这个蓝图没有非空气方块
            </Typography>
          )}
        </Box>

        <Stack direction="row" sx={{ mt: 2, gap: 3, flexWrap: "wrap" }}>
          <Meta label="尺寸" value={`${formatCount(w)} × ${formatCount(h)} × ${formatCount(d)}`} />
          <Meta label="方块数" value={formatCount(blueprint?.blockCount ?? 0)} />
          <Meta label="作者" value={blueprint?.author ?? "—"} />
        </Stack>
      </DialogContent>

      <Divider />

      <DialogActions sx={{ px: 3, py: 2 }}>
        <Button onClick={onCancel}>取消</Button>
        <Button variant="contained" onClick={onConfirm}>
          确认导入
        </Button>
      </DialogActions>
    </Dialog>
  );
}

function Meta(props: { label: string; value: string }) {
  return (
    <Box>
      <Typography sx={{ fontSize: 10.5, color: "text.secondary" }}>{props.label}</Typography>
      <Typography sx={{ fontSize: 13, fontWeight: 600, mt: 0.25 }}>{props.value}</Typography>
    </Box>
  );
}
