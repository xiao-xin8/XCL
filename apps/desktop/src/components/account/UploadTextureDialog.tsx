import { useEffect, useRef, useState } from "react";
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControlLabel,
  Stack,
  Switch,
  TextField,
  Typography,
  alpha,
} from "@mui/material";
import UploadFileOutlined from "@mui/icons-material/UploadFileOutlined";
import SkinViewer3D from "../SkinViewer3D";
import { TYPE } from "../../type";
import { useToast } from "../Toast";

/**
 * 上传皮肤 / 披风。
 *
 * 流程按「选文件 → 看预览 → 决定是否公开 → 上传」走：
 * 公开不是上传按钮旁边一个孤零零的开关 —— 玩家得先看见自己要传的东西，
 * 才知道「公开」意味着什么，所以这条选项放在预览下面，并写明后果。
 */
export default function UploadTextureDialog(props: {
  open: boolean;
  kind: "skin" | "cape";
  model: "default" | "slim";
  /** 当前穿着的皮肤 / 披风，给披风预览当底子 */
  skinUrl: string | null;
  capeUrl: string | null;
  busy: boolean;
  onClose: () => void;
  /** 返回 true 表示上传成功，弹窗自己关掉 */
  onSubmit: (file: File, name: string, isPublic: boolean) => Promise<boolean>;
}) {
  const { open, kind, model, skinUrl, capeUrl, busy, onClose, onSubmit } = props;
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  /** 选中的图片尺寸，用来判断是不是高清素材 */
  const [size, setSize] = useState<{ w: number; h: number } | null>(null);
  const [name, setName] = useState("");
  const [isPublic, setIsPublic] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // 每次打开都从干净状态开始；关掉时清掉预览
  useEffect(() => {
    if (open) {
      setFile(null);
      setName("");
      setIsPublic(false);
      setSubmitting(false);
      setSize(null);
    } else {
      setPreviewUrl(null);
    }
  }, [open]);

  // object URL 的生命周期跟着 previewUrl 走：换一张放掉上一张，关掉放掉最后一张
  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  const pick = (next: File | undefined) => {
    if (!next) return;
    const isPng = next.type === "image/png" || next.name.toLowerCase().endsWith(".png");
    if (!isPng) {
      toast("请选择 PNG 图片", "error");
      return;
    }
    if (next.size > 8 * 1024 * 1024) {
      toast("图片不要超过 8 MB", "error");
      return;
    }
    const url = URL.createObjectURL(next);
    setPreviewUrl(url);
    setFile(next);
    setName((prev) => prev || next.name.replace(/\.[^.]+$/, "").slice(0, 40));
    // 量一下尺寸：高清素材原版客户端会错位，提前说一句，但不拦
    const probe = new Image();
    probe.onload = () => setSize({ w: probe.naturalWidth, h: probe.naturalHeight });
    probe.onerror = () => setSize(null);
    probe.src = url;
  };

  const label = kind === "skin" ? "皮肤" : "披风";
  const canSubmit = !!file && !submitting && !busy;
  /** 超过原版尺寸就算高清：皮肤 64×64（旧版 64×32）、披风 64×32。 */
  const hd = size != null && (size.w > 64 || size.h > (kind === "skin" ? 64 : 32));

  const submit = async () => {
    if (!file || !canSubmit) return;
    setSubmitting(true);
    try {
      const ok = await onSubmit(file, name.trim(), isPublic);
      if (ok) onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onClose={submitting ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ fontSize: 16, fontWeight: 700, pb: 1 }}>上传{label}</DialogTitle>
      <DialogContent sx={{ pt: "12px !important" }}>
        <Stack spacing={1.5} sx={{ pt: 0.5 }}>
          {/* 预览：选好之后直接看，没选之前不摆一个空转的 3D 模型 */}
          <Box
            sx={{
              position: "relative",
              height: 200,
              borderRadius: 1,
              overflow: "hidden",
              bgcolor: (t) => alpha(t.palette.text.primary, 0.04 * t.palette.surface.opacity),
              display: "grid",
              placeItems: "center",
            }}
          >
            {previewUrl ? (
              <SkinViewer3D
                skinUrl={kind === "skin" ? previewUrl : skinUrl}
                capeUrl={kind === "cape" ? previewUrl : capeUrl}
                model={model}
                height={180}
              />
            ) : (
              <Typography sx={{ ...TYPE.sub, color: "text.secondary" }}>
                选择一张 {label} PNG 预览
              </Typography>
            )}
          </Box>

          {/* 高清素材只是提醒，不阻止上传：能不能显示取决于玩家客户端 */}
          {hd && size && (
            <Typography sx={{ ...TYPE.sub, color: "text.secondary" }}>
              这是 {size.w}×{size.h} 高清素材：原版 Java 只认 64×64 皮肤 / 64×32 披风，
              需要 OptiFine 或 HD 皮肤 Mod 才能正常显示；基岩版原生支持。
            </Typography>
          )}

          <input
            ref={fileRef}
            type="file"
            accept="image/png"
            hidden
            onChange={(event) => {
              pick(event.target.files?.[0]);
              // 清空才能连续选同一个文件
              event.target.value = "";
            }}
          />
          <Box>
            <Button
              variant="outlined"
              size="small"
              startIcon={<UploadFileOutlined sx={{ fontSize: 18 }} />}
              onClick={() => fileRef.current?.click()}
            >
              {file ? `已选择：${file.name}` : "选择文件"}
            </Button>
          </Box>

          <TextField
            label="显示名（可选）"
            size="small"
            fullWidth
            value={name}
            disabled={submitting}
            slotProps={{ htmlInput: { maxLength: 40 } }}
            onChange={(event) => setName(event.target.value)}
          />

          <Box>
            <FormControlLabel
              sx={{ m: 0 }}
              control={
                <Switch
                  size="small"
                  checked={isPublic}
                  disabled={submitting}
                  onChange={(event) => setIsPublic(event.target.checked)}
                />
              }
              label="公开到商店（其他玩家可以看到并使用）"
            />
            <Typography sx={{ ...TYPE.sub, color: "text.secondary", ml: 0.25 }}>
              公开后别人能在皮肤商店里找到并使用它；上传公开素材可以获得积分，每天有计分上限。
            </Typography>
          </Box>
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2, pt: 1 }}>
        <Button onClick={onClose} disabled={submitting}>
          取消
        </Button>
        <Button variant="contained" disabled={!canSubmit} onClick={() => void submit()}>
          {submitting ? "上传中…" : "上传"}
        </Button>
      </DialogActions>
    </Dialog>
  );
}
