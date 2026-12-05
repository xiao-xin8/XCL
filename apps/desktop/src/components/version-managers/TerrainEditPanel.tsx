import { useEffect, useMemo, useState } from "react";
import {
  Box,
  Button,
  IconButton,
  TextField,
  Typography,
  alpha,
} from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import RemoveIcon from "@mui/icons-material/Remove";
import CloseIcon from "@mui/icons-material/Close";
import { invoke } from "@tauri-apps/api/core";
import { toAppError, type BlockTexture, type FillStats } from "../../lib/types";
import {
  COMMON_BLOCKS,
  loadCatalog,
  loadCustomBlocks,
  saveCustomBlocks,
} from "../../lib/blocks";
import { itemLabelOf } from "../../lib/itemNames";
import PillTabs from "../PillTabs";
import HoldButton from "../HoldButton";
import { useToast } from "../Toast";
import AddBlockDialog from "./AddBlockDialog";

/** 动作：填充指定方块 / 铲除（写空气）。 */
type FillMode = "fill" | "clear";

/**
 * 右侧 3D 栏下半部分的「编辑地形」设置。
 *
 * 方块列表 = 内置常用 + 自己添加的（localStorage 持久化）。
 * 不扫存档：扫 region 找方块会把 UI 卡死。
 */
export default function TerrainEditPanel(props: {
  versionId: string;
  folderName: string;
  dimension: string;
  /** 选区（世界坐标，闭区间，已圆整）。 */
  selection: { x0: number; z0: number; x1: number; z1: number };
  /** 默认 Y 范围（选区最高地表）。 */
  defaultY: number;
  /** 方块贴图（按纯方块名索引）。 */
  textures: Record<string, BlockTexture>;
  /** 列表里出现的方块需要贴图时通知父组件去拉。 */
  onNeedTextures: (names: string[]) => void;
  /** 参数变化时回传「会被改到的体积」，让 3D 里做效果预览。 */
  onPreviewChange: (
    preview: {
      min: [number, number, number];
      max: [number, number, number];
      block: string;
    } | null,
  ) => void;
  onApplied: (stats: FillStats) => void;
}) {
  const {
    versionId,
    folderName,
    dimension,
    selection,
    defaultY,
    textures,
    onNeedTextures,
    onPreviewChange,
    onApplied,
  } = props;
  const toast = useToast();

  const [mode, setMode] = useState<FillMode>("fill");
  const [selected, setSelected] = useState(COMMON_BLOCKS[0]);
  const [search, setSearch] = useState("");
  const [y0, setY0] = useState("");
  const [y1, setY1] = useState("");
  const [running, setRunning] = useState(false);
  /** 自己添加的方块（持久化）。 */
  const [custom, setCustom] = useState<string[]>(() => loadCustomBlocks());
  /** 中文名映射（来自本地语言表，不扫存档）。 */
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [addOpen, setAddOpen] = useState(false);

  const width = Math.abs(selection.x1 - selection.x0) + 1;
  const depth = Math.abs(selection.z1 - selection.z0) + 1;

  // Y 默认范围跟着选区地表走。
  useEffect(() => {
    setY0(String(defaultY));
    setY1(String(defaultY + 16));
  }, [defaultY, selection.x0, selection.z0]);

  // 中文名：一次全量清单（后端有缓存，几十毫秒），不碰存档文件。
  useEffect(() => {
    let alive = true;
    loadCatalog().then((list) => {
      if (!alive) return;
      const map: Record<string, string> = {};
      // 名表以本地为准（和物品栏同一份），后端那条只当兜底
      for (const entry of list) map[entry.name] = itemLabelOf(entry.name, entry.label);
      setLabels(map);
    });
    return () => {
      alive = false;
    };
  }, []);

  // 参数一变就把「要改的体积」传给 3D：填充 = 目标方块色的半透明实体，
  // 铲除 = 红色半透明，等于提前看到改完大概什么样。
  useEffect(() => {
    const a = Number(y0);
    const b = Number(y1);
    if (y0.trim() === "" || y1.trim() === "" || !Number.isFinite(a) || !Number.isFinite(b)) {
      onPreviewChange(null);
      return;
    }
    onPreviewChange({
      min: [
        Math.min(selection.x0, selection.x1),
        Math.min(a, b),
        Math.min(selection.z0, selection.z1),
      ],
      max: [
        Math.max(selection.x0, selection.x1),
        Math.max(a, b),
        Math.max(selection.z0, selection.z1),
      ],
      block: mode === "clear" ? "minecraft:air" : `minecraft:${selected}`,
    });
  }, [y0, y1, mode, selected, selection, onPreviewChange]);

  // 面板卸载（收起编辑）时把预览清掉。
  useEffect(() => () => onPreviewChange(null), [onPreviewChange]);

  /** 列表 = 内置常用 + 自定义（去重）。 */
  const allBlocks = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const name of [...COMMON_BLOCKS, ...custom]) {
      if (seen.has(name)) continue;
      seen.add(name);
      list.push(name);
    }
    return list;
  }, [custom]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return allBlocks;
    return allBlocks.filter((name) => {
      const label = labels[name] ?? "";
      return name.toLowerCase().includes(q) || label.toLowerCase().includes(q);
    });
  }, [allBlocks, search, labels]);

  const existingSet = useMemo(() => new Set(allBlocks), [allBlocks]);

  // 列表要显示图标，缺的让父组件去拉贴图。
  useEffect(() => {
    if (filtered.length === 0) return;
    onNeedTextures(filtered);
  }, [filtered, onNeedTextures]);

  const addBlock = (name: string) => {
    setCustom((prev) => {
      if (prev.includes(name) || COMMON_BLOCKS.includes(name)) return prev;
      const next = [...prev, name];
      saveCustomBlocks(next);
      return next;
    });
    setSelected(name);
    setAddOpen(false);
  };

  const removeBlock = (name: string) => {
    setCustom((prev) => {
      const next = prev.filter((item) => item !== name);
      saveCustomBlocks(next);
      return next;
    });
    if (selected === name) setSelected(COMMON_BLOCKS[0]);
  };

  const submit = async () => {
    const a = Number(y0);
    const b = Number(y1);
    if (!Number.isFinite(a) || !Number.isFinite(b)) {
      toast("Y 只能填数字", "error");
      return;
    }
    setRunning(true);
    try {
      const stats = await invoke<FillStats>("save_edit_fill", {
        versionId,
        folderName,
        dimension,
        min: [
          Math.min(selection.x0, selection.x1),
          Math.min(a, b),
          Math.min(selection.z0, selection.z1),
        ],
        max: [
          Math.max(selection.x0, selection.x1),
          Math.max(a, b),
          Math.max(selection.z0, selection.z1),
        ],
        block: mode === "clear" ? "minecraft:air" : `minecraft:${selected}`,
      });
      onApplied(stats);
    } catch (err: unknown) {
      toast(toAppError(err, "批量编辑失败").message, "error");
    } finally {
      setRunning(false);
    }
  };

  return (
    <Box
      sx={{
        position: "absolute",
        left: 8,
        right: 8,
        bottom: 8,
        zIndex: 2,
        flexShrink: 0,
        borderRadius: 1,
        border: "1px solid",
        borderColor: "divider",
        bgcolor: (t) => t.palette.surface.paper,
        backdropFilter: (t) => t.palette.surface.filter,
        px: 1.5,
        py: 1.25,
        display: "flex",
        flexDirection: "column",
        gap: 1,
        maxHeight: "62%",
        overflow: "auto",
      }}
    >
      <Box sx={{ display: "flex", alignItems: "baseline", gap: 1 }}>
        <Typography sx={{ fontSize: 12.5, fontWeight: 600 }}>编辑地形</Typography>
        <Typography sx={{ fontSize: 11.5, color: "text.secondary" }}>
          {width} × {depth} 格
        </Typography>
      </Box>

      <PillTabs
        items={[
          { value: "fill", label: "填充" },
          { value: "clear", label: "铲除" },
        ]}
        value={mode}
        onChange={(next) => setMode(next as FillMode)}
      />

      {mode === "fill" && (
        <>
          <TextField
            size="small"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={`搜索（当前 ${labels[selected] ?? selected}）`}
            sx={{
              "& .MuiInputBase-root": { height: 30 },
              "& .MuiInputBase-input": { fontSize: 12.5 },
            }}
            slotProps={{ htmlInput: { "aria-label": "搜索常用方块" } }}
          />
          <Box
            sx={{
              height: 188,
              overflow: "auto",
              border: "1px solid",
              borderColor: "divider",
              p: 0.5,
            }}
          >
            {filtered.length === 0 ? (
              <Typography sx={{ fontSize: 11.5, color: "text.secondary", p: 1 }}>
                没有匹配的方块，点下面「添加方块」
              </Typography>
            ) : (
              <Box
                sx={{
                  display: "grid",
                  gridTemplateColumns: "repeat(auto-fill, minmax(64px, 1fr))",
                  gap: 0.5,
                }}
              >
                {filtered.map((name) => {
                  const tex = textures[name];
                  const isCustom = custom.includes(name);
                  const active = name === selected;
                  return (
                    <Box
                      key={name}
                      onClick={() => setSelected(name)}
                      title={labels[name] ?? name}
                      sx={{
                        position: "relative",
                        display: "flex",
                        flexDirection: "column",
                        alignItems: "center",
                        gap: 0.25,
                        py: 0.6,
                        px: 0.25,
                        borderRadius: 0.75,
                        cursor: "pointer",
                        userSelect: "none",
                        bgcolor: (t) =>
                          active ? alpha(t.palette.primary.main, 0.18) : "transparent",
                        "&:hover": {
                          bgcolor: (t) =>
                            active
                              ? alpha(t.palette.primary.main, 0.24)
                              : alpha(t.palette.text.primary, 0.06),
                        },
                        // hover 时才露出删除按钮
                        "&:hover .xcl-remove": { opacity: 1 },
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
                          color: active ? "text.primary" : "text.secondary",
                        }}
                        noWrap
                      >
                        {labels[name] ?? name}
                      </Typography>
                      {isCustom && (
                        <IconButton
                          size="small"
                          aria-label={`移除 ${name}`}
                          onClick={(event) => {
                            event.stopPropagation();
                            removeBlock(name);
                          }}
                          sx={{
                            position: "absolute",
                            top: -5,
                            right: -5,
                            p: 0.1,
                            opacity: 0,
                            transition: "opacity 120ms ease",
                            bgcolor: (t) => t.palette.surface.paper,
                            boxShadow: 1,
                            "& .MuiSvgIcon-root": { fontSize: 11 },
                          }}
                          className="xcl-remove"
                        >
                          <CloseIcon />
                        </IconButton>
                      )}
                    </Box>
                  );
                })}
              </Box>
            )}
          </Box>
          <Button
            size="small"
            variant="outlined"
            startIcon={<AddIcon sx={{ fontSize: 15 }} />}
            onClick={() => setAddOpen(true)}
            sx={{ alignSelf: "flex-start" }}
          >
            添加方块
          </Button>
        </>
      )}

      <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
        <Typography sx={{ fontSize: 11.5, color: "text.secondary", flexShrink: 0 }}>
          Y 范围
        </Typography>
        <NumberStepper
          value={y0}
          onChange={setY0}
          onStep={(delta) =>
            setY0((cur) => {
              const n = Number(cur);
              return String((Number.isFinite(n) ? n : 0) + delta);
            })
          }
          label="起始 Y"
        />
        <Typography sx={{ fontSize: 11.5, color: "text.secondary" }}>到</Typography>
        <NumberStepper
          value={y1}
          onChange={setY1}
          onStep={(delta) =>
            setY1((cur) => {
              const n = Number(cur);
              return String((Number.isFinite(n) ? n : 0) + delta);
            })
          }
          label="结束 Y"
        />
      </Box>

      <Button variant="contained" fullWidth onClick={submit} loading={running}>
        {mode === "clear" ? "铲除这片区域" : `填充成${labels[selected] ?? selected}`}
      </Button>

      <AddBlockDialog
        open={addOpen}
        existing={existingSet}
        textures={textures}
        onNeedTextures={onNeedTextures}
        onPick={addBlock}
        onClose={() => setAddOpen(false)}
      />
    </Box>
  );
}

/** 数字 + −/+：单击 ±1，按住连续走，Shift 每步 16。 */
function NumberStepper(props: {
  value: string;
  /** 输入框直接改。 */
  onChange: (next: string) => void;
  /** 按钮走一步（delta 已含 Shift 倍率），调用方必须用函数式 set 累加。 */
  onStep: (delta: number) => void;
  label: string;
}) {
  const { value, onChange, onStep, label } = props;
  return (
    <Box sx={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
      <HoldButton
        step={-1}
        onStep={onStep}
        label={`${label} -1（按住连续减，Shift 每步 16）`}
        sx={{ p: 0.25 }}
      >
        <RemoveIcon sx={{ fontSize: 16 }} />
      </HoldButton>
      <TextField
        size="small"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        sx={{
          width: 60,
          "& .MuiInputBase-root": { height: 26 },
          "& .MuiInputBase-input": {
            fontSize: 12,
            py: 0,
            px: 0.75,
            textAlign: "center",
            fontVariantNumeric: "tabular-nums",
          },
        }}
        slotProps={{ htmlInput: { inputMode: "numeric", "aria-label": label } }}
      />
      <HoldButton
        step={1}
        onStep={onStep}
        label={`${label} +1（按住连续加，Shift 每步 16）`}
        sx={{ p: 0.25 }}
      >
        <AddIcon sx={{ fontSize: 16 }} />
      </HoldButton>
    </Box>
  );
}
