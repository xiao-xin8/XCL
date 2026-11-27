/**
 * 房间页：左「房间信息」、右「在线成员」。
 *
 * 左边是这间房的档案（房号、密码、版本、人数上限、状态、进服地址），
 * 右边是此刻在隧道里的设备（本机 / 房主 / 成员 / 服务器）。
 *
 * 两栏都是 `SettingGroup`（Paper），所以入场时各自成块落下；页面本身的切换
 * 由外层 `PageTransition` 负责。
 *
 * 端口不在这里改 —— 房主点「房间设置」进整页子页，端口、人数上限、房名
 * 都在那边，改完由长轮询推送回来，两边不会各显示一套。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Box,
  Button,
  Chip,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  Paper,
  Stack,
  Typography,
  alpha,
} from "@mui/material";
import { invoke } from "@tauri-apps/api/core";
import type { Theme } from "@mui/material/styles";

import { formatLatency } from "../../lib/format";
import { toAppError, type AccountAppearance } from "../../lib/types";
import { playEnterElements } from "../../motion/pageMotion";
import { PULSE } from "../../motion/tokens";
import SettingGroup from "../settings/SettingGroup";
import { TYPE } from "../../type";
import { BigCopy, ROOM_CHIP_SX } from "./shared";
import type { ConnectDevice, ConnectState } from "./types";
import type { RoomSummary } from "../../lib/rooms";

/**
 * 设备身份 → 颜色。只走主题里的状态色，不引新色板。
 *
 * 不写成 `Record<kind, "success.main">` 那种字符串路径：头像要把同一个颜色
 * 既当字色又当 16% 底纹，拿 `Theme` 里的真值最省事。
 */
function deviceColor(theme: Theme, kind: ConnectDevice["kind"]): string {
  switch (kind) {
    case "self":
      return theme.palette.success.main;
    case "host":
      return theme.palette.warning.main;
    case "player":
      return theme.palette.info.main;
    default:
      return theme.palette.text.disabled;
  }
}

/**
 * 左右两列各自滚动。
 *
 * 房间页不整页滚：左边「信息 + 操作」、右边「在线成员」各自 `overflowY: auto`，
 * 成员多的时候不会把左边一起拖着滚。
 */
const COLUMN_SX = {
  minHeight: 0,
  overflowY: "auto",
  scrollbarGutter: "stable",
  display: "flex",
  flexDirection: "column",
  gap: 1.5,
  pr: 0.5,
  pb: 1,
  "& > *": { flexShrink: 0 },
} as const;

/** 小标签统一走 `shared` 里的 `ROOM_CHIP_SX`（概览页也用同一套）。 */

/** 一个数字结论（端口 / 密码），给「进服」那张卡用。 */
function Stat(props: { label: string; value: string; hint?: string }) {
  return (
    <Box sx={{ minWidth: 0 }}>
      <Typography sx={{ fontSize: 11, color: "text.secondary" }}>{props.label}</Typography>
      <Typography
        sx={{
          fontSize: 18,
          fontWeight: 700,
          lineHeight: 1.35,
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {props.value}
      </Typography>
      {props.hint && (
        <Typography sx={{ fontSize: 11, color: "text.secondary", lineHeight: 1.5 }}>
          {props.hint}
        </Typography>
      )}
    </Box>
  );
}

export function RoomPage(props: {
  state: ConnectState;
  roomNo: string | null;
  password: string;
  /** 云端那份房间档案；还没拉回来时为 null */
  room: RoomSummary | null;
  onExit: () => void;
  onSettings: () => void;
}) {
  const { state, roomNo, password, room, onExit, onSettings } = props;
  const isHost = state.role === "host";
  const failed = state.phase === "failed";
  const connected = state.phase === "connected";
  const dot = failed ? "error.main" : connected && state.online ? "success.main" : "warning.main";

  // 退出房间一律二次确认：离开页面不算退房，只有这里点确认才是真的退出
  const [exitOpen, setExitOpen] = useState(false);

  /**
   * 本机那一行用自己的账号头像。
   *
   * 隧道里只认得主机名，但要认「我」这件事不必靠名字：本机就是当前登录的账号，
   * 头像也该是账号管理里那张。拿不到（没登录 / 没设头像 / 接口挂了）就退回名字首字。
   */
  const [selfAvatar, setSelfAvatar] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    void invoke<AccountAppearance>("connect_account_appearance")
      .then((appearance) => {
        if (alive) setSelfAvatar(appearance.avatarUrl || null);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  // 成员是轮询回来的：只让新出现的几行补一次动画，已经渲染的不重播
  const deviceBoxRef = useRef<HTMLDivElement>(null);
  const shownDevices = useRef(0);
  useEffect(() => {
    const box = deviceBoxRef.current;
    const count = state.devices.length;
    if (box && count > shownDevices.current) {
      const added = Array.from(box.children)
        .slice(shownDevices.current)
        .filter((el): el is HTMLElement => el instanceof HTMLElement);
      playEnterElements(added);
    }
    shownDevices.current = count;
  }, [state.devices.length]);

  // 联机日志：排障材料，原样给 + 一键复制
  const [logOpen, setLogOpen] = useState(false);
  const [logText, setLogText] = useState<string | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const openLog = () => {
    setLogOpen(true);
    setLogText(null);
    setLogError(null);
    void invoke<string>("connect_log")
      .then((text) => setLogText(text))
      .catch((err: unknown) => setLogError(toAppError(err, "读取联机日志").message));
  };

  const quit = useCallback(() => {
    void invoke("connect_stop");
    onExit();
  }, [onExit]);

  const version = room
    ? [room.loader, room.gameVersion].filter(Boolean).join(" ")
    : "";

  const shareText = roomNo
    ? password
      ? `房间号 ${roomNo}，密码 ${password}`
      : `房间号 ${roomNo}，没有密码，直接进`
    : "";

  return (
    <>
      <Box
        sx={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: "minmax(0, 1fr) 320px",
          gap: 1.5,
          alignItems: "stretch",
          // 窄窗口（最小 900）时右栏让到 280，不要挤掉左边
          "@media (max-width: 1000px)": { gridTemplateColumns: "minmax(0, 1fr) 280px" },
        }}
      >
        {/* ---------- 左列：房间头部 + 进服 + 操作（自己滚） ---------- */}
        <Box sx={COLUMN_SX}>
          {/*
            房间头部：封面垫底、压一层蒙版，房名 / 房号 / 版本 / 状态都摆在同一张卡上。
            房间信息不该是「字段名 + 值」排一列 —— 那读起来像设置页，
            这里要的是「我进了哪个房间」一眼就懂。
          */}
          <Paper
            variant="outlined"
            sx={{ position: "relative", overflow: "hidden", flexShrink: 0 }}
          >
            {/*
              光晕只用主题色。
              之前是拿房间封面 `blur(24px)` 当底 —— 封面偏蓝 / 偏绿的图会漏出一层
              跟整个界面完全无关的冷色光晕，看着像串了别的东西。封面只留在左边缩略图里。
            */}
            <Box
              sx={{
                position: "absolute",
                inset: 0,
                background: (t) =>
                  `radial-gradient(90% 90% at 8% 0%, ${alpha(t.palette.primary.main, 0.6)} 0%, transparent 68%), ` +
                  `radial-gradient(80% 80% at 100% 100%, ${alpha(t.palette.primary.dark, 0.16)} 0%, transparent 70%)`,
              }}
            />
            {/* 蒙版：光晕只留在边角，别把字压糊 */}
            <Box
              sx={{
                position: "absolute",
                inset: 0,
                background: (t) =>
                  `linear-gradient(180deg, ${alpha(t.palette.background.paper, 0.38)} 0%, ${alpha(t.palette.background.paper, 0.88)} 100%)`,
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
                {room?.coverUrl ? (
                  <Box
                    component="img"
                    src={room.coverUrl}
                    alt=""
                    sx={{
                      width: 68,
                      height: 68,
                      flexShrink: 0,
                      borderRadius: "24px",
                      objectFit: "cover",
                      boxShadow: 1,
                    }}
                  />
                ) : (
                  <Box
                    sx={{
                      width: 68,
                      height: 68,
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
                    {Array.from(room?.name ?? "房")[0] ?? "房"}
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
                    {room?.name ?? "正在读取房间…"}
                  </Typography>
                  <Typography sx={{ fontSize: 12, color: "text.secondary", mt: 0.25 }}>
                    {[
                      room?.ownerName ? `房主 ${room.ownerName}` : null,
                      isHost ? "你的房间" : null,
                    ]
                      .filter(Boolean)
                      .join(" · ") || "—"}
                  </Typography>
                </Box>
              </Stack>

              {/* 版本 / 人数 / 密码要求：一行小标签，不占行高 */}
              <Stack direction="row" sx={{ flexWrap: "wrap", gap: 0.75 }}>
                {version && <Chip size="small" label={version} sx={ROOM_CHIP_SX} />}
                {room && <Chip size="small" label={`上限 ${room.maxPlayers} 人`} sx={ROOM_CHIP_SX} />}
                {room && (
                  <Chip
                    size="small"
                    label={room.private ? "需要密码" : "无需密码"}
                    sx={ROOM_CHIP_SX}
                  />
                )}
              </Stack>

              {/* 房号：这一页最该被一眼看见的东西 */}
              <Box
                sx={{
                  display: "flex",
                  alignItems: "center",
                  gap: 1.5,
                  px: 2,
                  py: 1.25,
                  borderRadius: "24px",
                  bgcolor: (t) => alpha(t.palette.primary.main, 0.28),
                }}
              >
                <Box sx={{ flex: 1, minWidth: 0 }}>
                  <Typography
                    sx={{ fontSize: 11, color: "text.secondary", letterSpacing: 1 }}
                  >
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
                    {roomNo ?? "—"}
                  </Typography>
                </Box>
                {roomNo && (
                  <Button
                    size="small"
                    variant="contained"
                    onClick={() => void navigator.clipboard?.writeText(roomNo)}
                  >
                    复制
                  </Button>
                )}
              </Box>

              {/* 状态条：连没连上、几个人、走的哪条路 */}
              <Stack
                direction="row"
                sx={{ alignItems: "center", flexWrap: "wrap", gap: 1, rowGap: 0.5 }}
              >
                <Box
                  sx={{
                    width: 7,
                    height: 7,
                    borderRadius: "50%",
                    flexShrink: 0,
                    bgcolor: dot,
                    // 连上之前呼吸一下，表示还在连；时长和最低透明度统一走 tokens
                    animation:
                      failed || connected
                        ? "none"
                        : `xcl-pulse ${PULSE.duration}ms ease-in-out infinite`,
                    "@keyframes xcl-pulse": {
                      "0%,100%": { opacity: 1 },
                      "50%": { opacity: PULSE.minOpacity },
                    },
                  }}
                />
                <Typography sx={{ fontSize: 13, fontWeight: 600 }}>{state.label}</Typography>
                <Typography sx={{ fontSize: 11.5, color: "text.secondary" }}>
                  {[
                    `${state.players + 1} 人在房间`,
                    state.bestLatencyMs != null ? formatLatency(state.bestLatencyMs) : null,
                    state.bestLatencyMs != null ? (state.viaRelay ? "经中继" : "点对点") : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </Typography>
              </Stack>

              {failed && state.error && (
                <Typography sx={{ fontSize: 12, color: "error.main", lineHeight: 1.6 }}>
                  {state.error}
                </Typography>
              )}
            </Box>
          </Paper>

          {/* 进服：客人看地址、房主看端口 —— 一块专门的地方，不混在信息里 */}
          <Paper variant="outlined" sx={{ flexShrink: 0, overflow: "hidden" }}>
            <Box
              sx={{
                bgcolor: "primary.light",
                px: 2,
                pt: 1.25,
                pb: 1,
              }}
            >
              <Typography sx={{ ...TYPE.group, color: "text.primary" }}>
                {isHost ? "好友怎么进来" : "怎么进游戏"}
              </Typography>
            </Box>
            <Box sx={{ px: 2, py: 1.75 }}>
              {isHost ? (
                <Stack direction="row" spacing={4}>
                  <Stat
                    label="游戏端口"
                    value={state.mcPort ? String(state.mcPort) : "未设置"}
                    hint={state.mcPort ? undefined : "去「房间设置」里扫一次或手填"}
                  />
                  <Stat
                    label="密码"
                    value={room ? (room.private ? password || "已设置" : "无") : "—"}
                    hint={room?.private ? "发给想请的人" : "谁都能进"}
                  />
                </Stack>
              ) : (
                <>
                  <Typography
                    sx={{
                      fontSize: 16,
                      fontWeight: 600,
                      fontFamily: "ui-monospace, Consolas, monospace",
                      userSelect: "all",
                      wordBreak: "break-all",
                      lineHeight: 1.5,
                    }}
                  >
                    {state.localAddress ?? "正在分配地址…"}
                  </Typography>
                  <Stack
                    direction="row"
                    sx={{ mt: 1.25, alignItems: "center", gap: 1, flexWrap: "wrap" }}
                  >
                    <Button
                      size="small"
                      variant="outlined"
                      disabled={!state.localAddress}
                      onClick={() =>
                        void navigator.clipboard?.writeText(state.localAddress ?? "")
                      }
                    >
                      复制地址
                    </Button>
                    <Typography sx={{ fontSize: 11.5, color: "text.secondary" }}>
                      游戏里「多人游戏 → 直接连接」粘这个地址
                    </Typography>
                  </Stack>
                </>
              )}
            </Box>
          </Paper>

          {/* ---------- 左列下：操作 ---------- */}
          <SettingGroup title="操作">
            <Box sx={{ px: 2, py: 1.5 }}>
              <Stack direction="row" sx={{ gap: 1, flexWrap: "wrap" }}>
                {isHost && (
                  <Button variant="outlined" size="small" onClick={onSettings}>
                    房间设置
                  </Button>
                )}
                <Button variant="outlined" size="small" onClick={openLog}>
                  日志
                </Button>
                <Box sx={{ flex: 1 }} />
                <Button
                  variant="outlined"
                  size="small"
                  color="error"
                  onClick={() => setExitOpen(true)}
                >
                  退出房间
                </Button>
              </Stack>

              {shareText && (
                <BigCopy text={shareText} label="复制房号" copiedLabel="已复制，发给好友吧" />
              )}
            </Box>
          </SettingGroup>
        </Box>

        {/* ---------- 右列：在线成员（自己滚） ---------- */}
        <Box sx={COLUMN_SX}>
        <SettingGroup
          title="在线成员"
          desc={state.devices.length > 0 ? `${state.players + 1} 人在房间` : undefined}
        >
          <Box sx={{ px: 2, py: 1.25 }}>
            {state.devices.length === 0 ? (
              <Typography sx={{ fontSize: 12.5, color: "text.secondary", lineHeight: 1.7 }}>
                {isHost ? "还没有人加入，把房号发出去吧。" : "正在连到房主…"}
              </Typography>
            ) : (
              <Box ref={deviceBoxRef}>
                {state.devices.map((device) => (
                  <Stack
                    key={`${device.kind}-${device.address ?? device.name}`}
                    direction="row"
                    sx={{ gap: 1.25, alignItems: "center", py: 0.8 }}
                  >
                    {/* 本机用账号头像；别人的设备没有账号信息，退回名字首字 */}
                    {device.kind === "self" && selfAvatar ? (
                      <Box
                        component="img"
                        src={selfAvatar}
                        alt=""
                        onError={() => setSelfAvatar(null)}
                        sx={{
                          width: 30,
                          height: 30,
                          borderRadius: "50%",
                          flexShrink: 0,
                          objectFit: "cover",
                        }}
                      />
                    ) : (
                      <Box
                        sx={(t) => ({
                          width: 30,
                          height: 30,
                          borderRadius: "50%",
                          flexShrink: 0,
                          display: "grid",
                          placeItems: "center",
                          bgcolor: alpha(deviceColor(t, device.kind), 0.16),
                          color: deviceColor(t, device.kind),
                          fontSize: 12.5,
                          fontWeight: 700,
                        })}
                      >
                        {Array.from(device.name)[0] ?? "?"}
                      </Box>
                    )}
                    <Box sx={{ flex: 1, minWidth: 0 }}>
                      <Typography
                        sx={{
                          fontSize: 13,
                          fontWeight: 600,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {device.name}
                      </Typography>
                      <Typography sx={{ fontSize: 11, color: "text.secondary" }}>
                        {device.label}
                        {device.address ? ` · ${device.address}` : ""}
                      </Typography>
                    </Box>
                    <Typography
                      sx={{
                        fontSize: 11.5,
                        color: "text.secondary",
                        flexShrink: 0,
                        fontVariantNumeric: "tabular-nums",
                      }}
                    >
                      {device.latencyMs == null
                        ? "—"
                        : `${formatLatency(device.latencyMs)}${device.viaRelay ? " 中继" : ""}`}
                    </Typography>
                  </Stack>
                ))}
              </Box>
            )}
          </Box>
        </SettingGroup>
        </Box>
      </Box>

      {/* 退出房间 = 真的离开这间房，一律二次确认 */}
      <Dialog open={exitOpen} onClose={() => setExitOpen(false)} maxWidth="xs" fullWidth>
        <DialogTitle sx={{ fontSize: 16, fontWeight: 700 }}>退出房间？</DialogTitle>
        <DialogContent>
          <DialogContentText sx={{ fontSize: 13 }}>
            {isHost && state.players > 0
              ? `你是房主，房间里还有 ${state.players} 个人。你退出之后，进服地址指向的这台机器就没了，他们会被游戏断开。房间本身会留着，下次进入还是同一个房号。`
              : isHost
                ? "退出之后这间房会显示为离线，房里的人也进不来；房间本身会留着，下次进入还是同一个房号。"
                : "退出之后你就离开这间房了。房间还在，随时可以用房号再进来。"}
          </DialogContentText>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setExitOpen(false)}>取消</Button>
          <Button
            variant="contained"
            color="error"
            onClick={() => {
              setExitOpen(false);
              quit();
            }}
          >
            退出
          </Button>
        </DialogActions>
      </Dialog>

      {/* 联机日志 */}
      <Dialog open={logOpen} onClose={() => setLogOpen(false)} maxWidth="md" fullWidth>
        <DialogTitle sx={{ fontSize: 16, fontWeight: 700, pb: 1 }}>联机日志</DialogTitle>
        <DialogContent sx={{ pb: 1 }}>
          {logError && (
            <DialogContentText sx={{ fontSize: 13, color: "error.main" }}>{logError}</DialogContentText>
          )}
          {!logError && logText === null && (
            <DialogContentText sx={{ fontSize: 13 }}>正在读取…</DialogContentText>
          )}
          {!logError && logText !== null && (
            <Box
              component="pre"
              sx={{
                m: 0,
                p: 1.5,
                height: "52vh",
                overflow: "auto",
                scrollbarGutter: "stable",
                fontSize: 11.5,
                lineHeight: 1.6,
                fontFamily: "ui-monospace, Consolas, monospace",
                bgcolor: (t) => alpha(t.palette.text.primary, 0.04),
                borderRadius: 1,
                whiteSpace: "pre-wrap",
                wordBreak: "break-all",
              }}
            >
              {logText.trim() || "（日志是空的）"}
            </Box>
          )}
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setLogOpen(false)}>关闭</Button>
          <Button
            variant="contained"
            disabled={!logText}
            onClick={() => {
              if (logText) void navigator.clipboard?.writeText(logText);
              setLogOpen(false);
            }}
          >
            复制全部
          </Button>
        </DialogActions>
      </Dialog>
    </>
  );
}
