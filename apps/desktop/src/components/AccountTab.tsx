import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Avatar,
  Box,
  Button,
  Chip,
  CircularProgress,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Stack,
  Tooltip,
  Typography,
  alpha,
} from "@mui/material";
import { invoke } from "@tauri-apps/api/core";
import AccountCircleOutlined from "@mui/icons-material/AccountCircleOutlined";
import PaletteOutlined from "@mui/icons-material/PaletteOutlined";
import EmojiEventsOutlined from "@mui/icons-material/EmojiEventsOutlined";
import StorefrontOutlined from "@mui/icons-material/StorefrontOutlined";
import RefreshIcon from "@mui/icons-material/Refresh";
import LogoutIcon from "@mui/icons-material/Logout";
import PhotoCameraOutlined from "@mui/icons-material/PhotoCameraOutlined";
import LockOutlined from "@mui/icons-material/LockOutlined";
import type {
  AccountAppearance,
  AccountProfile,
  AppError,
  ServerStatsData,
} from "../lib/types";
import { toAppError } from "../lib/types";
import { formatDateTime } from "../lib/format";
import { PANEL_SURFACE_SX } from "../lib/surfaces";
import PageTransition from "../motion/PageTransition";
import { playEnter } from "../motion/pageMotion";
import ConnectLoginDialog, {
  type ConnectAccount,
  type ConnectAuthMode,
} from "./ConnectLoginDialog";
import PlayerStatsPanel, { InventoryBrowser } from "./account/PlayerStatsPanel";
import AppearanceSection from "./account/AppearanceSection";
import PointsTasksSection from "./account/PointsTasksSection";
import RedeemShopSection from "./account/RedeemShopSection";
import { compressAvatar } from "../lib/imageCompress";
import ChangePasswordDialog from "./account/ChangePasswordDialog";
import ErrorState from "./ErrorState";
import Loading from "./Loading";
import SettingGroup from "./settings/SettingGroup";
import LoginCard from "./LoginCard";
import { useToast } from "./Toast";

/**
 * 账号页只管 XCL 账号：登录态、账号资料、外观。
 *
 * 游戏账号（离线 / 微软 / 第三方）不在这里——它们仍然归启动页侧栏的
 * 「管理账号」，两边不要混。未登录时和联机页一样只摆一张登录卡，
 * 侧边栏与其它内容一概不出现。
 *
 * 「积分任务」已接上（签到 / 每日任务 / 积分明细，规则与官网任务中心一致）；
 * 「兑换仓库」还没做，等下一轮 —— 目录与价格以 xcld 的 `/v1/points/catalog` 为准。
 */
const SECTIONS = [
  { key: "info", label: "账号信息", icon: AccountCircleOutlined },
  { key: "appearance", label: "外观管理", icon: PaletteOutlined },
  { key: "points", label: "积分任务", icon: EmojiEventsOutlined },
  { key: "shop", label: "兑换商店", icon: StorefrontOutlined },
] as const;

type SectionKey = (typeof SECTIONS)[number]["key"];

function stamp(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return "—";
  return formatDateTime(new Date(seconds * 1000).toISOString());
}

/** 账号资料里的一块信息：标签在上、值在下，浅底 + 统一 16px 圆角。 */
function InfoTile({
  label,
  value,
  mono = false,
  wide = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
  wide?: boolean;
}) {
  return (
    <Box
      sx={{
        gridColumn: wide ? "1 / -1" : "auto",
        minWidth: 0,
        px: 1.25,
        py: 1,
        borderRadius: 1,
        bgcolor: (t) => alpha(t.palette.text.primary, 0.04 * t.palette.surface.opacity),
      }}
    >
      <Typography sx={{ fontSize: 10.5, color: "text.secondary", mb: 0.25, display: "block" }}>
        {label}
      </Typography>
      <Tooltip title={value} arrow placement="top">
        <Typography
          sx={{
            fontSize: 12.5,
            fontWeight: 600,
            wordBreak: "break-all",
            fontFamily: mono ? "ui-monospace, Menlo, monospace" : undefined,
          }}
        >
          {value}
        </Typography>
      </Tooltip>
    </Box>
  );
}

export default function AccountTab() {
  const [account, setAccount] = useState<ConnectAccount | null>(null);
  const [accountLoaded, setAccountLoaded] = useState(false);
  const [authMode, setAuthMode] = useState<ConnectAuthMode | null>(null);
  const [section, setSection] = useState<SectionKey>("info");
  const [profile, setProfile] = useState<AccountProfile | null>(null);
  const [profileError, setProfileError] = useState<AppError | null>(null);
  const [profileReady, setProfileReady] = useState(false);
  const [serverStats, setServerStats] = useState<ServerStatsData | null>(null);
  const [serverStatsError, setServerStatsError] = useState<AppError | null>(null);
  const [serverStatsReady, setServerStatsReady] = useState(false);
  const [appearance, setAppearance] = useState<AccountAppearance | null>(null);
  const [appearanceError, setAppearanceError] = useState<AppError | null>(null);
  const [appearanceReady, setAppearanceReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [avatarBusy, setAvatarBusy] = useState(false);
  const toast = useToast();

  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const shownLayout = useRef<string | null>(null);
  const profileEntered = useRef(false);

  const loadAccount = useCallback(async () => {
    try {
      const view = await invoke<ConnectAccount>("connect_account_state");
      setAccount(view);
      // 本地文件说「登录着」不代表服务端还认：和联机页一样主动问一次。
      if (view.signedIn) {
        void invoke<ConnectAccount>("connect_account_check")
          .then(setAccount)
          .catch(() => undefined);
      }
    } catch {
      setAccount(null);
    } finally {
      setAccountLoaded(true);
    }
  }, []);

  useEffect(() => {
    void loadAccount();
  }, [loadAccount]);

  const loadProfile = useCallback(async () => {
    setProfileError(null);
    setProfileReady(false);
    try {
      setProfile(await invoke<AccountProfile>("connect_account_profile"));
    } catch (err) {
      setProfile(null);
      setProfileError(toAppError(err, "读取账号资料失败"));
    } finally {
      setProfileReady(true);
    }
  }, []);

  const loadAppearance = useCallback(async () => {
    setAppearanceError(null);
    setAppearanceReady(false);
    try {
      setAppearance(await invoke<AccountAppearance>("connect_account_appearance"));
    } catch (err) {
      setAppearance(null);
      setAppearanceError(toAppError(err, "读取外观失败"));
    } finally {
      setAppearanceReady(true);
    }
  }, []);

  const loadServerStats = useCallback(async () => {
    setServerStatsError(null);
    setServerStatsReady(false);
    try {
      setServerStats(await invoke<ServerStatsData>("connect_account_server_stats"));
    } catch (err) {
      setServerStats(null);
      setServerStatsError(toAppError(err, "读取游戏服数据失败"));
    } finally {
      setServerStatsReady(true);
    }
  }, []);

  useEffect(() => {
    if (!account?.signedIn) {
      setProfile(null);
      setProfileError(null);
      setProfileReady(false);
      setServerStats(null);
      setServerStatsError(null);
      setServerStatsReady(false);
      setAppearance(null);
      setAppearanceError(null);
      setAppearanceReady(false);
      profileEntered.current = false;
      return;
    }
    void loadProfile();
    void loadServerStats();
    void loadAppearance();
  }, [account?.signedIn, loadProfile, loadServerStats, loadAppearance]);

  const layout = !accountLoaded ? "loading" : !account?.signedIn ? "login" : "ready";
  useLayoutEffect(() => {
    if (layout === "loading" || shownLayout.current === layout) return;
    shownLayout.current = layout;
    if (rootRef.current) playEnter(rootRef.current);
  }, [layout]);

  // 资料是异步到的：外层入场早就播完了，这里补一次。
  useLayoutEffect(() => {
    if (!profileReady || profileEntered.current) return;
    profileEntered.current = true;
    if (contentRef.current) playEnter(contentRef.current);
  }, [profileReady]);

  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const fresh = await invoke<ConnectAccount>("connect_account_check");
      setAccount(fresh);
      if (fresh.signedIn) {
        await Promise.all([loadProfile(), loadServerStats(), loadAppearance()]);
      }
      toast("登录状态已刷新", "success");
    } catch (err) {
      toast(toAppError(err, "刷新登录状态失败").message, "error");
    } finally {
      setBusy(false);
    }
  }, [loadProfile, loadServerStats, loadAppearance, toast]);

  /** 点头像换图：系统选择框 → 上传 → 刷新资料与外观。 */
  /** 头像先在本地压到 256 长边并重编码 WebP，再按字节上传。 */
  const uploadAvatar = useCallback(
    async (file: File) => {
      setAvatarBusy(true);
      try {
        const bytes = await compressAvatar(file);
        await invoke("connect_account_upload_avatar_bytes", {
          bytes: Array.from(bytes),
        });
        toast("头像已更新", "success");
        await Promise.all([loadProfile(), loadAppearance()]);
      } catch (err) {
        toast(toAppError(err, "上传头像失败").message, "error");
      } finally {
        setAvatarBusy(false);
      }
    },
    [loadProfile, loadAppearance, toast],
  );

  const logout = useCallback(async () => {
    setBusy(true);
    try {
      await invoke("connect_account_logout");
      await loadAccount();
      toast("已退出 XCL 账号", "success");
    } catch (err) {
      toast(toAppError(err, "退出登录失败").message, "error");
    } finally {
      setBusy(false);
    }
  }, [loadAccount, toast]);

  if (layout === "loading") {
    return (
      <Box ref={rootRef} sx={{ flex: 1, display: "grid", placeItems: "center" }}>
        <Loading />
      </Box>
    );
  }

  // 未登录：和联机页同一套挡脸卡，侧边栏与其它功能都不渲染。
  if (layout === "login") {
    return (
      <Box
        ref={rootRef}
        sx={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          scrollbarGutter: "stable",
          p: 2,
          display: "flex",
          flexDirection: "column",
          gap: 1.5,
          "& > *": { flexShrink: 0 },
        }}
      >
        <LoginCard
          onLogin={() => setAuthMode("login")}
          onRegister={() => setAuthMode("register")}
        />

        <ConnectLoginDialog
          open={authMode !== null}
          initialMode={authMode ?? "login"}
          onClose={() => setAuthMode(null)}
          onSignedIn={(view) => {
            setAccount(view);
            setAuthMode(null);
          }}
        />
      </Box>
    );
  }

  return (
    <Box ref={rootRef} sx={{ flex: 1, minHeight: 0, display: "flex" }}>
      {/* 左侧分类：和下载页 / 设置页同一套骨架 */}
      <Box
        sx={{
          width: 188,
          flexShrink: 0,
          borderRight: "1px solid",
          borderColor: "divider",
          ...PANEL_SURFACE_SX,
          overflow: "auto",
          py: 1.5,
          px: 1,
        }}
      >
        <List disablePadding data-page-stagger="left">
          {SECTIONS.map((item) => {
            const active = section === item.key;
            return (
              <ListItemButton
                key={item.key}
                selected={active}
                onClick={() => setSection(item.key)}
                sx={{
                  borderRadius: 1,
                  height: 34,
                  px: 1.25,
                  mb: 0.5,
                  bgcolor: "transparent",
                  "& .MuiListItemIcon-root": {
                    minWidth: 26,
                    color: "text.secondary",
                  },
                  "&.Mui-selected": {
                    bgcolor: "primary.main",
                    color: "primary.contrastText",
                    "&:hover": { bgcolor: "primary.main" },
                    "& .MuiListItemIcon-root": { color: "primary.contrastText" },
                    "& .MuiListItemText-primary": { fontWeight: 600 },
                  },
                  "&:hover": { bgcolor: "action.hover" },
                }}
              >
                <ListItemIcon>
                  <item.icon sx={{ fontSize: 18 }} />
                </ListItemIcon>
                <ListItemText
                  primary={item.label}
                  slotProps={{
                    primary: {
                      sx: { fontSize: 13.5, fontWeight: active ? 600 : 400 },
                    },
                  }}
                />
              </ListItemButton>
            );
          })}
        </List>
      </Box>

      {/* 右侧：滚动容器不标记动画，卡片自己按块落下 */}
      <Box
        ref={contentRef}
        sx={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          p: 2,
        }}
      >
        {!profileReady ? (
          <Box sx={{ flex: 1, display: "grid", placeItems: "center" }}>
            <Loading />
          </Box>
        ) : (
          <PageTransition
            pageKey={section}
            initial={false}
            render={(key) => (
              <Box
                sx={{
                  flex: 1,
                  minHeight: 0,
                  overflow: "auto",
                  scrollbarGutter: "stable",
                  display: "flex",
                  flexDirection: "column",
                  gap: 1.5,
                  pr: 0.5,
                  pb: 1,
                  "& > *": { flexShrink: 0 },
                }}
              >
                {key === "info" ? (
                  <AccountInfoSection
                    profile={profile}
                    account={account}
                    appearance={appearance}
                    serverStats={serverStats}
                    serverStatsError={serverStatsError}
                    serverStatsReady={serverStatsReady}
                    onReloadStats={() => void loadServerStats()}
                    onAvatarUpload={uploadAvatar}
                    avatarBusy={avatarBusy}
                    error={profileError}
                    busy={busy}
                    onRefresh={() => void refresh()}
                    onLogout={() => void logout()}
                  />
                ) : key === "points" ? (
                  <PointsTasksSection onGoShop={() => setSection("shop")} />
                ) : key === "shop" ? (
                  <RedeemShopSection onSignedOut={() => void loadAccount()} />
                ) : (
                  <AppearanceSection
                    appearance={appearance}
                    ready={appearanceReady}
                    error={appearanceError}
                    onChanged={() => {
                      void loadProfile();
                      void loadAppearance();
                    }}
                  />
                )}
              </Box>
            )}
          />
        )}
      </Box>
    </Box>
  );
}

/** 第一块：账号信息。只显示 XCL 身份，不碰游戏账号。 */
function AccountInfoSection(props: {
  profile: AccountProfile | null;
  account: ConnectAccount | null;
  appearance: AccountAppearance | null;
  serverStats: ServerStatsData | null;
  serverStatsError: AppError | null;
  serverStatsReady: boolean;
  onReloadStats: () => void;
  onAvatarUpload: (file: File) => void;
  avatarBusy: boolean;
  error: AppError | null;
  busy: boolean;
  onRefresh: () => void;
  onLogout: () => void;
}) {
  const {
    profile,
    account,
    appearance,
    serverStats,
    serverStatsError,
    serverStatsReady,
    onReloadStats,
    onAvatarUpload,
    avatarBusy,
    error,
    busy,
    onRefresh,
    onLogout,
  } = props;
  // 账号资料一律以服务器（`/v1/auth/me`）为准；本地那份只是登录缓存，
  // 只在会话判断（signedIn / expiresAt）上使用，不在这里兜底显示。
  const name = profile?.username || "—";
  const initial = name.slice(0, 1).toUpperCase();
  const [pwdOpen, setPwdOpen] = useState(false);
  const avatarFileRef = useRef<HTMLInputElement>(null);

  return (
    <>
      <SettingGroup title="账号资料">
        <Box sx={{ px: 2, py: 2 }}>
          <Stack direction="row" spacing={2} sx={{ alignItems: "center", mb: 1.75 }}>
            {/* 头像：悬停盖一层相机图标，告诉玩家这里可以点着换。 */}
            <Box
              sx={{
                position: "relative",
                width: 56,
                height: 56,
                flexShrink: 0,
                "&:hover .xcl-avatar-mask": { opacity: 1 },
              }}
            >
              <input
                ref={avatarFileRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = "";
                  if (file) onAvatarUpload(file);
                }}
              />
              <Tooltip title="点击更换头像">
                <Avatar
                  variant="rounded"
                  src={appearance?.avatarUrl || undefined}
                  onClick={() => avatarFileRef.current?.click()}
                  sx={{
                    width: "100%",
                    height: "100%",
                    borderRadius: 1,
                  bgcolor: (t) => alpha(t.palette.primary.main, 0.18),
                  color: "primary.contrastText",
                  fontSize: 22,
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                {initial}
              </Avatar>
              </Tooltip>
              <Box
                className="xcl-avatar-mask"
                sx={{
                  position: "absolute",
                  inset: 0,
                  borderRadius: 1,
                  display: "grid",
                  placeItems: "center",
                  bgcolor: (t) => alpha(t.palette.common.black, 0.45),
                  color: "#fff",
                  opacity: 0,
                  transition: "opacity 160ms ease",
                  pointerEvents: "none",
                }}
              >
                <PhotoCameraOutlined sx={{ fontSize: 20 }} />
              </Box>
              {/* 上传中：压一层深色 + 小转圈，明确「正在处理」 */}
              {avatarBusy && (
                <Box
                  sx={{
                    position: "absolute",
                    inset: 0,
                    borderRadius: 1,
                    display: "grid",
                    placeItems: "center",
                    bgcolor: (t) => alpha(t.palette.common.black, 0.55),
                    color: "#fff",
                    zIndex: 1,
                  }}
                >
                  <CircularProgress size={18} color="inherit" />
                </Box>
              )}
            </Box>
            <Box sx={{ minWidth: 0, flex: 1 }}>
              <Stack direction="row" spacing={1} sx={{ alignItems: "center" }}>
                <Typography sx={{ fontSize: 17, fontWeight: 700 }} noWrap>
                  {name}
                </Typography>
                <Chip
                  size="small"
                  label="XCL 账号"
                  sx={{ fontSize: 10.5, height: 20, flexShrink: 0 }}
                />
              </Stack>
              <Typography sx={{ fontSize: 12.5, color: "text.secondary", mt: 0.25 }} noWrap>
                {profile?.email || "未填写邮箱"}
              </Typography>
              <Typography sx={{ fontSize: 11.5, color: "text.secondary", mt: 0.25 }}>
                注册于 {stamp(profile?.createdAt)}
              </Typography>
            </Box>
          </Stack>

          <Box sx={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 1 }}>
            <InfoTile wide mono label="UUID" value={profile?.uuid || "—"} />
            <InfoTile label="账号 ID" value={profile ? String(profile.id) : "—"} />
            <InfoTile label="上次登录" value={stamp(profile?.lastLoginAt)} />
          </Box>
        </Box>
      </SettingGroup>

      <SettingGroup title="登录与会话">
        <Box sx={{ px: 2, py: 2 }}>
          <InfoTile wide label="会话到期" value={stamp(account?.expiresAt)} />
          <Stack direction="row" spacing={1} sx={{ mt: 1.5, flexWrap: "wrap", gap: 1 }}>
            <Button
              size="small"
              variant="outlined"
              startIcon={<LockOutlined sx={{ fontSize: 16 }} />}
              disabled={busy}
              onClick={() => setPwdOpen(true)}
            >
              修改密码
            </Button>
            <Button
              size="small"
              variant="outlined"
              startIcon={<RefreshIcon sx={{ fontSize: 16 }} />}
              disabled={busy}
              onClick={onRefresh}
            >
              刷新登录状态
            </Button>
            <Button
              size="small"
              variant="outlined"
              color="error"
              startIcon={<LogoutIcon sx={{ fontSize: 16 }} />}
              disabled={busy}
              onClick={onLogout}
            >
              退出登录
            </Button>
          </Stack>
        </Box>
      </SettingGroup>

      <ServerStatsSection
        ready={serverStatsReady}
        data={serverStats}
        error={serverStatsError}
        onReload={onReloadStats}
      />

      {error && <ErrorState variant="banner" error={error} />}

      <ChangePasswordDialog open={pwdOpen} onClose={() => setPwdOpen(false)} />
    </>
  );
}

/** 服务器数据：加载/错误/空态 + 官网同款分组卡片面板。 */
function ServerStatsSection({
  ready,
  data,
  error,
  onReload,
}: {
  ready: boolean;
  data: ServerStatsData | null;
  error: AppError | null;
  onReload: () => void;
}) {
  // 加载中：先不摆卡片，只放一个小圈摊在页面背景上 —— 这块数据不大，
  // 用整页那个大加载环会显得这一屏卡住了；卡片只在有真实数据时出现。
  if (!ready) {
    return (
      <Box sx={{ py: 3, display: "grid", placeItems: "center" }}>
        <CircularProgress size={18} />
      </Box>
    );
  }

  // 拉取失败：同样不套卡片，统一交给 ErrorState（UI.md §12，账号页用 banner 档）。
  if (error) {
    return <ErrorState variant="banner" error={error} onRetry={onReload} />;
  }

  const hasAny = data && Object.keys(data.stats).some((k) => k !== "total");
  if (!hasAny) {
    return (
      <SettingGroup title="服务器数据">
        <Box sx={{ px: 2, py: 1.5 }}>
          <Typography sx={{ fontSize: 12, color: "text.secondary", lineHeight: 1.7 }}>
            暂无服务器数据。装上游戏服插件并进入服务器后，这里会自动出现统计。
          </Typography>
        </Box>
      </SettingGroup>
    );
  }

  // 背包按服务器各自一份；total 不带背包，只有单服上报过才出这张卡。
  const hasInventory = Object.entries(data!.stats).some(
    ([id, st]) =>
      id !== "total" && ((st.inventory?.length ?? 0) > 0 || (st.enderChest?.length ?? 0) > 0),
  );

  return (
    <>
      <SettingGroup title="服务器数据">
        <Box sx={{ px: 2, py: 1.5 }}>
          <PlayerStatsPanel stats={data!.stats} servers={data!.servers} />
        </Box>
      </SettingGroup>

      {hasInventory && (
        <SettingGroup title="背包">
          <Box sx={{ px: 2, py: 1.5 }}>
            <InventoryBrowser stats={data!.stats} servers={data!.servers} />
          </Box>
        </SettingGroup>
      )}
    </>
  );
}
