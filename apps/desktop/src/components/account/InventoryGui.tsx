import { useState } from "react";
import { Box, Typography } from "@mui/material";
import { mcTextureUrls } from "../../lib/mcIcon";

export type InvItem = {
  slot: number;
  type: string;
  amount: number;
  name?: string;
};

function shortName(type: string) {
  return type.toLowerCase().replace(/_/g, " ");
}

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
function ItemIcon({ type, name }: { type: string; name?: string }) {
  const candidates = mcTextureUrls(type);
  const [idx, setIdx] = useState(0);
  // 候选顺序是 item → block → item(备用 CDN) → block(备用 CDN)：
  // 奇数下标说明贴图来自 block/，是方块。原版物品栏里方块四周留白、
  // 不顶满格子，这里按同样观感缩一点。
  const isBlock = idx % 2 === 1;

  const exhausted = idx >= candidates.length;
  return (
    <Box sx={{ width: "100%", height: "100%", display: "flex", alignItems: "center", justifyContent: "center" }}>
      {exhausted ? (
        <Typography
          sx={{
            fontSize: 7,
            lineHeight: 1.1,
            textAlign: "center",
            px: 0.3,
            wordBreak: "break-all",
            color: "text.secondary",
          }}
          title={name || shortName(type)}
        >
          {shortName(type)}
        </Typography>
      ) : (
        <Box
          component="img"
          src={candidates[idx]}
          alt={name || type}
          draggable={false}
          decoding="async"
          onError={() => setIdx((i) => i + 1)}
          sx={{
            width: "100%",
            height: "100%",
            objectFit: "contain",
            imageRendering: "pixelated",
            userSelect: "none",
            boxSizing: "border-box",
            p: isBlock ? "8%" : 0,
          }}
        />
      )}
    </Box>
  );
}

/** 物品槽：图标 + 数量角标，空槽只有暗底。 */
function Slot({ item }: { item: InvItem | undefined }) {
  if (!item) return <Box sx={SLOT_STYLE} />;
  return (
    <Box sx={{ ...SLOT_STYLE }} title={item.name || shortName(item.type)}>
      <ItemIcon key={`${item.type}:${item.amount}`} type={item.type} name={item.name} />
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
  );
}

function Label({ children }: { children: React.ReactNode }) {
  return (
    <Typography sx={{ fontSize: 10, color: "text.secondary", mb: 0.3, display: "block" }}>
      {children}
    </Typography>
  );
}

/** 9 列一排的格子行。 */
function SlotRow({ slots, bySlot }: { slots: number[]; bySlot: Map<number, InvItem> }) {
  return (
    <Box sx={{ display: "grid", gridTemplateColumns: "repeat(9, minmax(0, 1fr))", gap: "4px" }}>
      {slots.map((s) => (
        <Slot key={s} item={bySlot.get(s)} />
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

  const main: number[] = [];
  for (let i = 9; i < 36; i++) main.push(i);
  const hotbar = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const armor = [100, 101, 102, 103];

  return (
    <Box>
      {title && (
        <Typography sx={{ fontSize: 13, fontWeight: 700, mb: 1 }}>{title}</Typography>
      )}
      <Box sx={{ display: "flex", gap: 2 }}>
        <Box sx={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 1 }}>
          <Box>
            <Label>主背包</Label>
            <SlotRow slots={main} bySlot={bySlot} />
          </Box>
          <Box>
            <Label>快捷栏</Label>
            <SlotRow slots={hotbar} bySlot={bySlot} />
          </Box>
        </Box>
        <Box sx={{ display: "flex", flexDirection: "column", gap: 1, width: 120, flexShrink: 0 }}>
          <Label>盔甲</Label>
          <Box sx={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0,1fr))", gap: "4px" }}>
            {armor.map((s) => (
              <Slot key={s} item={bySlot.get(s)} />
            ))}
          </Box>
          <Label>副手</Label>
          <Box sx={{ width: "50%" }}>
            <Slot item={bySlot.get(40)} />
          </Box>
        </Box>
      </Box>
    </Box>
  );
}
