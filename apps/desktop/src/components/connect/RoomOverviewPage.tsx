/**
 * 房间概览（整页子页）。
 *
 * 从大厅点任意一行进来 —— 不管这间房是谁的 —— 先看清再决定：
 * 房名、房号、房主、游戏版本 / 加载器、在线人数、人数上限、要不要密码。
 *
 * 以前大厅点一行直接落到「加入房间」，那两个框之外什么信息都没有：
 * 版本对不对、能不能进、房主在不在，全得靠猜。概览页就是补这一步。
 *
 * 自己的房间在概览页上是「开房进入」，别人的是「加入房间」；
 * 删除也在这一页，不占大厅行内的位置。
 */
import { useEffect, useState } from "react";
import {
  Box,
  Button,
  Chip,
  Paper,
  Stack,
  TextField,
  Typography,
  alpha,
} from "@mui/material";

import { BUTTON_SX } from "../../lib/buttons";
import { roomGet, roomVersionLabel, type RoomSummary } from "../../lib/rooms";
import SettingGroup from "../settings/SettingGroup";
import { DangerRow } from "../settings/controls";
import { ROOM_CHIP_SX } from "./shared";

export function RoomOverviewPage(props: {
  /** 从列表带过来的档案，先渲染；页面自己再拉一次最新的在线状态 */
  room: RoomSummary;
  /** 本地是否已经开着这间房 */
  openHere: boolean;
  busy: boolean;
  /** 开房 / 加入失败的原因（原样给后端那句） */
  error: string | null;
  /** 登录 + 联机组件都就绪：只有这时才给「进入 / 加入」按钮 */
  canPlay: boolean;
  needLogin: boolean;
  onNeedLogin: () => void;
  onNeedModule: () => void;
  onJoin: (password: string) => void;
  onOpen: () => void;
  onDelete: () => void;
  /** 自己的房间：进「房间设置」（和创建房间共用同一张表单） */
  onSettings: () => void;
}) {
  const {
    room,
    openHere,
    busy,
    error,
    canPlay,
    needLogin,
    onNeedLogin,
    onNeedModule,
    onJoin,
    onOpen,
    onDelete,
    onSettings,
  } = props;

  // 列表可能是几十秒前缓存的：进来先拉一次真实在线状态
  const [live, setLive] = useState(room);
  useEffect(() => {
    let alive = true;
    void roomGet(room.no)
      .then((next) => {
        if (alive) setLive(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [room.no]);

  const [password, setPassword] = useState("");
  const [confirmDelete, setConfirmDelete] = useState(false);

  const isOwn = live.mine;
  const version = roomVersionLabel(live);

  const status = isOwn
    ? openHere
      ? "已进入"
      : live.online
        ? "上次未退出"
        : "未进入"
    : live.online
      ? live.ready
        ? "在线"
        : "在线，还没开好游戏端口"
      : "离线";

  const players =
    live.online && live.players > 0 ? `${live.players + 1} / ${live.maxPlayers}` : `0 / ${live.maxPlayers}`;

  return (
    <>
      {/*
        房间头部：和房间页同一套「光晕 + 封面 + 房号」。
        光晕只用主题色 —— 拿封面做底会漏出封面自己的冷色，跟界面不是一套。
      */}
      <Paper variant="outlined" sx={{ position: "relative", overflow: "hidden" }}>
        <Box
          sx={{
            position: "absolute",
            inset: 0,
            background: (t) =>
              `radial-gradient(90% 90% at 8% 0%, ${alpha(t.palette.primary.main, 0.6)} 0%, transparent 68%), ` +
              `radial-gradient(80% 80% at 100% 100%, ${alpha(t.palette.primary.dark, 0.16)} 0%, transparent 70%)`,
          }}
        />
        <Box
          sx={{
            position: "absolute",
            inset: 0,
            background: (t) =>
              `linear-gradient(180deg, ${alpha(t.palette.background.paper, 0.4)} 0%, ${alpha(t.palette.background.paper, 0.88)} 100%)`,
          }}
        />

        <Box
          sx={{
            position: "relative",
            p: 2,
            display: "flex",
            flexDirection: "column",
            gap: 1.5,
          }}
        >
          <Stack direction="row" spacing={1.75} sx={{ alignItems: "center" }}>
            {live.coverUrl ? (
              <Box
                component="img"
                src={live.coverUrl}
                alt=""
                sx={{
                  width: 72,
                  height: 72,
                  flexShrink: 0,
                  borderRadius: "24px",
                  objectFit: "cover",
                  boxShadow: 1,
                }}
              />
            ) : (
              <Box
                sx={{
                  width: 72,
                  height: 72,
                  flexShrink: 0,
                  borderRadius: "24px",
                  display: "grid",
                  placeItems: "center",
                  bgcolor: (t) => alpha(t.palette.primary.main, 0.45),
                  color: "brand.ink",
                  fontSize: 26,
                  fontWeight: 700,
                }}
              >
                {Array.from(live.name)[0] ?? "房"}
              </Box>
            )}
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography
                sx={{
                  fontSize: 20,
                  fontWeight: 700,
                  lineHeight: 1.35,
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                }}
              >
                {live.name}
              </Typography>
              <Typography sx={{ fontSize: 12, color: "text.secondary", mt: 0.25 }}>
                {[live.ownerName ? `房主 ${live.ownerName}` : null, isOwn ? "你的房间" : null]
                  .filter(Boolean)
                  .join(" · ") || "—"}
              </Typography>
            </Box>
          </Stack>

          <Stack direction="row" sx={{ flexWrap: "wrap", gap: 0.75 }}>
            {version && <Chip size="small" label={version} sx={ROOM_CHIP_SX} />}
            <Chip size="small" label={`${players} 人`} sx={ROOM_CHIP_SX} />
            <Chip
              size="small"
              label={live.private ? "需要密码" : "无需密码"}
              sx={ROOM_CHIP_SX}
            />
          </Stack>

          <Box
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 1.5,
              px: 2,
              py: 1.25,
              borderRadius: 2,
              bgcolor: (t) => alpha(t.palette.primary.main, 0.28),
            }}
          >
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography sx={{ fontSize: 11, color: "text.secondary", letterSpacing: 1 }}>
                房号
              </Typography>
              <Typography
                sx={{
                  fontSize: 26,
                  fontWeight: 700,
                  lineHeight: 1.25,
                  letterSpacing: 3,
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                {live.no}
              </Typography>
            </Box>
            <Button
              size="small"
              variant="outlined"
              onClick={() => void navigator.clipboard?.writeText(live.no)}
            >
              复制
            </Button>
          </Box>

          <Stack direction="row" sx={{ alignItems: "center", gap: 1, flexWrap: "wrap" }}>
            <Box
              sx={{
                width: 7,
                height: 7,
                borderRadius: "50%",
                flexShrink: 0,
                bgcolor: isOwn
                  ? openHere
                    ? "success.main"
                    : "text.disabled"
                  : live.online
                    ? "success.main"
                    : "text.disabled",
              }}
            />
            <Typography sx={{ fontSize: 13, fontWeight: 600 }}>{status}</Typography>
            <Typography sx={{ fontSize: 11.5, color: "text.secondary" }}>
              {isOwn ? "房间会一直留着，房主不在时显示为离线" : "房间是永久的，房主不在时先等等"}
            </Typography>
          </Stack>

          {/* 房间介绍：房主写的一段话。只在概览页看，进了房间就不再占地方 */}
          {(live.description || isOwn) && (
            <Box sx={{ borderTop: "1px solid", borderColor: "divider", pt: 1.25 }}>
              {live.description ? (
                <Typography
                  sx={{
                    fontSize: 12.5,
                    lineHeight: 1.75,
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                    color: "text.primary",
                  }}
                >
                  {live.description}
                </Typography>
              ) : (
                <Typography sx={{ fontSize: 12, color: "text.secondary" }}>
                  还没写介绍。在「房间设置 → 房间介绍」里补一段，别人进之前能先看看。
                </Typography>
              )}
            </Box>
          )}
        </Box>
      </Paper>

      <SettingGroup
        title={isOwn ? "进入" : "加入"}
        desc={
          !canPlay
            ? "房间信息可以先看，进房间要先完成上面的那一步。"
            : isOwn
              ? "进入后把房号发给好友，他们在游戏「多人游戏 → 直接连接」里进你这条地址。"
              : "点下面的按钮就会开始组网，进房后能看到进服地址。"
        }
      >
        <Box>
          {!isOwn && live.private && (
            <Box sx={{ px: 2, py: 1.25 }}>
              <TextField
                size="small"
                fullWidth
                label="房间密码"
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                placeholder="向房主索取"
                helperText="这间房设了密码"
              />
            </Box>
          )}

          <Box sx={{ px: 2, py: 1.5 }}>
            {!canPlay ? (
              /* 门槛没过的样子：房间照看，只把「进房间」换成下一步该做的事。
                 按钮和「加入房间」同宽（铺满这一栏），不要缩成一个窄条。 */
              <Box>
                <Button
                  variant="contained"
                  fullWidth
                  sx={BUTTON_SX}
                  onClick={needLogin ? onNeedLogin : onNeedModule}
                >
                  {needLogin ? "登录 / 注册" : "下载联机组件"}
                </Button>
                {error && (
                  <Typography sx={{ fontSize: 12, color: "error.main", mt: 1 }}>{error}</Typography>
                )}
              </Box>
            ) : (
            <Stack direction="row" sx={{ gap: 1 }}>
              {/*
                主按钮用 flex:1，不要用 fullWidth。
                fullWidth 是 `width:100%`，在 flex row 里会把右边那颗按钮压成一条几像素的细边
                —— 看得见一个圆角边框、看不到字。
              */}
              <Button
                variant="contained"
                sx={{ ...BUTTON_SX, flex: 1, minWidth: 0 }}
                disabled={
                  busy ||
                  (!isOwn &&
                    (!live.online || !live.ready || (live.private && password.trim().length === 0)))
                }
                onClick={() => {
                  if (isOwn) {
                    onOpen();
                    return;
                  }
                  onJoin(password.trim());
                }}
              >
                {busy ? "正在准备…" : isOwn ? (openHere ? "回到房间" : "进入房间") : "加入房间"}
              </Button>
              {isOwn && (
                <Button
                  variant="outlined"
                  sx={{ ...BUTTON_SX, flexShrink: 0 }}
                  onClick={onSettings}
                >
                  房间设置
                </Button>
              )}
            </Stack>
            )}

            {isOwn && live.online && !openHere && (
              <Typography sx={{ fontSize: 12, color: "text.secondary", mt: 1, lineHeight: 1.7 }}>
                云端还记着这间房在线，但本地没有会话 —— 多半是上次启动器没正常退出。
                直接进入会顶掉那条旧会话，不用去管它。
              </Typography>
            )}
            {!isOwn && !live.online && (
              <Typography sx={{ fontSize: 12, color: "text.secondary", mt: 1, lineHeight: 1.7 }}>
                房主不在线。房间不会消失，等他回来后再进。
              </Typography>
            )}
            {!isOwn && live.online && !live.ready && (
              <Typography sx={{ fontSize: 12, color: "text.secondary", mt: 1, lineHeight: 1.7 }}>
                房主在里面，但游戏还没「对局域网开放」，端口没报上来。
              </Typography>
            )}
            {error && (
              <Typography sx={{ fontSize: 12, color: "error.main", mt: 1 }}>{error}</Typography>
            )}
          </Box>

          {isOwn && (
            <DangerRow
              title="删除房间"
              desc="房号会一起作废，30 天内不会复用；房间里的人会被断开。"
              label="删除房间"
              confirmLabel="确认删除"
              confirming={confirmDelete}
              onAction={() => {
                if (!confirmDelete) {
                  setConfirmDelete(true);
                  return;
                }
                onDelete();
              }}
            />
          )}
        </Box>
      </SettingGroup>
    </>
  );
}
