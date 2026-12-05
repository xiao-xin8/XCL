import { useEffect, useMemo, useState } from "react";
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  TextField,
  Tooltip,
  Typography,
  alpha,
} from "@mui/material";
import { loadCatalog } from "../../lib/blocks";
import { itemLabelOf } from "../../lib/itemNames";
import type { BlockEntry, BlockTexture } from "../../lib/types";

const MAX_LISTED = 200;

/**
 * 「添加方块」弹窗：搜 MC 的全部方块（清单来自本地中文本地化表，不扫存档）。
 * 选中后加到编辑面板的列表里，并持久化。
 */
export default function AddBlockDialog(props: {
  open: boolean;
  /** 已经在列表里的方块名（不再重复列出来）。 */
  existing: Set<string>;
  textures: Record<string, BlockTexture>;
  onNeedTextures: (names: string[]) => void;
  onPick: (name: string) => void;
  onClose: () => void;
}) {
  const { open, existing, textures, onNeedTextures, onPick, onClose } = props;
  const [catalog, setCatalog] = useState<BlockEntry[] | null>(null);
  const [search, setSearch] = useState("");

  useEffect(() => {
    if (!open) return;
    setSearch("");
    let alive = true;
    loadCatalog().then((list) => {
      if (alive) setCatalog(list);
    });
    return () => {
      alive = false;
    };
  }, [open]);

  const filtered = useMemo(() => {
    const all = catalog ?? [];
    const q = search.trim().toLowerCase();
    const matched = all.filter((entry) => {
      if (existing.has(entry.name)) return false;
      if (!q) return true;
      return (
        entry.name.toLowerCase().includes(q) ||
        itemLabelOf(entry.name, entry.label).toLowerCase().includes(q)
      );
    });
    return matched.slice(0, MAX_LISTED);
  }, [catalog, search, existing]);

  // 列表里出现的方块需要图标
  useEffect(() => {
    if (filtered.length === 0) return;
    onNeedTextures(filtered.map((entry) => entry.name));
  }, [filtered, onNeedTextures]);

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="xs"
      fullWidth
      sx={{ "& .MuiDialog-paper": { borderRadius: 1 } }}
    >
      <DialogTitle sx={{ fontSize: 15, fontWeight: 600, pb: 1 }}>添加方块</DialogTitle>
      <DialogContent sx={{ display: "flex", flexDirection: "column", gap: 1 }}>
        <TextField
          size="small"
          autoFocus
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="搜索方块（中文或 ID）"
          sx={{
            "& .MuiInputBase-root": { height: 32 },
            "& .MuiInputBase-input": { fontSize: 12.5 },
          }}
          slotProps={{ htmlInput: { "aria-label": "搜索要添加的方块" } }}
        />
        <Box
          sx={{
            height: 300,
            overflow: "auto",
            border: "1px solid",
            borderColor: "divider",
            p: 0.5,
          }}
        >
          {catalog === null ? (
            <Typography sx={{ fontSize: 12, color: "text.secondary", p: 1.5 }}>
              正在读取方块清单…
            </Typography>
          ) : filtered.length === 0 ? (
            <Typography sx={{ fontSize: 12, color: "text.secondary", p: 1.5 }}>
              没有匹配的方块
            </Typography>
          ) : (
            <Box
              sx={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fill, minmax(64px, 1fr))",
                gap: 0.5,
              }}
            >
              {filtered.map((entry) => {
                const tex = textures[entry.name];
                // 名表以本地为准，后端 label 只兜底
                const label = itemLabelOf(entry.name, entry.label);
                return (
                  <Tooltip key={entry.name} title={label} arrow placement="top">
                    <Box
                      onClick={() => onPick(entry.name)}
                      sx={{
                      display: "flex",
                      flexDirection: "column",
                      alignItems: "center",
                      gap: 0.25,
                      py: 0.6,
                      px: 0.25,
                      borderRadius: 0.75,
                      cursor: "pointer",
                      userSelect: "none",
                      "&:hover": {
                        bgcolor: (t) => alpha(t.palette.text.primary, 0.06),
                      },
                    }}
                  >
                    <Box
                      sx={{
                        width: 34,
                        height: 34,
                        borderRadius: 0.25,
                        imageRendering: "pixelated",
                        backgroundImage: tex?.top ? `url(${tex.top})` : "none",
                        backgroundSize: "100% auto",
                        backgroundRepeat: "no-repeat",
                        bgcolor: tex?.top ? "transparent" : "action.hover",
                      }}
                    />
                    <Typography
                      sx={{
                        fontSize: 10,
                        lineHeight: 1.15,
                        width: "100%",
                        textAlign: "center",
                        color: "text.secondary",
                      }}
                      noWrap
                    >
                      {label}
                    </Typography>
                  </Box>
                  </Tooltip>
                );
              })}
            </Box>
          )}
        </Box>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2 }}>
        <Button onClick={onClose}>关闭</Button>
      </DialogActions>
    </Dialog>
  );
}
