/**
 * 大厅里的一行房间。
 *
 * 一行就是一张 `Paper` —— 页面入场动画认的就是 `MuiPaper-root`，
 * 所以每条房间会各自从上方落下、相邻错开 25ms，不需要另外标记。
 *
 * 尺寸和这一页的入口卡一致：38px 图标块、15/600 标题、12.5 灰描述、`px:2 py:2`。
 * 房间列表长得不能和同页的其他卡片是两套东西。
 *
 * 整行一律可点（`ListItemButton`，带涟漪），自己的房间也一样 ——
 * 点进去先看概览，开房 / 删除都在概览页里做。「这一行能不能点」不该取决于
 * 房间属不属于自己。行尾按钮必须吃掉点击，否则点删除会连着整行跳一次。
 */
import type { ReactNode } from "react";
import {
  Box,
  Chip,
  ListItemButton,
  Paper,
  Stack,
  Typography,
  alpha,
} from "@mui/material";
import ChevronRightOutlined from "@mui/icons-material/ChevronRightOutlined";

import { roomVersionLabel, type RoomSummary } from "../../lib/rooms";

/** 一行卡片的内边距与间距，和入口卡保持一致。 */
const CARD_BOX_SX = {
  display: "flex",
  alignItems: "center",
  gap: 1.5,
  px: 2,
  py: 2,
} as const;

/** 封面：40px 方块，和入口卡的图标块同一套（淡黄底 + 主题字）。 */
function RoomCover({ room }: { room: RoomSummary }) {
  if (room.coverUrl) {
    return (
      <Box
        component="img"
        src={room.coverUrl}
        alt=""
        sx={{
          width: 38,
          height: 38,
          flexShrink: 0,
          borderRadius: 1,
          objectFit: "cover",
          bgcolor: "action.hover",
        }}
      />
    );
  }
  return (
    <Box
      sx={{
        width: 38,
        height: 38,
        flexShrink: 0,
        borderRadius: 1,
        display: "grid",
        placeItems: "center",
        bgcolor: (t) => alpha(t.palette.primary.main, 0.35),
        color: "text.primary",
        fontSize: 15,
        fontWeight: 600,
      }}
    >
      {Array.from(room.name)[0] ?? "房"}
    </Box>
  );
}

/** 单行省略：房间名和副文案都不许换行把卡片撑高。 */
const ellipsis = {
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
} as const;

/** 正文：房名 + 房号（房号单独一块，长房名也压不掉它）+ 「版本 · 房主」。 */
function RoomBody({ room }: { room: RoomSummary }) {
  const version = roomVersionLabel(room);
  const meta = [version, room.online ? `房主 ${room.ownerName}` : "房主不在"]
    .filter(Boolean)
    .join(" · ");
  return (
    <Box sx={{ flex: 1, minWidth: 0 }}>
      <Box sx={{ display: "flex", alignItems: "baseline", gap: 1, minWidth: 0 }}>
        <Typography
          sx={{ fontSize: 15, fontWeight: 600, lineHeight: 1.5, minWidth: 0, ...ellipsis }}
        >
          {room.name}
        </Typography>
        {/* 房号是这间房唯一的「地址」：好友只会报这串数字，必须在列表上看得到 */}
        <Box
          sx={{
            flexShrink: 0,
            px: 0.75,
            borderRadius: 0.75,
            bgcolor: (t) => alpha(t.palette.primary.main, 0.45),
            color: "brand.ink",
            fontSize: 11.5,
            fontWeight: 600,
            fontVariantNumeric: "tabular-nums",
            letterSpacing: 0.5,
            lineHeight: 1.75,
          }}
        >
          {room.no}
        </Box>
      </Box>
      <Typography
        sx={{ fontSize: 12.5, color: "text.secondary", lineHeight: 1.6, ...ellipsis }}
      >
        {meta}
      </Typography>
    </Box>
  );
}

/**
 * 右侧状态：人数 / 密码 / 在线点。
 *
 * 自己的房间不看云端的 `online` —— 那个字段只有客户端正常退出才会被置 0，
 * 进程崩溃之后它会一直停在 1。用本地有没有会话判定，才不会出现
 * 「显示已开房、却怎么点都打不开」。
 */
function RoomStatus({ room, openHere }: { room: RoomSummary; openHere: boolean }) {
  const text = room.mine
    ? openHere
      ? "已进入"
      : room.online
        ? "上次未退出"
        : "未进入"
    : room.online
      ? room.players > 0
        ? `${room.players + 1} / ${room.maxPlayers} 人`
        : `${room.maxPlayers} 人上限`
      : "离线";
  const live = room.mine ? openHere : room.online;

  return (
    <Stack direction="row" sx={{ alignItems: "center", gap: 1, flexShrink: 0 }}>
      {room.private && (
        <Chip
          size="small"
          label="密码"
          sx={{
            height: 18,
            fontSize: 10.5,
            bgcolor: (t) => alpha(t.palette.primary.main, t.palette.mode === "dark" ? 0.28 : 0.55),
            color: "brand.ink",
          }}
        />
      )}
      <Typography
        sx={{
          fontSize: 11.5,
          color: "text.secondary",
          fontVariantNumeric: "tabular-nums",
          whiteSpace: "nowrap",
        }}
      >
        {text}
      </Typography>
      <Box
        sx={{
          width: 6,
          height: 6,
          borderRadius: "50%",
          flexShrink: 0,
          bgcolor: live ? "success.main" : "text.disabled",
        }}
      />
    </Stack>
  );
}

export function RoomRow(props: {
  room: RoomSummary;
  /** 本地是否正开着这间房（云端 `online` 只当参考，崩溃后会停在旧值） */
  openHere: boolean;
  onOpen: () => void;
  /** 行尾按钮：只有自己的房间有 */
  actions?: ReactNode;
}) {
  const { room, openHere, onOpen, actions } = props;

  return (
    <Paper
      variant="outlined"
      sx={{
        overflow: "hidden",
        flexShrink: 0,
        // 别人的离线房压暗；自己的房不压，否则「上次未退出」会像坏掉了
        opacity: room.mine || room.online ? 1 : 0.6,
      }}
    >
      <ListItemButton
        onClick={onOpen}
        // 行在卡片里，内部一律直角（圆角只给最外层 Paper）
        sx={{ ...CARD_BOX_SX, borderRadius: 0, gap: 1.5 }}
      >
        <RoomCover room={room} />
        <RoomBody room={room} />
        <RoomStatus room={room} openHere={openHere} />
        {actions ? (
          // 行尾按钮自己吃掉点击：这里是 div（ListItemButton），里面放按钮合法，
          // 但点删除绝不能顺带把整行点开
          <Box
            onClick={(event) => event.stopPropagation()}
            sx={{ display: "flex", alignItems: "center", gap: 0.5, flexShrink: 0 }}
          >
            {actions}
          </Box>
        ) : (
          <ChevronRightOutlined sx={{ fontSize: 20, color: "text.disabled", flexShrink: 0 }} />
        )}
      </ListItemButton>
    </Paper>
  );
}
