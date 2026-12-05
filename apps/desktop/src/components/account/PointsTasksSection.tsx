import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Box, Button, Chip, Stack, Typography, alpha } from "@mui/material";
import { invoke } from "@tauri-apps/api/core";
import CheckCircleRounded from "@mui/icons-material/CheckCircleRounded";
import EmojiEventsOutlined from "@mui/icons-material/EmojiEventsOutlined";
import BrushOutlined from "@mui/icons-material/BrushOutlined";
import SportsEsportsOutlined from "@mui/icons-material/SportsEsportsOutlined";
import ScheduleOutlined from "@mui/icons-material/ScheduleOutlined";
import type { AppError, CheckinResult, PointsTasksData } from "../../lib/types";
import { toAppError } from "../../lib/types";
import { apiGet, invalidate, peek, peekAge } from "../../lib/api";
import { BUTTON_SX } from "../../lib/buttons";
import { CARD_MOTION, EASE } from "../../motion/tokens";
import { TYPE } from "../../type";
import { playEnter } from "../../motion/pageMotion";
import SettingGroup from "../settings/SettingGroup";
import PointsBalance from "./PointsBalance";
import Loading from "../Loading";
import ErrorState from "../ErrorState";
import { useToast } from "../Toast";

/**
 * 积分任务中心。
 *
 * 规则与文案跟官网任务中心一致（连签 7 格、每日任务、积分明细），
 * 但数值一个都不写死：周期、奖励、上限、时长换算全用 `/v1/points/tasks` 下发的。
 *
 * 这个接口带副作用（进页面时结算「每日在线」与「在线时长」），所以：
 * - 走统一缓存但 TTL 压到 30 秒：切分区来回不重复结算，签到后主动失效；
 * - 用 ref 挡住 StrictMode 的双次 effect，否则并发两次会把时长奖励发两遍。
 */

/** 缓存 30 秒：足够挡住「切分区 / 切页回来」的重复请求，又不会让签到后看到旧余额。 */
const TASKS_TTL_MS = 30_000;
const TASKS_COMMAND = "connect_account_points_tasks";
/** 商店页也读余额，签到后要一起失效。 */
const OVERVIEW_COMMAND = "connect_account_points_overview";

/** 流水类型 → 中文。不认识的类型原样显示，后端加新类型不用等客户端发版。 */
const LEDGER_LABEL: Record<string, string> = {
  checkin: "每日签到",
  streak_bonus: "连签奖励",
  public_texture: "公开皮肤 / 披风",
  online: "每日在线",
  playtime: "在线时长",
  admin_grant: "管理员调整",
  redeem: "兑换消耗",
};

/** 会变宽变窄的数字统一等宽，签到后余额从一位变两位时整行不横移。 */
const NUM = { fontVariantNumeric: "tabular-nums" } as const;

/** 流水时间：`MM-DD HH:mm`，与官网口径一致（只给最近 20 条，不需要年份）。 */
function shortTime(ms: number): string {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export default function PointsTasksSection(props: { onGoShop?: () => void }) {
  const { onGoShop } = props;
  /** 缓存还在有效期内才先出内容；过期就直接转圈重新拉，不拿旧数字糊一下。 */
  const cachedAtMount = useRef(peek<PointsTasksData>(TASKS_COMMAND) ?? null);
  const cachedFresh = useRef(
    cachedAtMount.current != null && (peekAge(TASKS_COMMAND) ?? Number.POSITIVE_INFINITY) < TASKS_TTL_MS,
  );
  const [data, setData] = useState<PointsTasksData | null>(
    cachedFresh.current ? cachedAtMount.current : null,
  );
  const [error, setError] = useState<AppError | null>(null);
  const [loading, setLoading] = useState(!cachedFresh.current);
  const [busy, setBusy] = useState(false);
  /** 请求在飞时不重复发：这个 GET 会结算奖励，并发两次等于发两遍。 */
  const inFlight = useRef(false);
  /** 卡片是数据回来后才挂载的，外层入场扫不到，这里补一次。 */
  const rootRef = useRef<HTMLDivElement>(null);
  const entered = useRef(false);
  const toast = useToast();

  const load = useCallback(async (force = false) => {
    if (inFlight.current) return;
    inFlight.current = true;
    // 缓存过期 / 主动刷新：直接摊转圈重来，不挂进度条、也不留旧数字
    const fresh =
      !force && (peekAge(TASKS_COMMAND) ?? Number.POSITIVE_INFINITY) < TASKS_TTL_MS;
    if (!fresh) {
      setLoading(true);
      entered.current = false;
    }
    try {
      const next = await apiGet<PointsTasksData>(TASKS_COMMAND, {}, {
        ttlMs: TASKS_TTL_MS,
        force,
      });
      setData(next);
      setError(null);
    } catch (err) {
      // 已有数据时保留旧值，错误用 banner 叠在上面；首次失败才整块报错
      setError(toAppError(err, "读取积分任务失败"));
    } finally {
      setLoading(false);
      inFlight.current = false;
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  // 卡片在数据到达后才出现：补一次块入场（刷新时 entered 会先归零，这里再播一次）
  useLayoutEffect(() => {
    if (!data || entered.current || loading) return;
    entered.current = true;
    if (rootRef.current) playEnter(rootRef.current);
  }, [data, loading]);

  const checkin = useCallback(async () => {
    if (busy || data?.alreadyCheckinToday) return;
    setBusy(true);
    try {
      const result = await invoke<CheckinResult>("connect_account_points_checkin");
      if (result.bonus) {
        // 第 7 天的额外奖励单独说一句，否则只看到一个小数字会以为奖励没到
        toast(`连签 ${result.streak} 天：本次 +${result.gained} 积分`, "success");
      } else if (result.ok) {
        toast(`签到成功：+${result.gained} 积分`, "success");
      } else {
        toast("签到：今日已签到", "info");
      }
      // 缓存里还是旧余额：先失效，再强制拉一次
      invalidate(TASKS_COMMAND);
      invalidate(OVERVIEW_COMMAND);
      void load(true);
    } catch (err) {
      toast(toAppError(err, "签到失败").message, "error");
    } finally {
      setBusy(false);
    }
  }, [busy, data, load, toast]);

  // 缓存过期 / 刷新时直接摊转圈：占满内容区居中，和账号页自己那层加载同一位置
  if (loading) {
    return (
      <Box sx={{ flex: 1, minHeight: 0, display: "grid", placeItems: "center" }}>
        <Loading />
      </Box>
    );
  }
  if (!data) {
    return <ErrorState variant="banner" error={error} onRetry={() => void load(true)} />;
  }

  const { checkin: ci, publicTexture, online, playtime } = data.tasks;
  const cycle = Math.max(1, ci.cycle);
  const chunkSec = Math.max(1, playtime.chunkSec);
  const playMinutes = Math.floor(playtime.totalSec / 60);
  const chunkMinutes = Math.max(1, Math.round(chunkSec / 60));
  const awardedTimes = Math.floor(playtime.awardedSec / chunkSec);
  const restMinutes = Math.ceil((chunkSec - (playtime.totalSec % chunkSec)) / 60);
  const chunkPercent = Math.min(100, ((playtime.totalSec % chunkSec) / chunkSec) * 100);

  return (
    // 真实盒子（不能写 display:contents）：父级滚动容器用 `& > *` 给直属子项
    // 设 `flexShrink: 0`，CSS 子选择器按 DOM 算，contents 里的卡片匹配不到，
    // 会被压扁而不是让页面滚动。这里自己带上 flexShrink: 0 就稳了。
    <Box
      ref={rootRef}
      sx={{ display: "flex", flexDirection: "column", gap: 1.5, flexShrink: 0 }}
    >
      {error && <ErrorState variant="banner" error={error} onRetry={() => void load(true)} />}

      <SettingGroup
        title="我的积分"
        desc={playtime.gainedNow > 0 ? `本次登录补发 +${playtime.gainedNow}` : undefined}
      >
        <Box sx={{ px: 2, py: 1.75 }}>
          <Box sx={{ mb: 1.5 }}>
            <PointsBalance
              points={data.points}
              totalEarned={data.totalEarned}
              checkinCount={data.checkinCount}
              action={
                onGoShop ? (
                  <Button size="small" variant="text" onClick={onGoShop}>
                    去兑换
                  </Button>
                ) : undefined
              }
            />
          </Box>

          {/* 连签 7 格：第 7 格是奖励格，填满归零进下一轮。
              状态只用「淡底纹 + 图标颜色」表达，不描彩色边（UI.md §9 / §12）。 */}
          <Stack direction="row" spacing={0.75} sx={{ alignItems: "center", mb: 1 }}>
            <EmojiEventsOutlined sx={{ fontSize: 18, color: "warning.main" }} />
            <Typography sx={{ ...TYPE.body, fontWeight: 600 }}>每日签到</Typography>
            <Box sx={{ flex: 1 }} />
            <Typography sx={{ ...TYPE.sub, color: "text.secondary" }}>
              当前连签{" "}
              <Box component="span" sx={{ color: "warning.main", fontWeight: 700, ...NUM }}>
                {ci.streak}
              </Box>{" "}
              天
            </Typography>
          </Stack>

          <Box sx={{ display: "grid", gridTemplateColumns: `repeat(${cycle}, 1fr)`, gap: 0.75 }}>
            {Array.from({ length: cycle }).map((_, i) => {
              const day = i + 1;
              const filled = ci.progress >= day;
              const bonus = day === cycle;
              return (
                <Box
                  key={day}
                  sx={{
                    py: 0.75,
                    textAlign: "center",
                    border: "1px solid",
                    borderColor: "divider",
                    // 和账号资料的信息格子、游戏服统计卡同一档：统一 16px
                    borderRadius: 1,
                    bgcolor: bonus
                      ? (t) => alpha(t.palette.warning.main, filled ? 0.18 : 0.07)
                      : filled
                        ? (t) => alpha(t.palette.success.main, 0.12)
                        : "transparent",
                  }}
                >
                  {filled ? (
                    <CheckCircleRounded sx={{ fontSize: 18, color: bonus ? "warning.main" : "success.main" }} />
                  ) : (
                    <Typography sx={{ ...TYPE.sub, fontWeight: 600, color: "text.secondary" }}>
                      D{day}
                    </Typography>
                  )}
                  <Typography sx={{ ...TYPE.sub, color: "text.secondary", ...NUM }}>
                    +{bonus ? ci.basePoints + ci.bonusPoints : ci.basePoints}
                  </Typography>
                </Box>
              );
            })}
          </Box>

          <Typography sx={{ ...TYPE.sub, color: "text.secondary", mt: 1 }}>
            连签满 {cycle} 天，第 {cycle} 天可得 {ci.basePoints + ci.bonusPoints} 积分（基础 {ci.basePoints} + 额外 {ci.bonusPoints}），之后进入下一轮。
          </Typography>

          <Button
            fullWidth
            variant="contained"
            onClick={() => void checkin()}
            disabled={busy || data.alreadyCheckinToday}
            sx={{ ...BUTTON_SX, mt: 1.5 }}
          >
            {busy ? "签到中…" : data.alreadyCheckinToday ? "今日已签到" : "立即签到"}
          </Button>
        </Box>
      </SettingGroup>

      <SettingGroup title="每日任务">
        <Box sx={{ px: 2, py: 0.5 }}>
          <TaskRow
            icon={<BrushOutlined sx={{ fontSize: 18, color: "primary.main" }} />}
            title={`上传公开皮肤 / 披风（+${publicTexture.pointsEach}/个）`}
            desc={`上传并公开分享原创皮肤或披风即可得积分，每天最多计 ${publicTexture.max} 个。`}
            right={
              <Chip
                size="small"
                variant="outlined"
                label={`${publicTexture.count}/${publicTexture.max}`}
                sx={
                  publicTexture.count >= publicTexture.max
                    ? { bgcolor: (t) => alpha(t.palette.success.main, 0.12) }
                    : undefined
                }
              />
            }
          />
          <TaskRow
            icon={<SportsEsportsOutlined sx={{ fontSize: 18, color: "success.main" }} />}
            title={`参与服务器（+${online.points}）`}
            desc="当天进入任一已接入本站的服务器，自动到账。"
            right={
              <Chip
                size="small"
                variant="outlined"
                label={online.done ? "已完成" : "未完成"}
                sx={online.done ? { bgcolor: (t) => alpha(t.palette.success.main, 0.12) } : undefined}
              />
            }
          />
          <TaskRow
            icon={<ScheduleOutlined sx={{ fontSize: 18, color: "primary.main" }} />}
            title={`在线时长成就（每满 ${chunkMinutes} 分钟 +${playtime.pointsPerChunk}，永久累计）`}
            desc={`累计游玩 ${playMinutes} 分钟，已发放 ${awardedTimes} 次奖励，继续游玩自动到账。`}
            right={
              <Typography sx={{ ...TYPE.sub, ...NUM, color: "text.secondary", whiteSpace: "nowrap" }}>
                还差 {restMinutes} 分钟
              </Typography>
            }
          >
            {/* 与设置页「内存」那块一样的实时条：8px、胶囊、主色填充 */}
            <Box
              sx={{
                mt: 0.75,
                display: "flex",
                height: 8,
                borderRadius: 999,
                overflow: "hidden",
                bgcolor: (t) => alpha(t.palette.text.primary, 0.08),
              }}
            >
              <Box
                sx={{
                  width: `${chunkPercent}%`,
                  flexShrink: 0,
                  bgcolor: "primary.main",
                  transition: `width ${CARD_MOTION.collapseEnterMax}ms ${EASE.outFluent}`,
                }}
              />
            </Box>
          </TaskRow>
        </Box>
      </SettingGroup>

      <SettingGroup title="积分明细" desc="最近 20 条；更早的保留 90 天后自动清理">
        <Box sx={{ px: 2, py: 0.5 }}>
          {data.history.length === 0 ? (
            <Typography sx={{ ...TYPE.sub, color: "text.secondary", py: 2, textAlign: "center" }}>
              还没有积分记录，先签到吧
            </Typography>
          ) : (
            data.history.map((row, index) => (
              <Stack
                key={`${row.createdAt}-${index}`}
                direction="row"
                spacing={1.5}
                sx={{ alignItems: "center", py: 1.1 }}
              >
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography sx={{ ...TYPE.body, fontWeight: 600 }} noWrap>
                    {LEDGER_LABEL[row.type] ?? row.type}
                    {row.note ? (
                      <Box component="span" sx={{ ...TYPE.sub, color: "text.secondary", ml: 0.75 }}>
                        · {row.note}
                      </Box>
                    ) : null}
                  </Typography>
                  <Typography sx={{ ...TYPE.sub, ...NUM, color: "text.secondary" }}>
                    {shortTime(row.createdAt)}
                  </Typography>
                </Box>
                <Typography
                  sx={{
                    ...TYPE.body,
                    ...NUM,
                    fontWeight: 700,
                    whiteSpace: "nowrap",
                    color: row.amount > 0 ? "success.main" : "error.main",
                  }}
                >
                  {row.amount > 0 ? `+${row.amount}` : row.amount}
                </Typography>
              </Stack>
            ))
          )}
        </Box>
      </SettingGroup>
    </Box>
  );
}

/** 一行任务：图标 + 标题/说明 + 右侧状态，可选一条进度条。 */
function TaskRow(props: {
  icon: ReactNode;
  title: string;
  desc: string;
  right: ReactNode;
  children?: ReactNode;
}) {
  const { icon, title, desc, right, children } = props;
  return (
    <Stack direction="row" spacing={1.5} sx={{ alignItems: "flex-start", py: 1.25 }}>
      <Box sx={{ pt: 0.25 }}>{icon}</Box>
      <Box sx={{ flex: 1, minWidth: 0 }}>
        <Typography sx={{ ...TYPE.body, fontWeight: 600 }}>{title}</Typography>
        <Typography sx={{ ...TYPE.sub, color: "text.secondary", mt: 0.25 }}>{desc}</Typography>
        {children}
      </Box>
      <Box sx={{ pt: 0.25, flexShrink: 0 }}>{right}</Box>
    </Stack>
  );
}
