/**
 * 联机组件弹窗。
 *
 * 组件不再是「进联机页的闸门」：大厅照常能看，只有创建 / 加入房间才需要它。
 * 所以下载进度搬进弹窗 —— 点「创建房间」或「加入房间」时弹出来，装好就关掉，
 * 不占页面，也不再把整页换成一张下载卡。
 */
import CloseRounded from "@mui/icons-material/CloseRounded";
import {
  Box,
  Dialog,
  DialogContent,
  DialogTitle,
  IconButton,
  Typography,
} from "@mui/material";

import type { AppError } from "../../lib/types";
import { ModuleCard } from "./ModuleCard";
import type { ConnectModuleStatus, InstallTask } from "./types";

export function ModuleDialog(props: {
  open: boolean;
  status: ConnectModuleStatus;
  task: InstallTask | null;
  busy: boolean;
  error: AppError | null;
  onInstall: () => void;
  onRetry: () => void;
  onClose: () => void;
}) {
  const { open, status, task, busy, error, onInstall, onRetry, onClose } = props;

  return (
    <Dialog open={open} onClose={onClose} maxWidth="sm" fullWidth>
      <DialogTitle
        sx={{
          display: "flex",
          alignItems: "center",
          gap: 1,
          fontSize: 15,
          fontWeight: 600,
        }}
      >
        联机组件
        <Box sx={{ flex: 1 }} />
        <IconButton size="small" onClick={onClose} aria-label="关闭">
          <CloseRounded fontSize="small" />
        </IconButton>
      </DialogTitle>
      <DialogContent sx={{ pb: 2.5 }}>
        <ModuleCard
          status={status}
          task={task}
          busy={busy}
          error={error}
          onInstall={onInstall}
          onRetry={onRetry}
        />
        <Typography sx={{ fontSize: 12, color: "text.secondary", mt: 1.5, px: 0.25 }}>
          装好之后就能创建和加入房间。大厅里的房间现在就能看，不用等这一步。
        </Typography>
      </DialogContent>
    </Dialog>
  );
}
