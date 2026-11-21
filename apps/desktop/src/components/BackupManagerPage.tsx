import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Box,
  Button,
  CircularProgress,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  IconButton,
  LinearProgress,
  MenuItem,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import DeleteOutlineOutlinedIcon from "@mui/icons-material/DeleteOutlined";
import FolderOpenOutlinedIcon from "@mui/icons-material/FolderOpenOutlined";
import HistoryOutlinedIcon from "@mui/icons-material/HistoryOutlined";
import RestoreOutlinedIcon from "@mui/icons-material/RestoreOutlined";
import TuneOutlinedIcon from "@mui/icons-material/Tune";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { formatDateTime } from "../lib/format";
import { useRegisterNestedPage } from "../lib/nestedNav";
import { useScrollRestore } from "../lib/useScrollRestore";
import {
  toAppError,
  type AppError,
  type BackupProgress,
  type BackupResult,
  type BackupScope,
  type BackupSettings,
  type RestoreResult,
  type SaveBackupView,
  type SaveListView,
  type SaveView,
} from "../lib/types";
import { playEnter } from "../motion/pageMotion";
import PageTransition from "../motion/PageTransition";
import ErrorState from "./ErrorState";
import Loading from "./Loading";
import MiniLabel from "./MiniLabel";
import PillTabs from "./PillTabs";
import {
  ActionRow,
  DangerRow,
  NumberRow,
  SelectRow,
  SwitchRow,
} from "./settings/controls";
import SettingGroup from "./settings/SettingGroup";
import { useToast } from "./Toast";

const SCOPE_ITEMS: { value: BackupScope; label: string }[] = [
  { value: "full", label: "整个存档" },
  { value: "map", label: "仅地图" },
];

const TIMED_OPTIONS = [
  { value: 0, label: "关闭" },
  { value: 30, label: "30 分钟" },
  { value: 60, label: "1 小时" },
  { value: 180, label: "3 小时" },
  { value: 360, label: "6 小时" },
  { value: 720, label: "12 小时" },
  { value: 1440, label: "24 小时" },
];

function scopeLabel(scope: BackupScope): string {
  return SCOPE_ITEMS.find((item) => item.value === scope)?.label ?? "备份";
}

function reasonLabel(reason: SaveBackupView["reason"]): string {
  switch (reason) {
    case "manual":
      return "手动备份";
    case "paste":
      return "自动备份 · 贴蓝图";
    case "terrain":
      return "自动备份 · 地形编辑";
    case "restore":
      return "恢复前备份";
    case "timed":
      return "定时备份";
    case "exit":
      return "退出游戏备份";
    case "catchUp":
      return "补备份";
  }
}

function reasonTag(reason: SaveBackupView["reason"]): string {
  switch (reason) {
    case "manual":
      return "手动";
    case "paste":
      return "贴蓝图";
    case "terrain":
      return "地形编辑";
    case "restore":
      return "恢复前";
    case "timed":
      return "定时";
    case "exit":
      return "退出游戏";
    case "catchUp":
      return "补备份";
  }
}

function formatTime(ms: number): string {
  return formatDateTime(new Date(ms).toISOString());
}

/**
 * 存档备份（整页子页）：列表 + 备份设置。
 *
 * 只列事实：世界、类型、时间；不做份数 / 占用这类汇总。
 * 列表进设置走内层 PageTransition（initial=false），和「存档详情 → 地图」同一条路。
 */
export default function BackupManagerPage(props: { versionId: string }) {
  const { versionId } = props;
  const toast = useToast();

  const [view, setView] = useState<"list" | "settings">("list");
  const [backups, setBackups] = useState<SaveBackupView[] | null>(null);
  const [settings, setSettings] = useState<BackupSettings | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [query, setQuery] = useState("");
  const [worlds, setWorlds] = useState<SaveView[]>([]);
  const [running, setRunning] = useState(false);

  const [createOpen, setCreateOpen] = useState(false);
  const [createFolder, setCreateFolder] = useState("");
  const [createScope, setCreateScope] = useState<BackupScope>("full");
  const [note, setNote] = useState("");
  const [creating, setCreating] = useState(false);
  const [createProgress, setCreateProgress] = useState<{
    doneBytes: number;
    totalBytes: number;
  } | null>(null);

  const [restoreTarget, setRestoreTarget] = useState<SaveBackupView | null>(null);
  const [restoring, setRestoring] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<SaveBackupView | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);

  const settingsSeq = useRef(0);
  const listRef = useRef<HTMLDivElement>(null);
  const listEnterPlayed = useRef(false);
  const {
    ref: scrollRef,
    save: saveScroll,
    restore: restoreScroll,
  } = useScrollRestore(`backups:${versionId}`);
  const attachScroll = useCallback(
    (node: HTMLDivElement | null) => {
      scrollRef.current = node;
      if (node) restoreScroll();
    },
    [restoreScroll, scrollRef],
  );

  const load = useCallback(async () => {
    try {
      const [list, nextSettings] = await Promise.all([
        invoke<SaveBackupView[]>("save_backup_list", { versionId }),
        invoke<BackupSettings>("save_backup_settings_get", { versionId }),
      ]);
      setBackups(list);
      setSettings(nextSettings);
      setError(null);
    } catch (err: unknown) {
      setError(toAppError(err, "读取备份失败"));
    } finally {
      setLoaded(true);
    }
  }, [versionId]);

  const loadWorlds = useCallback(async () => {
    try {
      const list = await invoke<SaveListView>("save_list", { versionId });
      setWorlds(list.items);
      setRunning(list.running);
    } catch {
      // 存档列表读不到不影响看备份；创建按钮会因为没世界而禁用。
    }
  }, [versionId]);

  useEffect(() => {
    setBackups(null);
    setSettings(null);
    setError(null);
    setLoaded(false);
    setQuery("");
    setWorlds([]);
    setRunning(false);
    setView("list");
    setCreateProgress(null);
    listEnterPlayed.current = false;
    void load();
    void loadWorlds();
  }, [load, loadWorlds]);

  // 列表数据回来时补一次入场：只动卡片，工具栏和页面容器不动。
  useEffect(() => {
    if (!loaded || !backups || listEnterPlayed.current) return;
    const root = listRef.current;
    if (!root) return;
    listEnterPlayed.current = true;
    playEnter(root);
  }, [backups, loaded]);

  useRegisterNestedPage(
    view === "settings" ? `备份设置 · ${versionId}` : null,
    () => setView("list"),
  );

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!backups) return [];
    if (!needle) return backups;
    return backups.filter((item) => {
      const text = [
        item.saveName,
        item.saveFolder,
        item.note,
        reasonLabel(item.reason),
        scopeLabel(item.scope),
        formatTime(item.createdAtMs),
      ]
        .join(" ")
        .toLowerCase();
      return text.includes(needle);
    });
  }, [backups, query]);

  const openCreate = useCallback(() => {
    setCreateFolder(worlds[0]?.folderName ?? "");
    setCreateScope(settings?.defaultScope ?? "full");
    setNote("");
    setCreateOpen(true);
  }, [settings?.defaultScope, worlds]);

  const create = useCallback(async () => {
    if (!createFolder || creating) return;
    setCreating(true);
    setCreateProgress({ doneBytes: 0, totalBytes: 0 });
    const jobId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const unlisten = await listen<BackupProgress>("backup://progress", (event) => {
      if (event.payload.jobId !== jobId) return;
      setCreateProgress({
        doneBytes: event.payload.doneBytes,
        totalBytes: event.payload.totalBytes,
      });
    }).catch(() => null);
    try {
      await invoke<BackupResult>("save_backup_create", {
        versionId,
        folderName: createFolder,
        scope: createScope,
        note,
        jobId,
      });
      setCreateOpen(false);
      toast("已创建备份", "success");
      await load();
      await loadWorlds();
    } catch (err: unknown) {
      toast(toAppError(err, "创建备份失败").message, "error");
    } finally {
      unlisten?.();
      setCreateProgress(null);
      setCreating(false);
    }
  }, [createFolder, createScope, creating, load, loadWorlds, note, toast, versionId]);

  const restore = useCallback(async () => {
    if (!restoreTarget || restoring) return;
    setRestoring(true);
    try {
      await invoke<RestoreResult>("save_backup_restore", {
        versionId,
        folderName: restoreTarget.saveFolder,
        backupId: restoreTarget.id,
      });
      setRestoreTarget(null);
      toast("已恢复", "success");
      await load();
    } catch (err: unknown) {
      toast(toAppError(err, "恢复备份失败").message, "error");
    } finally {
      setRestoring(false);
    }
  }, [load, restoreTarget, restoring, toast, versionId]);

  const remove = useCallback(async () => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await invoke("save_backup_delete", {
        versionId,
        folderName: deleteTarget.saveFolder,
        backupId: deleteTarget.id,
      });
      setDeleteTarget(null);
      toast("已删除", "success");
      await load();
    } catch (err: unknown) {
      toast(toAppError(err, "删除备份失败").message, "error");
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget, deleting, load, toast, versionId]);

  const openDir = useCallback(
    (folderName?: string) => {
      invoke("save_backup_open_dir", {
        versionId,
        folderName: folderName ?? null,
      }).catch((err: unknown) => {
        toast(toAppError(err, "打开备份目录失败").message, "error");
      });
    },
    [toast, versionId],
  );

  const patchSettings = useCallback(
    async (patch: Partial<BackupSettings>) => {
      if (!settings) return;
      const next = { ...settings, ...patch };
      setSettings(next);
      const seq = ++settingsSeq.current;
      try {
        const saved = await invoke<BackupSettings>("save_backup_settings_set", {
          versionId,
          settings: next,
        });
        if (seq === settingsSeq.current) setSettings(saved);
      } catch (err: unknown) {
        if (seq === settingsSeq.current) {
          toast(toAppError(err, "保存备份设置失败").message, "error");
          setSettings(settings);
        }
      }
    },
    [settings, toast, versionId],
  );

  const prune = useCallback(async () => {
    try {
      await invoke("save_backup_prune", { versionId });
      toast("已清理自动备份", "success");
      await load();
    } catch (err: unknown) {
      toast(toAppError(err, "清理自动备份失败").message, "error");
    }
  }, [load, toast, versionId]);

  const clearAll = useCallback(async () => {
    try {
      await invoke("save_backup_clear", { versionId });
      setConfirmClear(false);
      toast("已清空备份", "success");
      await load();
    } catch (err: unknown) {
      toast(toAppError(err, "清空备份失败").message, "error");
    }
  }, [load, toast, versionId]);

  if (!loaded) {
    return (
      <Box sx={{ flex: 1, minHeight: 0, display: "grid", placeItems: "center" }}>
        <Loading />
      </Box>
    );
  }

  if (error && !backups) {
    return (
      <Box sx={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", p: 2 }}>
        <ErrorState
          variant="page"
          error={error}
          onRetry={() => {
            setLoaded(false);
            setError(null);
            void load();
          }}
        />
      </Box>
    );
  }

  const list = (
    <Box
      sx={{
        flex: 1,
        minHeight: 0,
        display: "flex",
        flexDirection: "column",
        gap: 1.5,
        p: 2,
      }}
    >
      <Stack
        direction="row"
        sx={{ alignItems: "center", gap: 1, flexWrap: "nowrap", flexShrink: 0 }}
      >
        <Button
          size="small"
          variant="contained"
          startIcon={<AddIcon sx={{ fontSize: 16 }} />}
          disabled={running || creating || worlds.length === 0}
          onClick={openCreate}
          sx={{ height: 40, flexShrink: 0 }}
        >
          创建备份
        </Button>
        <TextField
          size="small"
          label="搜索备份"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          sx={{
            flex: 1,
            minWidth: 0,
            "& .MuiInputBase-root": { height: 40 },
            "& .MuiInputBase-input": { fontSize: 13 },
            "& .MuiInputLabel-root": { fontSize: 13 },
          }}
        />
        <Button
          size="small"
          variant="outlined"
          startIcon={<TuneOutlinedIcon sx={{ fontSize: 16 }} />}
          onClick={() => {
            saveScroll();
            setView("settings");
          }}
          sx={{ height: 40, flexShrink: 0 }}
        >
          备份设置
        </Button>
      </Stack>

      {running && (
        <Box>
          <ErrorState
            variant="inline"
            severity="warning"
            title="游戏正在运行"
            message="先关闭游戏，再创建或恢复备份。"
          />
        </Box>
      )}

      <Box
        ref={attachScroll}
        sx={{
          flex: 1,
          minHeight: 0,
          overflow: "auto",
          scrollbarGutter: "stable",
          pb: 0.5,
        }}
      >
        {visible.length === 0 ? (
          <Typography sx={{ fontSize: 11.5, color: "text.secondary", p: 1.5 }}>
            {worlds.length === 0
              ? "这个版本还没有存档。"
              : query.trim()
                ? "没有匹配的备份。"
                : "还没有备份。在应用蓝图或编辑地形前会自动备份，也可以点左上角创建。"}
          </Typography>
        ) : (
          <Stack ref={listRef} data-page-stagger spacing={1}>
            {visible.map((item) => (
              <BackupRow
                key={item.id}
                item={item}
                running={running}
                onRestore={setRestoreTarget}
                onDelete={setDeleteTarget}
                onOpenDir={(folder) => openDir(folder)}
              />
            ))}
          </Stack>
        )}
      </Box>
    </Box>
  );

  const settingsView = (
    <Box
      sx={{
        flex: 1,
        minHeight: 0,
        overflow: "auto",
        scrollbarGutter: "stable",
        display: "flex",
        flexDirection: "column",
        gap: 1.5,
        p: 2,
        pr: 0.5,
        pb: 1,
        // 列方向里卡片默认会被压扁到容器高度，必须禁止收缩，不然内容被截断、滚不到下面。
        "& > *": { flexShrink: 0 },
      }}
    >
      <SettingGroup title="自动备份">
        <SwitchRow
          title="写入前自动备份"
          checked={settings?.autoEnabled ?? true}
          onChange={(next) => void patchSettings({ autoEnabled: next })}
        />
        <SwitchRow
          title="退出游戏后备份"
          checked={settings?.backupOnExit ?? false}
          onChange={(next) => void patchSettings({ backupOnExit: next })}
        />
        <SelectRow
          title="定时备份"
          desc="到点时游戏在跑，会等退出后补上。"
          value={settings?.timedMinutes ?? 0}
          options={TIMED_OPTIONS}
          onChange={(next) => void patchSettings({ timedMinutes: next })}
        />
        <NumberRow
          title="每个世界保留自动备份"
          unit="份"
          min={1}
          max={100}
          value={settings?.keepAuto ?? 10}
          onChange={(next) => void patchSettings({ keepAuto: next })}
        />
        <SwitchRow
          title="恢复前再备份一次"
          checked={settings?.backupBeforeRestore ?? true}
          onChange={(next) => void patchSettings({ backupBeforeRestore: next })}
        />
      </SettingGroup>

      <SettingGroup title="备份内容">
        <SelectRow
          title="默认范围"
          desc="手动、定时和退出备份用这个；写入前只备份改到的区域。"
          value={settings?.defaultScope ?? "full"}
          options={SCOPE_ITEMS}
          onChange={(next) => void patchSettings({ defaultScope: next })}
        />
      </SettingGroup>

      <SettingGroup title="存储">
        <ActionRow title="备份目录">
          <Button
            size="small"
            variant="outlined"
            startIcon={<FolderOpenOutlinedIcon sx={{ fontSize: 16 }} />}
            onClick={() => openDir()}
          >
            打开
          </Button>
        </ActionRow>
        <ActionRow title="清理自动备份">
          <Button size="small" variant="outlined" onClick={() => void prune()}>
            清理
          </Button>
        </ActionRow>
        <DangerRow
          title="清空此版本全部备份"
          desc="手动备份也会一起删掉。"
          label="清空"
          confirmLabel="确认清空"
          confirming={confirmClear}
          onAction={() => {
            if (!confirmClear) {
              setConfirmClear(true);
              window.setTimeout(() => setConfirmClear(false), 4000);
            } else {
              void clearAll();
            }
          }}
        />
      </SettingGroup>
    </Box>
  );

  return (
    <>
      <PageTransition
        pageKey={view}
        initial={false}
        render={(key) => (key === "settings" ? settingsView : list)}
      />

      <Dialog
        open={createOpen}
        onClose={() => {
          if (!creating) setCreateOpen(false);
        }}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle sx={{ fontSize: 16, fontWeight: 700 }}>创建备份</DialogTitle>
        <DialogContent>
          <Box sx={{ height: 4, mb: 1.5 }}>
            {creating && (
              <LinearProgress
                variant="determinate"
                value={
                  createProgress && createProgress.totalBytes > 0
                    ? Math.min(
                        100,
                        (createProgress.doneBytes / createProgress.totalBytes) * 100,
                      )
                    : 0
                }
                sx={{ height: 2, borderRadius: 999 }}
              />
            )}
          </Box>
          <Stack spacing={1.5} sx={{ pt: 0.5 }}>
            <TextField
              select
              size="small"
              label="世界"
              value={createFolder}
              onChange={(event) => setCreateFolder(event.target.value)}
              disabled={creating || worlds.length === 0}
            >
              {worlds.map((world) => (
                <MenuItem key={world.folderName} value={world.folderName}>
                  {world.name}
                </MenuItem>
              ))}
            </TextField>
            <PillTabs items={SCOPE_ITEMS} value={createScope} onChange={setCreateScope} />
            <TextField
              size="small"
              label="备注（可选）"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              disabled={creating}
            />
          </Stack>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setCreateOpen(false)} disabled={creating}>
            取消
          </Button>
          <Button
            variant="contained"
            onClick={() => void create()}
            disabled={creating || !createFolder}
            sx={{ minWidth: 76 }}
          >
            {creating ? <ButtonSpinner /> : "创建"}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={restoreTarget !== null}
        onClose={() => {
          if (!restoring) setRestoreTarget(null);
        }}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle sx={{ fontSize: 16, fontWeight: 700 }}>恢复这个备份？</DialogTitle>
        <DialogContent>
          <DialogContentText sx={{ fontSize: 13 }}>
            {restoreTarget
              ? `${restoreTarget.saveName} · ${reasonLabel(restoreTarget.reason)} · ${formatTime(restoreTarget.createdAtMs)}。当前世界的对应文件会被覆盖。`
              : ""}
            {settings?.backupBeforeRestore ? "恢复前会再备份一次当前状态。" : ""}
          </DialogContentText>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setRestoreTarget(null)} disabled={restoring}>
            取消
          </Button>
          <Button
            variant="contained"
            onClick={() => void restore()}
            disabled={restoring}
            sx={{ minWidth: 76 }}
          >
            {restoring ? <ButtonSpinner /> : "恢复"}
          </Button>
        </DialogActions>
      </Dialog>

      <Dialog
        open={deleteTarget !== null}
        onClose={() => {
          if (!deleting) setDeleteTarget(null);
        }}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle sx={{ fontSize: 16, fontWeight: 700 }}>删除这个备份？</DialogTitle>
        <DialogContent>
          <DialogContentText sx={{ fontSize: 13 }}>
            只删除这份备份，不影响存档。
          </DialogContentText>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setDeleteTarget(null)} disabled={deleting}>
            取消
          </Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => void remove()}
            disabled={deleting}
            sx={{ minWidth: 76 }}
          >
            {deleting ? <ButtonSpinner /> : "删除"}
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}

function ButtonSpinner() {
  return <CircularProgress size={16} thickness={5} color="inherit" aria-label="处理中" />;
}

function BackupRow(props: {
  item: SaveBackupView;
  running: boolean;
  onRestore: (item: SaveBackupView) => void;
  onDelete: (item: SaveBackupView) => void;
  onOpenDir: (folderName: string) => void;
}) {
  const { item, running, onRestore, onDelete, onOpenDir } = props;
  const detail = [formatTime(item.createdAtMs), item.note].filter(Boolean).join(" · ");

  return (
    <Box
      sx={{
        width: "100%",
        height: 72,
        flexShrink: 0,
        minWidth: 0,
        overflow: "hidden",
        display: "flex",
        alignItems: "center",
        border: "1px solid",
        borderColor: "divider",
        borderRadius: 1,
        bgcolor: "surface.paper",
        backdropFilter: (t) => t.palette.surface.filter,
      }}
    >
      <Box
        sx={{
          flex: 1,
          minWidth: 0,
          height: "100%",
          display: "flex",
          alignItems: "center",
          gap: 1.5,
          pl: 1.5,
          pr: 1,
          overflow: "hidden",
        }}
      >
        <Box
          sx={{
            width: 40,
            height: 40,
            flexShrink: 0,
            borderRadius: 1,
            bgcolor: "action.hover",
            display: "grid",
            placeItems: "center",
          }}
        >
          <HistoryOutlinedIcon sx={{ fontSize: 21, color: "text.secondary" }} />
        </Box>

        <Box sx={{ flex: 1, minWidth: 0 }}>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", minWidth: 0 }}>
            <Typography noWrap sx={{ fontSize: 13.5, fontWeight: 600 }}>
              {item.saveName || item.saveFolder}
            </Typography>
            <MiniLabel>{reasonTag(item.reason)}</MiniLabel>
            <MiniLabel>{scopeLabel(item.scope)}</MiniLabel>
            {!item.saveExists && <MiniLabel tone="warning">存档已不存在</MiniLabel>}
          </Stack>
          <Typography noWrap sx={{ fontSize: 11.5, color: "text.secondary", mt: 0.25 }}>
            {detail}
          </Typography>
        </Box>
      </Box>

      <Stack
        direction="row"
        sx={{ alignItems: "center", gap: 0.25, pr: 1, flexShrink: 0 }}
      >
        <Tooltip title={item.saveExists ? "恢复此备份" : "存档已不存在"}>
          <span>
            <IconButton
              size="small"
              aria-label={`恢复 ${item.saveName} 的备份`}
              disabled={running || !item.saveExists}
              onClick={() => onRestore(item)}
            >
              <RestoreOutlinedIcon sx={{ fontSize: 18 }} />
            </IconButton>
          </span>
        </Tooltip>
        <Tooltip title="打开备份目录">
          <IconButton
            size="small"
            aria-label="打开备份目录"
            onClick={() => onOpenDir(item.saveFolder)}
          >
            <FolderOpenOutlinedIcon sx={{ fontSize: 17 }} />
          </IconButton>
        </Tooltip>
        <Tooltip title="删除备份">
          <IconButton
            size="small"
            aria-label="删除备份"
            onClick={() => onDelete(item)}
          >
            <DeleteOutlineOutlinedIcon sx={{ fontSize: 18 }} />
          </IconButton>
        </Tooltip>
      </Stack>
    </Box>
  );
}