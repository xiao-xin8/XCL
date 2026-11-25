import { useState } from "react";
import {
  Box,
  Chip,
  LinearProgress,
  MenuItem,
  Stack,
  TextField,
  Typography,
  alpha,
} from "@mui/material";
import PillTabs from "../PillTabs";
import type { Theme } from "@mui/material/styles";
import Favorite from "@mui/icons-material/Favorite";
import LunchDining from "@mui/icons-material/LunchDining";
import WaterDrop from "@mui/icons-material/WaterDrop";
import Star from "@mui/icons-material/Star";
import Place from "@mui/icons-material/Place";
import Public from "@mui/icons-material/Public";
import Schedule from "@mui/icons-material/Schedule";
import Login from "@mui/icons-material/Login";
import Logout from "@mui/icons-material/Logout";
import HeartBroken from "@mui/icons-material/HeartBroken";
import SportsEsports from "@mui/icons-material/SportsEsports";
import PestControl from "@mui/icons-material/PestControl";
import DirectionsWalk from "@mui/icons-material/DirectionsWalk";
import DirectionsRun from "@mui/icons-material/DirectionsRun";
import Flight from "@mui/icons-material/Flight";
import Pool from "@mui/icons-material/Pool";
import KeyboardArrowUp from "@mui/icons-material/KeyboardArrowUp";
import Park from "@mui/icons-material/Park";
import Palette from "@mui/icons-material/Palette";
import Explore from "@mui/icons-material/Explore";
import Visibility from "@mui/icons-material/Visibility";
import type { ServerStat } from "../../lib/types";
import { formatDateTime } from "../../lib/format";
import InventoryGui, { type InvItem } from "./InventoryGui";

const ALL_KEY = "__all__";

/**
 * 数据可视化的色阶：一律取自启动器主题，不用 MUI 自带的红/绿/蓝/橙。
 * 换强调色（淡黄/天青/薄荷…）或切深浅色时，这张面板会跟着一起变。
 */
type Tone = "strong" | "mid" | "soft" | "faint";
function toneColor(t: Theme, tone: Tone): string {
  switch (tone) {
    case "strong":
      return t.palette.brand.ink;
    case "mid":
      return t.palette.primary.dark;
    case "soft":
      return alpha(t.palette.brand.ink, 0.62);
    case "faint":
      return alpha(t.palette.brand.ink, 0.38);
  }
}

/** 秒级时间戳 → 本地时间；0 显示 —。xcld 存的是秒，所以 *1000。 */
function stamp(seconds: number | null | undefined): string {
  if (!seconds || seconds <= 0) return "—";
  return formatDateTime(new Date(seconds * 1000).toISOString());
}

function fmtCm(cm: number) {
  if (!cm) return "0 m";
  return cm >= 100000 ? `${(cm / 100000).toFixed(1)} km` : `${Math.round(cm / 100)} m`;
}

function fmtPlaytime(sec: number) {
  if (!sec) return "0";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return h ? `${h} 时${m ? ` ${m} 分` : ""}` : `${m} 分`;
}

const WORLD_NAMES: Record<string, string> = {
  overworld: "主世界",
  "minecraft:overworld": "主世界",
  the_nether: "下界",
  "minecraft:the_nether": "下界",
  the_end: "末地",
  "minecraft:the_end": "末地",
};
function worldLabel(world?: string) {
  if (!world) return null;
  return WORLD_NAMES[world.toLowerCase()] ?? world;
}

/** 分组标题：小字、次要色，卡片靠边框和底色区分，不套装饰性外壳。 */
function SectionTitle({ children }: { children: React.ReactNode }) {
  return (
    <Typography sx={{ fontSize: 11, color: "text.secondary", fontWeight: 700, mb: 0.6, display: "block" }}>
      {children}
    </Typography>
  );
}

const CARD_SX = {
  border: "1px solid",
  borderColor: "divider",
  borderRadius: 1,
  bgcolor: "surface.paper",
  p: 1.5,
} as const;

/** 数值进度条（生命/饥饿/饱和）。 */
function StatBar({
  icon,
  label,
  value,
  max,
  tone,
}: {
  icon: React.ReactNode;
  label: string;
  value: number;
  max: number;
  tone: Tone;
}) {
  const safe = Math.max(0, value);
  const cap = max > 0 ? max : Math.max(safe, 1);
  const pct = cap > 0 ? Math.min(100, (safe / cap) * 100) : 0;
  return (
    <Box>
      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", mb: 0.4 }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.6, color: "text.secondary" }}>
          <Box sx={{ display: "flex", "& svg": { fontSize: 16 } }}>{icon}</Box>
          <Typography sx={{ fontSize: 12, fontWeight: 600 }}>{label}</Typography>
        </Box>
        <Typography sx={{ fontSize: 12, fontWeight: 700 }}>
          {Math.round(safe)}/{Math.round(cap)}
        </Typography>
      </Box>
      <LinearProgress
        variant="determinate"
        value={pct}
        sx={{
          height: 8,
          borderRadius: 999,
          bgcolor: (t) => alpha(toneColor(t, tone), 0.14),
          "& .MuiLinearProgress-bar": {
            borderRadius: 999,
            bgcolor: (t) => toneColor(t, tone),
          },
        }}
      />
    </Box>
  );
}

/** 游戏模式：中文名 + 图标。 */
const GAMEMODES: Record<string, { key: string; icon: React.ReactNode }> = {
  survival: { key: "生存", icon: <Park sx={{ fontSize: 18 }} /> },
  creative: { key: "创造", icon: <Palette sx={{ fontSize: 18 }} /> },
  adventure: { key: "冒险", icon: <Explore sx={{ fontSize: 18 }} /> },
  spectator: { key: "旁观", icon: <Visibility sx={{ fontSize: 18 }} /> },
};
function resolveGamemode(raw?: string) {
  const s = String(raw ?? "").toLowerCase().trim();
  return GAMEMODES[s] ?? (s ? { key: s, icon: <SportsEsports sx={{ fontSize: 18 }} /> } : null);
}

/** 移动：堆叠占比条（步行/奔跑/游泳/飞行）+ 各项距离卡片 + 跳跃。 */
function MoveBreakdown({
  items,
  jumps,
}: {
  items: { label: string; icon: React.ReactNode; cm: number; tone: Tone }[];
  jumps: number | null;
}) {
  const total = items.reduce((s, i) => s + Math.max(0, i.cm), 0);
  const TILE_SX = {
    display: "flex",
    alignItems: "center",
    gap: 1,
    py: 1,
    px: 1.5,
    border: "1px solid",
    borderColor: "divider",
    borderRadius: 1,
    bgcolor: "surface.paper",
  } as const;
  return (
    <Box>
      {total > 0 && (
        <Box sx={{ display: "flex", height: 8, borderRadius: 999, overflow: "hidden", bgcolor: "action.hover" }}>
          {items
            .filter((i) => i.cm > 0)
            .map((i) => (
              <Box
                key={i.label}
                sx={{ width: `${(i.cm / total) * 100}%`, bgcolor: (t) => toneColor(t, i.tone) }}
              />
            ))}
        </Box>
      )}
      <Box sx={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(118px, 1fr))", gap: 1, mt: 1 }}>
        {items.map((i) => (
          <Box key={i.label} sx={TILE_SX}>
            <Box sx={{ color: (t) => toneColor(t, i.tone), display: "flex", "& svg": { fontSize: 20 } }}>{i.icon}</Box>
            <Box sx={{ lineHeight: 1.2 }}>
              <Typography sx={{ fontSize: 14, fontWeight: 700 }}>{fmtCm(i.cm)}</Typography>
              <Typography sx={{ fontSize: 10, color: "text.secondary" }}>{i.label}</Typography>
            </Box>
          </Box>
        ))}
        {jumps != null && (
          <Box sx={TILE_SX}>
            <Box sx={{ color: "text.secondary", display: "flex", "& svg": { fontSize: 20 } }}>
              <KeyboardArrowUp />
            </Box>
            <Box sx={{ lineHeight: 1.2 }}>
              <Typography sx={{ fontSize: 14, fontWeight: 700 }}>{jumps}</Typography>
              <Typography sx={{ fontSize: 10, color: "text.secondary" }}>跳跃次数</Typography>
            </Box>
          </Box>
        )}
      </Box>
    </Box>
  );
}

/** 战斗：死亡 + K/D 亮点 + 玩家/生物击杀。 */
function CombatPanel({ deaths, playerKills, mobKills }: { deaths: number; playerKills: number; mobKills: number }) {
  const kills = Math.max(0, playerKills || 0) + Math.max(0, mobKills || 0);
  const kd = deaths ? (kills / Math.max(1, deaths)).toFixed(1) : kills.toFixed(1);
  return (
    <Box sx={CARD_SX}>
      <Stack spacing={1.25}>
        <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1 }}>
          <Box sx={{ display: "flex", alignItems: "center", gap: 1 }}>
            <Box
              sx={{
                p: 1,
                border: "1px solid",
                borderColor: "divider",
                borderRadius: 1,
                bgcolor: (t) => alpha(t.palette.brand.ink, 0.1),
                color: "brand.ink",
                display: "flex",
              }}
            >
              <HeartBroken />
            </Box>
            <Box sx={{ lineHeight: 1.2 }}>
              <Typography sx={{ fontSize: 14, fontWeight: 700 }}>死亡 {Math.round(deaths || 0)}</Typography>
              <Typography sx={{ fontSize: 10, color: "text.secondary" }}>总击杀 {kills}</Typography>
            </Box>
          </Box>
          <Box sx={{ textAlign: "right" }}>
            <Typography sx={{ fontSize: 24, fontWeight: 800, lineHeight: 1.1 }}>{kd}</Typography>
            <Typography sx={{ fontSize: 10, color: "text.secondary" }}>击杀/死亡</Typography>
          </Box>
        </Box>
        <Stack direction="row" spacing={1.5}>
          {(
            [
              { label: "玩家", value: playerKills, tone: "strong" as Tone, icon: <SportsEsports /> },
              { label: "生物", value: mobKills, tone: "soft" as Tone, icon: <PestControl /> },
            ]
          ).map((k) => (
            <Box
              key={k.label}
              sx={{
                display: "flex",
                alignItems: "center",
                gap: 0.6,
                flex: 1,
                px: 1.2,
                py: 0.8,
                border: "1px solid",
                borderColor: "divider",
                borderRadius: 1,
                bgcolor: (t) => alpha(toneColor(t, k.tone), 0.08),
              }}
            >
              <Box sx={{ color: (t) => toneColor(t, k.tone), display: "flex", "& svg": { fontSize: 18 } }}>
                {k.icon}
              </Box>
              <Typography sx={{ fontSize: 12, fontWeight: 700 }}>
                {k.label} {Math.round(k.value || 0)}
              </Typography>
            </Box>
          ))}
        </Stack>
      </Stack>
    </Box>
  );
}

/** 时间：在线时长突出 + 首次加入 / 最后上线 / 最后游玩。 */
function TimePanel({ stat }: { stat: ServerStat }) {
  const rows: { icon: React.ReactNode; label: string; value: number | null | undefined }[] = [
    { icon: <Login sx={{ fontSize: 14 }} />, label: "首次加入", value: stat.firstPlayed },
    { icon: <Logout sx={{ fontSize: 14 }} />, label: "最后上线", value: stat.lastSeen },
    { icon: <Schedule sx={{ fontSize: 14 }} />, label: "最后游玩", value: stat.lastPlayed },
  ];
  return (
    <Box sx={CARD_SX}>
      <Box sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", mb: 0.5 }}>
        <Box sx={{ display: "flex", alignItems: "center", gap: 0.6, color: "text.secondary" }}>
          <Schedule sx={{ fontSize: 18 }} />
          <Typography sx={{ fontSize: 12, fontWeight: 600 }}>在线时长</Typography>
        </Box>
        <Typography sx={{ fontSize: 18, fontWeight: 800 }}>{fmtPlaytime(stat.playtimeSeconds ?? 0)}</Typography>
      </Box>
      {rows.some((r) => !!r.value) && (
        <Box sx={{ borderTop: "1px solid", borderColor: "divider", pt: 1, mt: 0.5, display: "flex", flexDirection: "column", gap: 0.6 }}>
          {rows
            .filter((r) => !!r.value)
            .map((r) => (
              <Box key={r.label} sx={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 1 }}>
                <Box sx={{ display: "flex", alignItems: "center", gap: 0.6, color: "text.secondary" }}>
                  {r.icon}
                  <Typography sx={{ fontSize: 12 }}>{r.label}</Typography>
                </Box>
                <Typography sx={{ fontSize: 12, textAlign: "right" }}>{stamp(r.value)}</Typography>
              </Box>
            ))}
        </Box>
      )}
    </Box>
  );
}

/**
 * 单份统计卡片：生存状态 / 位置 / 移动 / 战斗 / 时间。
 * hideLife/hidePos 用于「全部」视图——即时状态按服务器分列，不拿合计冒充。
 */
function StatCards({
  stat,
  hideLife = false,
  hidePos = false,
}: {
  stat: ServerStat;
  hideLife?: boolean;
  hidePos?: boolean;
}) {
  type NumKey = Exclude<
    keyof ServerStat,
    "server_id" | "name" | "world" | "gamemode" | "inventory" | "enderChest"
  >;
  const has = (k: NumKey) => stat[k] != null;
  const num = (k: NumKey): number => Number(stat[k] ?? 0);

  const showLife = has("health") || has("hunger") || has("saturation") || has("level") || !!stat.gamemode;
  const maxHealth = num("maxHealth") || 20;
  const gm = resolveGamemode(stat.gamemode);
  const hasPos = has("x") || has("y") || has("z");
  const world = worldLabel(stat.world);

  const move: { label: string; icon: React.ReactNode; cm: number; tone: Tone }[] = [];
  if (has("walkCm")) move.push({ label: "行走", icon: <DirectionsWalk />, cm: num("walkCm"), tone: "strong" });
  if (has("sprintCm")) move.push({ label: "奔跑", icon: <DirectionsRun />, cm: num("sprintCm"), tone: "mid" });
  if (has("swimCm")) move.push({ label: "游泳", icon: <Pool />, cm: num("swimCm"), tone: "soft" });
  if (has("flyCm")) move.push({ label: "飞行", icon: <Flight />, cm: num("flyCm"), tone: "faint" });
  const jumps = has("jumps") ? num("jumps") : null;

  const hasFight = has("deaths") || has("playerKills") || has("mobKills");
  const hasTime = has("playtimeSeconds") || has("firstPlayed") || has("lastSeen") || has("lastPlayed");

  return (
    <Stack spacing={1.5}>
      {!hideLife && showLife && (
        <Box>
          <SectionTitle>生存状态</SectionTitle>
          <Stack spacing={1.25}>
            {has("health") && (
              <StatBar icon={<Favorite />} label="生命" value={num("health")} max={maxHealth} tone="strong" />
            )}
            <Box sx={{ display: "grid", gridTemplateColumns: has("hunger") && has("saturation") ? "1fr 1fr" : "1fr", gap: 1.25 }}>
              {has("hunger") && (
                <StatBar icon={<LunchDining />} label="饥饿" value={num("hunger")} max={20} tone="mid" />
              )}
              {has("saturation") && (
                <StatBar icon={<WaterDrop />} label="饱和" value={num("saturation")} max={20} tone="soft" />
              )}
            </Box>
            {(has("level") || gm) && (
              <Box sx={{ display: "flex", flexWrap: "wrap", gap: 1 }}>
                {has("level") && (
                  <Box
                    sx={{
                      display: "flex",
                      alignItems: "center",
                      gap: 0.6,
                      px: 1.2,
                      py: 0.7,
                      border: "1px solid",
                      borderColor: "divider",
                      borderRadius: 1,
                      bgcolor: "surface.paper",
                    }}
                  >
                    <Box sx={{ display: "flex", color: (t) => toneColor(t, "mid"), "& svg": { fontSize: 18 } }}>
                      <Star />
                    </Box>
                    <Typography sx={{ fontSize: 14, fontWeight: 700 }}>
                      {Math.round(num("level"))}
                      <Box component="span" sx={{ color: "text.secondary", fontWeight: 500 }}>
                        {" "}级
                      </Box>
                    </Typography>
                  </Box>
                )}
                {gm && (
                  <Box
                    sx={{
                      display: "flex",
                      alignItems: "center",
                      gap: 0.6,
                      px: 1.2,
                      py: 0.7,
                      border: "1px solid",
                      borderColor: "divider",
                      borderRadius: 1,
                      bgcolor: (t) => alpha(t.palette.brand.ink, 0.1),
                      color: "brand.ink",
                    }}
                  >
                    <Box sx={{ display: "flex", "& svg": { fontSize: 18 } }}>{gm.icon}</Box>
                    <Typography sx={{ fontSize: 14, fontWeight: 700 }}>{gm.key}模式</Typography>
                  </Box>
                )}
              </Box>
            )}
          </Stack>
        </Box>
      )}

      {!hidePos && (hasPos || world) && (
        <Box>
          <SectionTitle>位置</SectionTitle>
          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 1,
              px: 1.4,
              py: 1,
              border: "1px solid",
              borderColor: "divider",
              borderRadius: 1,
              bgcolor: "surface.paper",
            }}
          >
            {world && (
              <Box sx={{ display: "flex", alignItems: "center", gap: 0.5, color: "brand.ink" }}>
                <Public sx={{ fontSize: 16 }} />
                <Typography sx={{ fontSize: 12, fontWeight: 700 }}>{world}</Typography>
              </Box>
            )}
            {hasPos && (
              <Box sx={{ display: "flex", alignItems: "center", gap: 0.6, color: "text.secondary" }}>
                <Place sx={{ fontSize: 16 }} />
                <Typography sx={{ fontSize: 13, fontWeight: 700, fontFamily: "ui-monospace, Menlo, monospace" }}>
                  x {Math.round(num("x"))} · y {Math.round(num("y"))} · z {Math.round(num("z"))}
                </Typography>
              </Box>
            )}
          </Box>
        </Box>
      )}

      {move.length > 0 && (
        <Box>
          <SectionTitle>移动</SectionTitle>
          <MoveBreakdown items={move} jumps={jumps} />
        </Box>
      )}

      {hasFight && (
        <Box>
          <SectionTitle>战斗</SectionTitle>
          <CombatPanel deaths={num("deaths")} playerKills={num("playerKills")} mobKills={num("mobKills")} />
        </Box>
      )}

      {hasTime && (
        <Box>
          <SectionTitle>时间</SectionTitle>
          <TimePanel stat={stat} />
        </Box>
      )}
    </Stack>
  );
}

/** 「全部」视图：即时状态按服务器分列（生命/饥饿/模式/坐标不可累加）。 */
function PerServerLife({
  stats,
  servers,
}: {
  stats: Record<string, ServerStat>;
  servers: { id: string; name: string }[];
}) {
  const cols = servers.filter(
    (s) => stats[s.id] && (stats[s.id].health != null || stats[s.id].gamemode != null || stats[s.id].x != null),
  );
  if (cols.length === 0) return null;
  return (
    <Box>
      <SectionTitle>生存状态 / 位置（分服务器）</SectionTitle>
      <Box sx={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: 1 }}>
        {cols.map((s) => {
          const st = stats[s.id];
          const gm = resolveGamemode(st.gamemode);
          const hasPos = st.x != null || st.y != null || st.z != null;
          return (
            <Box key={s.id} sx={CARD_SX}>
              <Typography sx={{ fontSize: 12, fontWeight: 700, mb: 0.75, display: "block" }}>
                {s.name || s.id}
              </Typography>
              <Stack spacing={0.6}>
                {st.health != null && (
                  <Stack direction="row" spacing={0.6} sx={{ alignItems: "center" }}>
                    <Box sx={{ color: (t) => toneColor(t, "strong"), display: "flex" }}>
                      <Favorite sx={{ fontSize: 14 }} />
                    </Box>
                    <Box sx={{ flex: 1 }}>
                      <LinearProgress
                        variant="determinate"
                        value={Math.min(100, (Math.max(0, st.health) / (st.maxHealth || 20)) * 100)}
                        sx={{
                          height: 6,
                          borderRadius: 999,
                          bgcolor: (t) => alpha(toneColor(t, "strong"), 0.14),
                          "& .MuiLinearProgress-bar": {
                            borderRadius: 999,
                            bgcolor: (t) => toneColor(t, "strong"),
                          },
                        }}
                      />
                    </Box>
                    <Typography sx={{ fontSize: 10, color: "text.secondary" }}>
                      {Math.round(st.health)}/{Math.round(st.maxHealth ?? 20)}
                    </Typography>
                  </Stack>
                )}
                {st.hunger != null && (
                  <Stack direction="row" spacing={0.6} sx={{ alignItems: "center" }}>
                    <Box sx={{ color: (t) => toneColor(t, "mid"), display: "flex" }}>
                      <LunchDining sx={{ fontSize: 14 }} />
                    </Box>
                    <Box sx={{ flex: 1 }}>
                      <LinearProgress
                        variant="determinate"
                        value={Math.min(100, (Math.max(0, st.hunger) / 20) * 100)}
                        sx={{
                          height: 6,
                          borderRadius: 999,
                          bgcolor: (t) => alpha(toneColor(t, "mid"), 0.14),
                          "& .MuiLinearProgress-bar": {
                            borderRadius: 999,
                            bgcolor: (t) => toneColor(t, "mid"),
                          },
                        }}
                      />
                    </Box>
                    <Typography sx={{ fontSize: 10, color: "text.secondary" }}>{Math.round(st.hunger)}/20</Typography>
                  </Stack>
                )}
                {(gm || st.level != null) && (
                  <Stack direction="row" sx={{ gap: 0.75, flexWrap: "wrap" }}>
                    {gm && (
                      <Chip
                        size="small"
                        label={gm.key}
                        icon={<Box component="span" sx={{ display: "flex", "& svg": { fontSize: 13 } }}>{gm.icon}</Box>}
                        sx={{ fontSize: 11, height: 22, bgcolor: (t) => alpha(t.palette.brand.ink, 0.12), color: "brand.ink" }}
                      />
                    )}
                    {st.level != null && (
                      <Chip
                        size="small"
                        variant="outlined"
                        label={`${Math.round(st.level)}级`}
                        icon={<Star sx={{ fontSize: 13, color: (t) => toneColor(t, "mid") }} />}
                        sx={{ fontSize: 11, height: 22 }}
                      />
                    )}
                  </Stack>
                )}
                {hasPos && (
                  <Stack direction="row" spacing={0.6} sx={{ alignItems: "center" }}>
                    <Box sx={{ color: "text.secondary", display: "flex" }}>
                      <Place sx={{ fontSize: 14 }} />
                    </Box>
                    <Typography sx={{ fontSize: 11, fontFamily: "ui-monospace, Menlo, monospace" }}>
                      {Math.round(st.x ?? 0)} · {Math.round(st.y ?? 0)} · {Math.round(st.z ?? 0)}
                    </Typography>
                  </Stack>
                )}
              </Stack>
            </Box>
          );
        })}
      </Box>
    </Box>
  );
}

/**
 * 背包浏览器：顶部按服务器切换，永远只显示「那台服上报的那一份」。
 * 跨服合计没有背包——不同世界的物品不能拼在一起，后端 total 也不再带背包字段。
 */
export function InventoryBrowser({
  stats,
  servers,
}: {
  stats: Record<string, ServerStat>;
  servers: { id: string; name: string }[];
}) {
  const withInv = servers.filter((s) => {
    const st = stats[s.id];
    return st && ((st.inventory?.length ?? 0) > 0 || (st.enderChest?.length ?? 0) > 0);
  });
  const [picked, setPicked] = useState<string | null>(null);
  if (withInv.length === 0) return null;

  const activeId = picked && withInv.some((s) => s.id === picked) ? picked : withInv[0].id;
  const st = stats[activeId];
  const inventory = (st.inventory ?? []) as InvItem[];
  const enderChest = (st.enderChest ?? []) as InvItem[];
  const tabItems = withInv.map((s) => ({ value: s.id, label: s.name || s.id }));

  return (
    <Stack spacing={1.5}>
      {withInv.length > 1 && <PillTabs items={tabItems} value={activeId} onChange={setPicked} />}
      {/* key 跟着服务器：切换时整棵背包树卸载重建，旧服贴图不会挂在新服界面上。 */}
      <Stack key={activeId} spacing={1.5}>
        {inventory.length > 0 && <InventoryGui items={inventory} title="主背包 / 装备" />}
        {enderChest.length > 0 && <InventoryGui items={enderChest} title="末影箱" />}
      </Stack>
    </Stack>
  );
}

/**
 * 多服统计面板：服务器筛选 + 分组卡片。
 * stats 结构由 xcld 统一给出：{ [serverId]: 单服stat, total: 合并stat }。
 */
export default function PlayerStatsPanel({
  stats,
  servers,
}: {
  stats: Record<string, ServerStat>;
  servers: { id: string; name: string }[];
}) {
  const [selected, setSelected] = useState<string>(ALL_KEY);

  const options = servers.filter((s) => stats[s.id]);
  const hasTotal = !!stats.total;
  if (!hasTotal && options.length === 0) return null;

  const activeKey =
    selected === ALL_KEY
      ? hasTotal
        ? ALL_KEY
        : options[0]?.id
      : options.some((o) => o.id === selected)
        ? selected
        : hasTotal
          ? ALL_KEY
          : options[0]?.id;
  const isAll = activeKey === ALL_KEY;
  const cur = isAll ? stats.total : stats[activeKey];
  if (!cur) return null;

  return (
    <Stack spacing={1.5}>
      {(hasTotal ? 1 : 0) + options.length > 1 && (
        <TextField
          select
          size="small"
          label="服务器"
          value={activeKey}
          onChange={(e) => setSelected(e.target.value)}
          sx={{ alignSelf: "flex-start", minWidth: 160 }}
        >
          {hasTotal && <MenuItem value={ALL_KEY}>全部服务器（合计）</MenuItem>}
          {options.map((o) => (
            <MenuItem key={o.id} value={o.id}>
              {o.name || o.id}
            </MenuItem>
          ))}
        </TextField>
      )}

      {isAll && <PerServerLife stats={stats} servers={servers} />}
      <StatCards stat={cur} hideLife={isAll} hidePos={isAll} />
    </Stack>
  );
}
