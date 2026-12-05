import { useEffect, useState, useSyncExternalStore } from "react";
import { Box, CircularProgress, Tooltip, Typography } from "@mui/material";
import { invoke } from "@tauri-apps/api/core";
import { bareName, ITEM_NAMES } from "../../lib/itemNames";
import { mcTextureUrls } from "../../lib/mcIcon";
import { CONTENT_FADE, EASE, ITEM_FADE } from "../../motion/tokens";

export type InvItem = {
  slot: number;
  type: string;
  amount: number;
  name?: string;
};

function shortName(type: string) {
  return type.toLowerCase().replace(/_/g, " ");
}

/*
 * 物品中文名。
 *
 * 名字不写在前端：原版译名在玩家自己的客户端语言表里（后端 `item_labels`），
 * 同一张表也供「添加方块」用。这里只缓存结果，并让已经挂载的槽位跟着刷新 ——
 * 名字是异步来的，没有版本号的话要等下一次重渲染才会变。
 */
const ITEM_LABELS = new Map<string, string>();
let labelVersion = 0;
const labelListeners = new Set<() => void>();

function notifyLabels() {
  labelVersion += 1;
  for (const fn of labelListeners) fn();
}

function subscribeLabels(fn: () => void) {
  labelListeners.add(fn);
  return () => {
    labelListeners.delete(fn);
  };
}

function labelSnapshot() {
  return labelVersion;
}

async function ensureLabels(types: string[]): Promise<void> {
  // 先归一化：手写表和语言表都按小写注册名索引
  const wanted = Array.from(new Set(types.map(bareName)));
  // 手写表里已经有的不用问后端
  const missing = wanted.filter((type) => !ITEM_NAMES[type] && !ITEM_LABELS.has(type));
  if (missing.length === 0) return;
  try {
    const labels = await invoke<Record<string, string>>("item_labels", { types: missing });
    let added = false;
    for (const [type, label] of Object.entries(labels)) {
      if (!ITEM_LABELS.has(type)) added = true;
      ITEM_LABELS.set(type, label);
    }
    if (added) notifyLabels();
  } catch {
    // 读不到就退回注册名，不影响槽位显示
  }
}

/** 拿中文名：手写表优先（立刻可用），其次后端语言表，最后注册名。 */
function itemLabel(item: InvItem): string {
  const bare = bareName(item.type);
  return ITEM_NAMES[bare] || ITEM_LABELS.get(bare) || item.name || shortName(item.type);
}

/**
 * 物品图标的进程内缓存：类型 → 最终可用的地址。
 *
 * 切换服务器时整棵背包树会重新挂载，没有缓存的话每个图标都要重新走一遍
 * 「item → block → 备用 CDN」的失败尝试，先空一下再逐个冒出来。
 *
 * 只记成功的那一条：失败不落缓存 —— 贴图服务器抖一下不该让某个物品
 * 在本次运行里永久变成占位符，见 `ItemIcon` 的重试。
 */
const ICON_CACHE = new Map<string, string>();

/** 全部候选都失败后，隔多久从第一个候选重新试一轮。 */
const ICON_RETRY_MS = 3_000;

/** 图标出来时的那一下淡入：从 0 关键帧起播，切换服务器重新挂载也会重播。 */
const ICON_FADE_SX = {
  "@keyframes xclItemFadeIn": {
    from: { opacity: 0 },
    to: { opacity: 1 },
  },
} as const;

/** MC 风格槽位：内凹 + 内边框，贴近原版背包；底色与阴影都跟主题走，不写死黑色。 */
const SLOT_STYLE = {
  width: "100%",
  aspectRatio: "1",
  position: "relative",
  border: "1px solid",
  borderColor: "divider",
  bgcolor: "surface.paper",
  boxShadow: (t: import("@mui/material/styles").Theme) =>
    `inset 0 1px 3px ${t.palette.mode === "dark" ? "rgba(0,0,0,0.45)" : "rgba(0,0,0,0.14)"}`,
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  overflow: "hidden",
};

/** 单个槽位的物品图标：候选地址依次尝试，全失败降级成物品 ID 文字。 */
function ItemIcon({ type, name, order }: { type: string; name?: string; order: number }) {
  const candidates = mcTextureUrls(type);
  const cached = ICON_CACHE.get(type);
  // 缓存命中就直接从能用的那一条开始，不用再把前面几个 404 试一遍
  const [idx, setIdx] = useState(() => {
    const hit = cached ? candidates.indexOf(cached) : -1;
    return hit >= 0 ? hit : 0;
  });
  /** 图解码完成没有：没完成先不占像素，完成后淡入 */
  const [ready, setReady] = useState(false);
  // 候选顺序是 item → block → item(备用 CDN) → block(备用 CDN)：
  // 奇数下标说明贴图来自 block/，是方块。原版物品栏里方块四周留白、
  // 不顶满格子，这里按同样观感缩一点。
  const isBlock = idx % 2 === 1;

  // 候选全试完还没成：不摆文字占位，保持转圈并隔一会儿从头再试。
  // 贴图服务器偶尔 404/超时是常态，用物品 ID 兜底会让人以为这格就是这样。
  const waiting = idx >= candidates.length;
  useEffect(() => {
    if (!waiting) return;
    const timer = window.setTimeout(() => setIdx(0), ICON_RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [waiting]);

  return (
    <Box
      sx={{
        width: "100%",
        height: "100%",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      {waiting ? (
        <CircularProgress size={18} thickness={5} sx={{ color: "primary.main" }} />
      ) : (
        <Box
          component="img"
          src={candidates[idx]}
          alt={name || type}
          draggable={false}
          decoding="async"
          ref={(node: HTMLImageElement | null) => {
            // 图可能在挂载前就已经解码完（浏览器缓存命中），这时 onLoad 不会再触发
            if (node?.complete && node.naturalWidth > 0 && !ready) setReady(true);
          }}
          onLoad={() => {
            ICON_CACHE.set(type, candidates[idx]);
            setReady(true);
          }}
          onError={() => {
            setReady(false);
            setIdx(idx + 1);
          }}
          sx={{
            width: "100%",
            height: "100%",
            objectFit: "contain",
            imageRendering: "pixelated",
            userSelect: "none",
            boxSizing: "border-box",
            p: isBlock ? "8%" : 0,
            opacity: ready ? 1 : 0,
            // 每次挂载、每次换图都从 0 淡入；参数和面板其它淡入共用一份。
            // 按槽位顺序每个晚 `ITEM_FADE.stagger`，几十个图标就是一格一格冒出来。
            animation: ready
              ? `xclItemFadeIn ${CONTENT_FADE.duration}ms ${EASE.outFluent} both`
              : "none",
            animationDelay: `${order * ITEM_FADE.stagger}ms`,
            ...ICON_FADE_SX,
          }}
        />
      )}
    </Box>
  );
}

/** 物品槽：图标 + 数量角标，空槽只有暗底。`order` 决定淡入的先后 */
function Slot({ item, order }: { item: InvItem | undefined; order: number }) {
  // 中文名是异步取回来的：订阅版本号，名字到了原地重渲染一次
  useSyncExternalStore(subscribeLabels, labelSnapshot);
  if (!item) return <Box sx={SLOT_STYLE} />;
  return (
    <Tooltip title={itemLabel(item)} arrow placement="top">
      <Box sx={{ ...SLOT_STYLE }}>
        <ItemIcon
          key={`${item.type}:${item.amount}`}
          type={item.type}
          name={item.name}
          order={order}
        />
      {item.amount > 1 && (
        <Typography
          sx={{
            position: "absolute",
            right: 1,
            bottom: 0,
            fontSize: 9,
            fontWeight: 700,
            color: "#fff",
            lineHeight: 1,
            textShadow: "1px 1px 0 #000, -1px 1px 0 #000, 1px -1px 0 #000, -1px -1px 0 #000",
          }}
        >
          {item.amount}
        </Typography>
      )}
      </Box>
    </Tooltip>
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <Typography sx={{ fontSize: 10, color: "text.secondary", mb: 0.3, display: "block" }}>
      {children}
    </Typography>
  );
}

/** 9 列一排的格子行。`orderOf` 给出这一行里每个槽位的淡入序号（空槽没有）。 */
function SlotRow({
  slots,
  bySlot,
  orderOf,
}: {
  slots: number[];
  bySlot: Map<number, InvItem>;
  orderOf: Map<number, number>;
}) {
  return (
    <Box sx={{ display: "grid", gridTemplateColumns: "repeat(9, minmax(0, 1fr))", gap: "4px" }}>
      {slots.map((s) => (
        <Slot key={s} item={bySlot.get(s)} order={orderOf.get(s) ?? 0} />
      ))}
    </Box>
  );
}

/**
 * 玩家背包 GUI：主背包 9×3（9-35）+ 快捷栏 9×1（0-8）+ 盔甲（100-103）+ 副手（40）。
 * 末影箱单独再渲染一份（槽位同样从 0 起）。
 */
export default function InventoryGui({
  items,
  title,
}: {
  items: InvItem[];
  title?: string;
}) {
  const bySlot = new Map<number, InvItem>();
  for (const it of items) bySlot.set(it.slot, it);

  // 中文名按当前这批物品补齐；按类型拼成 key 是为了不要每次渲染都发请求
  const typesKey = Array.from(new Set(items.map((it) => it.type))).join("|");
  useEffect(() => {
    void ensureLabels(typesKey ? typesKey.split("|") : []);
  }, [typesKey]);

  const main: number[] = [];
  for (let i = 9; i < 36; i++) main.push(i);
  const hotbar = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const armor = [100, 101, 102, 103];

  /*
   * 淡入序号只发给「有东西的格子」：空的暗格本来就没什么可淡入，
   * 让它们也占一个序号会白白把后面的物品往后拖（背包半空时尤其明显）。
   */
  const orderOf = new Map<number, number>();
  let seq = 0;
  for (const s of [...main, ...hotbar, ...armor, 40]) {
    if (bySlot.has(s)) orderOf.set(s, seq++);
  }

  return (
    <Box>
      {title && (
        <Typography sx={{ fontSize: 13, fontWeight: 700, mb: 1 }}>{title}</Typography>
      )}
      <Box sx={{ display: "flex", gap: 2 }}>
        <Box sx={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 1 }}>
          <Box>
            <Label>主背包</Label>
            <SlotRow slots={main} bySlot={bySlot} orderOf={orderOf} />
          </Box>
          <Box>
            <Label>快捷栏</Label>
            <SlotRow slots={hotbar} bySlot={bySlot} orderOf={orderOf} />
          </Box>
        </Box>
        <Box sx={{ display: "flex", flexDirection: "column", gap: 1, width: 120, flexShrink: 0 }}>
          <Label>盔甲</Label>
          <Box sx={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0,1fr))", gap: "4px" }}>
            {armor.map((s) => (
              <Slot key={s} item={bySlot.get(s)} order={orderOf.get(s) ?? 0} />
            ))}
          </Box>
          <Label>副手</Label>
          <Box sx={{ width: "50%" }}>
            <Slot item={bySlot.get(40)} order={orderOf.get(40) ?? 0} />
          </Box>
        </Box>
      </Box>
    </Box>
  );
}
