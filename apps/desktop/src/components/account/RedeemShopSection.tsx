import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Box,
  Button,
  ButtonBase,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogTitle,
  FormControl,
  MenuItem,
  Select,
  Stack,
  TextField,
  Typography,
  alpha,
} from "@mui/material";
import { invoke } from "@tauri-apps/api/core";
import StorefrontOutlined from "@mui/icons-material/StorefrontOutlined";
import Inventory2Outlined from "@mui/icons-material/Inventory2Outlined";
import { apiGet, invalidate, peek, peekAge } from "../../lib/api";
import type {
  AccountProfile,
  AppError,
  CatalogItem,
  DeliveryServer,
  PointsOverview,
  RedeemResult,
  RenameResult,
  SendItemResult,
  VaultItem,
} from "../../lib/types";
import { toAppError } from "../../lib/types";
import { mcTextureUrls } from "../../lib/mcIcon";
import { TYPE } from "../../type";
import { playEnter } from "../../motion/pageMotion";
import PageTransition from "../../motion/PageTransition";
import SettingGroup from "../settings/SettingGroup";
import Loading from "../Loading";
import ErrorState from "../ErrorState";
import { useToast } from "../Toast";
import PointsBalance from "./PointsBalance";

/**
 * 兑换商店 + 我的仓库。
 *
 * 官网那套 `/api/points/*` 已全部下线（410），xcld 是唯一权威：
 * 目录、余额、背包、发货、改名都走 `/v1/points/*`。
 *
 * 「买」和「用」放在同一个分区两档，而不是拆成两个侧栏项：
 * 买完切一档就能用，不用回侧栏；仓库也不是商品分类，不该和「道具 / 游戏物品」并列。
 */

const OVERVIEW_CMD = "connect_account_points_overview";
const CATALOG_CMD = "connect_account_points_catalog";
const VAULT_CMD = "connect_account_points_vault";
const SERVERS_CMD = "connect_account_points_delivery_servers";
const TASKS_CMD = "connect_account_points_tasks";

/** 会变宽变窄的数字统一等宽。 */
const NUM = { fontVariantNumeric: "tabular-nums" } as const;

/** 与服务端 `nameShape` 一致：账号名就是玩家名。 */
const NAME_RE = /^[A-Za-z0-9_]{3,16}$/;

const CARD_SX = {
  border: "1px solid",
  borderColor: "divider",
  borderRadius: 1,
  bgcolor: "surface.paper",
  p: 1.5,
  display: "flex",
  flexDirection: "column",
  gap: 1,
  minWidth: 0,
} as const;

type TabKey = "shop" | "vault";

export default function RedeemShopSection(props: { onSignedOut?: () => void }) {
  const { onSignedOut } = props;
  const [tab, setTab] = useState<TabKey>("shop");
  /** 两份数据都还在有效期内才先出内容；任意一份过期就转圈重来。 */
  const cached = useRef({
    overview: peek<PointsOverview>(OVERVIEW_CMD) ?? null,
    catalog: peek<CatalogItem[]>(CATALOG_CMD) ?? null,
    fresh:
      (peekAge(OVERVIEW_CMD) ?? Number.POSITIVE_INFINITY) < 30_000 &&
      (peekAge(CATALOG_CMD) ?? Number.POSITIVE_INFINITY) < 5 * 60_000,
  });
  const [overview, setOverview] = useState<PointsOverview | null>(
    cached.current.fresh ? cached.current.overview : null,
  );
  const [catalog, setCatalog] = useState<CatalogItem[] | null>(
    cached.current.fresh ? cached.current.catalog : null,
  );
  const [vault, setVault] = useState<VaultItem[] | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [loading, setLoading] = useState(!cached.current.fresh);
  const [busy, setBusy] = useState(false);

  const [redeemTarget, setRedeemTarget] = useState<CatalogItem | null>(null);
  const [sendTarget, setSendTarget] = useState<VaultItem | null>(null);
  const [renameOpen, setRenameOpen] = useState(false);

  const inFlight = useRef(false);
  const vaultInFlight = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const entered = useRef(false);
  const toast = useToast();

  const loadBase = useCallback(async (force = false) => {
    if (inFlight.current) return;
    inFlight.current = true;
    // 缓存过期 / 主动刷新：直接转圈重拉，不挂进度条
    const fresh =
      !force &&
      (peekAge(OVERVIEW_CMD) ?? Number.POSITIVE_INFINITY) < 30_000 &&
      (peekAge(CATALOG_CMD) ?? Number.POSITIVE_INFINITY) < 5 * 60_000;
    if (!fresh) {
      setLoading(true);
      entered.current = false;
    }
    try {
      const [nextOverview, nextCatalog] = await Promise.all([
        apiGet<PointsOverview>(OVERVIEW_CMD, {}, { ttlMs: 30_000, force }),
        apiGet<CatalogItem[]>(CATALOG_CMD, {}, { ttlMs: 5 * 60_000, force }),
      ]);
      setOverview(nextOverview);
      setCatalog(nextCatalog);
      setError(null);
    } catch (err) {
      setError(toAppError(err, "读取兑换商店失败"));
    } finally {
      setLoading(false);
      inFlight.current = false;
    }
  }, []);

  const loadVault = useCallback(async (force = false) => {
    if (vaultInFlight.current) return;
    vaultInFlight.current = true;
    try {
      const next = await apiGet<VaultItem[]>(VAULT_CMD, {}, { ttlMs: 15_000, force });
      setVault(next);
    } catch (err) {
      setError(toAppError(err, "读取仓库失败"));
    } finally {
      vaultInFlight.current = false;
    }
  }, []);

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  // 仓库按需加载：不点这一档就不发请求
  useEffect(() => {
    if (tab === "vault") void loadVault();
  }, [tab, loadVault]);

  /** 错误重试要把当前这一档的请求一起重发，否则在仓库档点重试只会重拉商店。 */
  const retry = useCallback(() => {
    void loadBase(true);
    if (tab === "vault") void loadVault(true);
  }, [loadBase, loadVault, tab]);

  // 数据到达后补一次块入场（外层扫不到后挂载的卡片）；重新转圈后 entered 已归零会再播
  useLayoutEffect(() => {
    if (loading || !overview || !catalog || entered.current) return;
    entered.current = true;
    if (rootRef.current) playEnter(rootRef.current);
  }, [loading, overview, catalog]);

  /** 兑完/发完统一失效：余额和背包在别的分区也显示，两边不能打架。 */
  const invalidateAll = useCallback(() => {
    invalidate(OVERVIEW_CMD);
    invalidate(VAULT_CMD);
    invalidate(TASKS_CMD);
  }, []);

  const redeem = useCallback(async () => {
    if (!redeemTarget) return;
    const target = redeemTarget;
    setRedeemTarget(null);
    setBusy(true);
    try {
      const result = await invoke<RedeemResult>("connect_account_points_redeem", {
        item: target.key,
      });
      toast(result.message, "success");
      setOverview((prev) =>
        prev
          ? {
              ...prev,
              points: result.points,
              // 改名卡买完要立刻能用：只重拉余额的话，改名弹窗会以为一张都没有
              renameCards: prev.renameCards + (target.key === "rename_card" ? 1 : 0),
            }
          : prev,
      );
      invalidateAll();
      void loadVault(true);
    } catch (err) {
      toast(toAppError(err, "兑换失败").message, "error");
    } finally {
      setBusy(false);
    }
  }, [redeemTarget, toast, invalidateAll, loadVault]);

  // 缓存过期 / 刷新时直接摊转圈：占满内容区居中，和其它页面的整块加载一致
  if (loading) {
    return (
      <Box sx={{ flex: 1, minHeight: 0, display: "grid", placeItems: "center" }}>
        <Loading />
      </Box>
    );
  }
  if (!overview || !catalog) {
    return <ErrorState variant="banner" error={error} onRetry={retry} />;
  }

  const groups = [
    { key: "tool" as const, label: "道具", note: "站内直接使用，例如改名卡" },
    { key: "item" as const, label: "游戏物品", note: "兑换后到「我的仓库」选服务器发送到角色背包" },
  ];

  return (
    <Box
      ref={rootRef}
      sx={{
        display: "flex",
        flexDirection: "column",
        gap: 1.5,
        flexShrink: 0,
      }}
    >
      {error && <ErrorState variant="banner" error={error} onRetry={retry} />}

      <ShopTabs value={tab} onChange={setTab} />

      <PointsBalance points={overview.points} totalEarned={overview.totalEarned} />

      {/*
        切档要重新挂载并播入场：和联机页大厅 / 我的房间同一套。
        `initial={false}` 是必须的 —— 外层分区已经播过一次，内层再播就是同一批元素动两遍。
      */}
      <PageTransition
        pageKey={tab}
        initial={false}
        render={(key) => (
          <Box sx={{ display: "flex", flexDirection: "column", gap: 1.5, minHeight: 0 }}>
            {key === "shop" ? (
              groups.map((group) => {
                const items = catalog.filter((item) => item.type === group.key);
                if (items.length === 0) return null;
                return (
                  <SettingGroup key={group.key} title={group.label} desc={group.note}>
                    <Box
                      sx={{
                        px: 2,
                        py: 1.5,
                        display: "grid",
                        gap: 1.5,
                        gridTemplateColumns: {
                          xs: "1fr",
                          sm: "repeat(auto-fill, minmax(240px, 1fr))",
                        },
                      }}
                    >
                      {items.map((item) => (
                        <ShopCard
                          key={item.key}
                          item={item}
                          points={overview.points}
                          busy={busy}
                          onRedeem={() => setRedeemTarget(item)}
                        />
                      ))}
                    </Box>
                  </SettingGroup>
                );
              })
            ) : (
              <VaultPane
                items={vault}
                busy={busy}
                onUseRename={() => setRenameOpen(true)}
                onSend={(item) => setSendTarget(item)}
              />
            )}
          </Box>
        )}
      />

      <RedeemDialog
        item={redeemTarget}
        busy={busy}
        onCancel={() => setRedeemTarget(null)}
        onConfirm={() => void redeem()}
      />

      <SendDialog
        item={sendTarget}
        busy={busy}
        onCancel={() => setSendTarget(null)}
        onSent={() => {
          setSendTarget(null);
          // 发货不动余额，只失效缓存并刷新背包；不重拉商店（那会把整页转圈）
          invalidateAll();
          void loadVault(true);
        }}
      />

      <RenameDialog
        open={renameOpen}
        cards={overview.renameCards}
        busy={busy}
        setBusy={setBusy}
        onClose={() => setRenameOpen(false)}
        onRenamed={() => {
          setRenameOpen(false);
          onSignedOut?.();
        }}
      />
    </Box>
  );
}

/**
 * 商店顶部的大分段切换。
 *
 * 比通用的胶囊 Tab 高一档（48px，含 4px 内衬，按钮 40px）：这一页只有两档。
 * 形状是胶囊：外层和里面的按钮都走 999，曲度一致，不能一个 16 一个 999。
 * 选中态只铺主色，不描边、不加滑动指示器 —— 两档切换用不着。
 */
function ShopTabs(props: { value: TabKey; onChange: (next: TabKey) => void }) {
  const items = [
    { key: "shop" as const, label: "商店", icon: <StorefrontOutlined sx={{ fontSize: 20 }} /> },
    { key: "vault" as const, label: "我的仓库", icon: <Inventory2Outlined sx={{ fontSize: 20 }} /> },
  ];
  return (
    <Box
      sx={{
        display: "flex",
        gap: 0.5,
        p: 0.5,
        height: 48,
        flexShrink: 0,
        borderRadius: 999,
        bgcolor: (t) => alpha(t.palette.text.primary, 0.06 * t.palette.surface.opacity),
        backdropFilter: (t) => t.palette.surface.filter,
      }}
    >
      {items.map((item) => {
        const active = item.key === props.value;
        return (
          <ButtonBase
            key={item.key}
            onClick={() => props.onChange(item.key)}
            sx={{
              flex: 1,
              height: "100%",
              borderRadius: 999,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 0.75,
              bgcolor: active ? "primary.main" : "transparent",
              color: active ? "primary.contrastText" : "text.secondary",
              ...TYPE.body,
              fontWeight: active ? 700 : 500,
            }}
          >
            {item.icon}
            {item.label}
          </ButtonBase>
        );
      })}
    </Box>
  );
}

/** 商店里的一张商品卡。 */
function ShopCard(props: {
  item: CatalogItem;
  points: number;
  busy: boolean;
  onRedeem: () => void;
}) {
  const { item, points, busy, onRedeem } = props;
  const affordable = points >= item.cost;
  return (
    <Box sx={CARD_SX}>
      <Stack direction="row" spacing={1.25} sx={{ alignItems: "center", minWidth: 0 }}>
        <IconTile path={item.icon} alt={item.name} />
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Typography sx={{ ...TYPE.body, fontWeight: 600 }} noWrap title={item.name}>
            {item.name}
          </Typography>
          <Typography sx={{ ...TYPE.sub, ...NUM, color: "text.secondary" }}>
            {item.cost} 积分
            {!affordable ? `（还差 ${item.cost - points}）` : ""}
          </Typography>
        </Box>
      </Stack>
      <Typography sx={{ ...TYPE.sub, color: "text.secondary", flex: 1 }}>{item.desc}</Typography>
      <Button
        fullWidth
        size="small"
        variant="contained"
        disabled={!affordable || busy}
        onClick={onRedeem}
      >
        {affordable ? "立即兑换" : "积分不足"}
      </Button>
    </Box>
  );
}

/** 仓库：两组卡片，未使用的给操作。 */
function VaultPane(props: {
  items: VaultItem[] | null;
  busy: boolean;
  onUseRename: () => void;
  onSend: (item: VaultItem) => void;
}) {
  const { items, busy, onUseRename, onSend } = props;
  /** 发货目标只存了 id，服名要问一次接口；拿不到就退化成 id。 */
  const [servers, setServers] = useState<DeliveryServer[]>([]);
  useEffect(() => {
    void apiGet<DeliveryServer[]>(SERVERS_CMD, {}, { ttlMs: 5 * 60_000 })
      .then(setServers)
      .catch(() => setServers([]));
  }, []);
  const serverName = useMemo(() => {
    const map = new Map(servers.map((server) => [server.id, server.name]));
    return (id: string) => map.get(id) ?? id;
  }, [servers]);

  /** 仓库是转圈换来的内容：数据到了补一次入场（切档时 PageTransition 已播过，靠去重兜住）。 */
  const rootRef = useRef<HTMLDivElement>(null);
  const entered = useRef(false);
  useLayoutEffect(() => {
    if (items == null || entered.current) return;
    entered.current = true;
    if (rootRef.current) playEnter(rootRef.current);
  }, [items]);

  if (items == null) {
    return (
      <Box sx={{ py: 5, display: "grid", placeItems: "center" }}>
        <Loading />
      </Box>
    );
  }

  const groups = [
    { key: "tool" as const, label: "道具" },
    { key: "item" as const, label: "游戏物品" },
  ];

  return (
    <Box
      ref={rootRef}
      sx={{ display: "flex", flexDirection: "column", gap: 1.5, flexShrink: 0 }}
    >
      {groups.map((group) => {
        const groupItems = items.filter((item) => item.itemType === group.key);
        return (
          <SettingGroup key={group.key} title={group.label}>
            <Box
              sx={{
                px: 2,
                py: 1.5,
                display: "grid",
                gap: 1.5,
                gridTemplateColumns: { xs: "1fr", sm: "repeat(auto-fill, minmax(240px, 1fr))" },
              }}
            >
              {groupItems.length === 0 ? (
                <Typography
                  sx={{ ...TYPE.sub, color: "text.secondary", py: 2, gridColumn: "1 / -1" }}
                >
                  这里还空着，去商店换一件吧
                </Typography>
              ) : (
                groupItems.map((item) => (
                  <VaultCard
                    key={item.id}
                    item={item}
                    busy={busy}
                    serverName={item.serverId ? serverName(item.serverId) : ""}
                    onUseRename={onUseRename}
                    onSend={() => onSend(item)}
                  />
                ))
              )}
            </Box>
          </SettingGroup>
        );
      })}
    </Box>
  );
}

/**
 * 仓库卡片的发货状态。
 *
 * 状态来自 `inventory.ref_id → bridge_commands.status`：
 * pending 已下单没下发、issued 已随上报发出等插件执行、done 插件回执成功、failed 重试满次数失败。
 * `issued` 不能算成功 —— 插件还没回执，物品可能还在路上。
 */
function vaultStatus(item: VaultItem): { label: string; tone: "success" | "error" | "warning" } | null {
  if (item.itemType === "tool") {
    return item.usedAt > 0 ? { label: "已使用", tone: "success" } : null;
  }
  if (item.usedAt <= 0) return null;
  switch (item.refStatus) {
    case "pending":
      return { label: "待发送", tone: "warning" };
    case "issued":
      return { label: "发送中", tone: "warning" };
    case "done":
      return { label: "发送成功", tone: "success" };
    case "failed":
      return { label: "发送失败", tone: "error" };
    default:
      // 迁移前的老物品没有指令记录，只能知道它用掉了
      return { label: "已使用", tone: "success" };
  }
}

function VaultCard(props: {
  item: VaultItem;
  busy: boolean;
  serverName: string;
  onUseRename: () => void;
  onSend: () => void;
}) {
  const { item, busy, serverName, onUseRename, onSend } = props;
  const used = item.usedAt > 0;
  const status = vaultStatus(item);
  const isTool = item.itemType === "tool";
  const isRenameCard = item.item === "rename_card";
  return (
    <Box sx={CARD_SX}>
      <Stack direction="row" spacing={1.25} sx={{ alignItems: "center", minWidth: 0 }}>
        <IconTile path={item.icon} alt={item.name} />
        <Box sx={{ minWidth: 0, flex: 1 }}>
          <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", minWidth: 0 }}>
            <Typography sx={{ ...TYPE.body, fontWeight: 600 }} noWrap title={item.name}>
              {item.name}
            </Typography>
            {status && (
              <Chip
                size="small"
                variant="outlined"
                label={status.label}
                sx={{
                  height: 18,
                  flexShrink: 0,
                  bgcolor: (t) => alpha(t.palette[status.tone].main, 0.12),
                }}
              />
            )}
          </Stack>
          <Typography sx={{ ...TYPE.sub, color: "text.secondary" }} noWrap title={item.desc}>
            {serverName ? `发送至 ${serverName}` : item.desc}
          </Typography>
        </Box>
      </Stack>

      <Box sx={{ flex: 1 }} />

      {isTool ? (
        isRenameCard ? (
          <Button
            fullWidth
            size="small"
            variant="contained"
            disabled={used || busy}
            onClick={onUseRename}
          >
            {used ? "已使用" : "使用改名卡"}
          </Button>
        ) : (
          <Button fullWidth size="small" variant="outlined" disabled>
            暂无可执行操作
          </Button>
        )
      ) : (
        <Button
          fullWidth
          size="small"
          variant="contained"
          disabled={used || busy}
          onClick={onSend}
        >
          {used ? "已发送" : "发送到服务器"}
        </Button>
      )}
    </Box>
  );
}

/** 40×40 的图标格子：MC 纹理走 CDN，失败降级成首字。 */
function IconTile(props: { path?: string; alt: string }) {
  const urls = mcTextureUrls(props.path);
  const [index, setIndex] = useState(0);
  const failed = urls.length === 0 || index >= urls.length;
  return (
    <Box
      sx={{
        width: 40,
        height: 40,
        flexShrink: 0,
        borderRadius: 1,
        display: "grid",
        placeItems: "center",
        bgcolor: (t) => alpha(t.palette.primary.main, 0.08),
        overflow: "hidden",
      }}
    >
      {failed ? (
        <Typography sx={{ ...TYPE.body, fontWeight: 700, color: "text.secondary" }}>
          {props.alt.slice(0, 1)}
        </Typography>
      ) : (
        <Box
          component="img"
          src={urls[index]}
          alt={props.alt}
          onError={() => setIndex((value) => value + 1)}
          sx={{ width: 28, height: 28, imageRendering: "pixelated" }}
        />
      )}
    </Box>
  );
}

/** 兑换确认。 */
function RedeemDialog(props: {
  item: CatalogItem | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const { item, busy, onCancel, onConfirm } = props;
  return (
    <Dialog open={!!item} onClose={busy ? undefined : onCancel} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ fontSize: 16, fontWeight: 700, pb: 1 }}>兑换确认</DialogTitle>
      <DialogContent sx={{ pt: "12px !important" }}>
        <Typography sx={{ ...TYPE.body, color: "text.secondary" }}>
          {item
            ? `消耗 ${item.cost} 积分兑换「${item.name}」？${
                item.type === "item"
                  ? "兑换后需到「我的仓库」选择服务器发送到角色背包。"
                  : ""
              }兑换后不可退回。`
            : ""}
        </Typography>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2, pt: 1 }}>
        <Button onClick={onCancel} disabled={busy}>
          取消
        </Button>
        <Button variant="contained" disabled={busy} onClick={onConfirm}>
          兑换
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** 发货：选一个已接入本站鉴权的服。 */
function SendDialog(props: {
  item: VaultItem | null;
  busy: boolean;
  onCancel: () => void;
  onSent: () => void;
}) {
  const { item, busy, onCancel, onSent } = props;
  const [servers, setServers] = useState<DeliveryServer[] | null>(null);
  const [serverId, setServerId] = useState("");
  const [sending, setSending] = useState(false);
  const toast = useToast();

  useEffect(() => {
    if (!item) return;
    setServerId("");
    setServers(null);
    void apiGet<DeliveryServer[]>(SERVERS_CMD, {}, { ttlMs: 5 * 60_000 })
      .then((list) => {
        setServers(list);
        if (list.length === 1) setServerId(list[0].id);
      })
      .catch(() => setServers([]));
  }, [item]);

  const confirm = useCallback(async () => {
    if (!item || !serverId) return;
    setSending(true);
    try {
      const result = await invoke<SendItemResult>("connect_account_points_send_item", {
        itemId: item.id,
        serverId,
      });
      toast(result.message, "success");
      onSent();
    } catch (err) {
      toast(toAppError(err, "发送失败").message, "error");
    } finally {
      setSending(false);
    }
  }, [item, serverId, toast, onSent]);

  const disabled = servers == null || servers.length === 0;

  return (
    <Dialog open={!!item} onClose={sending ? undefined : onCancel} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ fontSize: 16, fontWeight: 700, pb: 1 }}>发送游戏物品</DialogTitle>
      <DialogContent sx={{ pt: "12px !important" }}>
        <Stack spacing={1.5} sx={{ pt: 0.5 }}>
          <Typography sx={{ ...TYPE.sub, color: "text.secondary" }}>
            {item ? `将「${item.name}」发送到所选服务器，玩家上线后自动发放。` : ""}
          </Typography>
          <FormControl fullWidth size="small" disabled={sending || disabled}>
            <Select
              value={serverId}
              displayEmpty
              onChange={(event) => setServerId(event.target.value as string)}
            >
              {servers == null && <MenuItem value="">读取服务器…</MenuItem>}
              {servers != null && servers.length === 0 && (
                <MenuItem value="">暂无可接收的服务器</MenuItem>
              )}
              {(servers ?? []).map((server) => (
                <MenuItem key={server.id} value={server.id}>
                  {server.name}
                </MenuItem>
              ))}
            </Select>
          </FormControl>
        </Stack>
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 2, pt: 1 }}>
        <Button onClick={onCancel} disabled={sending}>
          取消
        </Button>
        <Button
          variant="contained"
          disabled={sending || !serverId || busy}
          onClick={() => void confirm()}
        >
          发送
        </Button>
      </DialogActions>
    </Dialog>
  );
}

/** 改名：输入新名字 → 服务端改名并作废全部登录态。 */
function RenameDialog(props: {
  open: boolean;
  cards: number;
  busy: boolean;
  setBusy: (value: boolean) => void;
  onClose: () => void;
  onRenamed: () => void;
}) {
  const { open, cards, busy, setBusy, onClose, onRenamed } = props;
  const [profile, setProfile] = useState<AccountProfile | null>(null);
  const [name, setName] = useState("");
  const [error, setError] = useState<AppError | null>(null);
  const toast = useToast();

  useEffect(() => {
    if (!open) return;
    setName("");
    setError(null);
    void invoke<AccountProfile>("connect_account_profile")
      .then(setProfile)
      .catch(() => setProfile(null));
  }, [open]);

  const shapeOk = NAME_RE.test(name);
  const same = profile != null && name === profile.username;
  const canSubmit = shapeOk && !same && cards > 0 && !busy;

  const submit = useCallback(async () => {
    if (!profile || !canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      const result = await invoke<RenameResult>("connect_account_points_rename", {
        profileId: profile.uuid,
        newName: name,
      });
      toast(result.message, "success");
      // 服务端已作废全部会话，本地跟着退出，界面回到登录卡
      await invoke("connect_account_logout").catch(() => undefined);
      onRenamed();
    } catch (err) {
      setError(toAppError(err, "改名失败"));
    } finally {
      setBusy(false);
    }
  }, [profile, canSubmit, name, toast, setBusy, onRenamed]);

  return (
    <Dialog open={open} onClose={busy ? undefined : onClose} maxWidth="sm" fullWidth>
      <DialogTitle sx={{ fontSize: 16, fontWeight: 700, pb: 1 }}>使用改名卡</DialogTitle>
      <DialogContent sx={{ pt: "12px !important" }}>
        <Stack spacing={1.5} sx={{ pt: 0.5 }}>
          <Typography sx={{ ...TYPE.sub, color: "text.secondary" }}>
            当前名字：{profile?.username ?? "—"}；持有改名卡 {cards} 张。改名后所有登录状态立即失效，需要用新名字重新登录。
          </Typography>
          <TextField
            label="新名字"
            size="small"
            fullWidth
            value={name}
            disabled={busy}
            error={(name.length > 0 && !shapeOk) || same}
            helperText={
              same
                ? "新名字和当前名字相同"
                : "3-16 位字母、数字或下划线"
            }
            onChange={(event) => setName(event.target.value.trim())}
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
          消耗一张改名卡
        </Button>
      </DialogActions>
    </Dialog>
  );
}
