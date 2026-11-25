import { useCallback, useEffect, useState } from "react";
import {
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  Stack,
  TextField,
} from "@mui/material";
import { invoke } from "@tauri-apps/api/core";
import type { AppError } from "../../lib/types";
import { toAppError } from "../../lib/types";
import ErrorState from "../ErrorState";
import { useToast } from "../Toast";

/**
 * 修改密码：当前密码 + 新密码 + 确认。
 *
 * 服务端会作废「除本次之外」的全部登录态，所以改完当前这台不用重新登录。
 * 对话框样式对齐项目里其它弹窗（`AccountAddDialog`）：sm 宽、标题 16/700、
 * 内容顶部 12px、底部取消 / 确认。
 */
export default function ChangePasswordDialog(props: { open: boolean; onClose: () => void }) {
  const { open, onClose } = props;
  const toast = useToast();

  const [oldPwd, setOldPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<AppError | null>(null);

  // 每次打开都从干净状态开始，别把上次输的密码留在框里
  useEffect(() => {
    if (!open) return;
    setOldPwd("");
    setNewPwd("");
    setConfirm("");
    setBusy(false);
    setError(null);
  }, [open]);

  const tooShort = newPwd.length > 0 && newPwd.length < 8;
  const mismatch = confirm.length > 0 && confirm !== newPwd;
  const canSubmit = oldPwd.length > 0 && newPwd.length >= 8 && confirm === newPwd && !busy;

  const submit = useCallback(async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await invoke("connect_account_change_password", {
        oldPassword: oldPwd,
        newPassword: newPwd,
      });
      toast("密码已修改", "success");
      onClose();
    } catch (err) {
      setError(toAppError(err, "修改密码失败"));
    } finally {
      setBusy(false);
    }
  }, [canSubmit, oldPwd, newPwd, toast, onClose]);

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ fontSize: 16, fontWeight: 700, pb: 1 }}>修改密码</DialogTitle>
      <DialogContent sx={{ pt: "12px !important" }}>
        <Stack spacing={1.5} sx={{ pt: 0.5 }}>
          <TextField
            label="当前密码"
            type="password"
            size="small"
            fullWidth
            autoComplete="current-password"
            value={oldPwd}
            disabled={busy}
            onChange={(event) => setOldPwd(event.target.value)}
          />
          <TextField
            label="新密码"
            type="password"
            size="small"
            fullWidth
            autoComplete="new-password"
            value={newPwd}
            disabled={busy}
            error={tooShort}
            helperText="至少 8 个字符"
            onChange={(event) => setNewPwd(event.target.value)}
          />
          <TextField
            label="确认新密码"
            type="password"
            size="small"
            fullWidth
            autoComplete="new-password"
            value={confirm}
            disabled={busy}
            error={mismatch}
            helperText={mismatch ? "两次输入不一致" : undefined}
            onChange={(event) => setConfirm(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void submit();
            }}
          />
          {error && <ErrorState variant="inline" error={error} />}
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2, pt: 1 }}>
        <Button onClick={onClose} disabled={busy}>
          取消
        </Button>
        <Button variant="contained" disabled={!canSubmit} onClick={() => void submit()}>
          修改密码
        </Button>
      </DialogActions>
    </Dialog>
  );
}
