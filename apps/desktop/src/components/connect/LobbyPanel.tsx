/**
 * 房间大厅。
 *
 * 结构对齐这一页原有的排版：
 * - 顶部一排固定：胶囊 Tab（宽度上限和「外观 → 皮肤/披风」那条一致）+ 搜索框 +「创建房间」；
 * - 下面每个房间各自一张 `Paper`，入场时逐块落下；
 * - 两个 Tab 之间切换会整块重新挂载，入场动画重新播一遍。
 *
 * 空列表不套白卡：直接一行灰字摊在页面背景上（和 Mod / 资源包列表一致）。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import {
  Box,
  Button,
  Dialog,
  DialogActions,
  DialogContent,
  DialogContentText,
  DialogTitle,
  IconButton,
  LinearProgress,
  Stack,
  TextField,
  Tooltip,
  Typography,
} from "@mui/material";
import DeleteOutlineOutlined from "@mui/icons-material/DeleteOutlineOutlined";

import { BUTTON_SX } from "../../lib/buttons";
import { toAppError, type AppError } from "../../lib/types";
import { playEnterElements } from "../../motion/pageMotion";
import PageTransition from "../../motion/PageTransition";
import { roomDelete, roomsList, roomsMine, type RoomSummary } from "../../lib/rooms";
import ErrorState from "../ErrorState";
import Loading from "../Loading";
import PillTabs from "../PillTabs";
import { RoomRow } from "./RoomRow";

type Tab = "public" | "mine";

const TABS = [
  { value: "public", label: "公开大厅" },
  { value: "mine", label: "我的房间" },
] as const;

/** 顶部控件的统一高度（和搜索框、按钮对齐）。 */
const CONTROL_H = 40;

/** 列表刷新间隔。没有心跳，纯为了别人开房后这边能看见。 */
const REFRESH_MS = 15_000;

/** 输入停下多久才去搜（回车立刻搜）。 */
const DEBOUNCE_MS = 400;

/**
 * 列表的进程内缓存。
 *
 * 切到别的页签再回来时组件会重新挂载，没有它就得每次跨洋拉一遍 ——
 * 有缓存就先渲染，再在后台刷新；30 秒内的重复切页一个请求都不发。
 *
 * 只缓存在内存里：房间的在线状态变得快，写进磁盘反而会让人看到过期数据。
 */
const CACHE_TTL = 30_000;
const CACHE = new Map<string, { items: RoomSummary[]; at: number }>();

/** 建了房 / 删了房 / 开了房之后调一次，让大厅下次进来重新拉。 */
export function invalidateRoomCache() {
  CACHE.clear();
}

export function LobbyPanel(props: {
  onCreate: () => void;
  /** 点一条房间：进概览页，不在这里直接开房 / 进房 */
  onOpen: (room: RoomSummary) => void;
  /** 本地会话正开着的房号；没有就是 null */
  localRoomNo: string | null;
  /** 有没有登录态：没登录也能看公开大厅，只是「我的房间」要登录 */
  signedIn: boolean;
  onNeedLogin: () => void;
}) {
  const { onCreate, onOpen, localRoomNo, signedIn, onNeedLogin } = props;
  const [tab, setTab] = useState<Tab>("public");
  const [input, setInput] = useState("");
  const [query, setQuery] = useState("");
  const [rooms, setRooms] = useState<RoomSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<AppError | null>(null);
  const [pendingDelete, setPendingDelete] = useState<RoomSummary | null>(null);
  const [deleting, setDeleting] = useState(false);

  const listRef = useRef<HTMLDivElement>(null);
  // 上一轮已经渲染了几条：轮询回来只让「新出现的那几条」补入场动画，
  // 否则每 15 秒整列都会重跳一次。
  const shown = useRef(0);
  /**
   * 切 Tab / 换搜索词后的第一批数据不补动画。
   *
   * 那一批的入场由 `PageTransition` 负责；这里再补一次就是「抽搐两下」——
   * 外层刚把整列落下，内层又把同一批元素重播了一遍。
   */
  const skipNextEnter = useRef(true);

  // 输入防抖：停手 400ms 才真去搜
  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(input.trim()), DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [input]);

  const load = useCallback(
    async (silent = false) => {
      if (silent) {
        setRefreshing(true);
      } else {
        setLoading(true);
        setError(null);
      }
      try {
        // 「我的房间」是登录态才有的东西：没登录就直接空着，别发一个必然 401 的请求
        if (tab === "mine" && !signedIn) {
          setRooms([]);
          setError(null);
          return;
        }
        const next =
          tab === "public"
            ? (await roomsList(query, 1, false)).items
            : // 我的房间没几条，本地过滤就够，不必为它加一个后端参数。
              // 房名和房号都要认：好友报的往往是一串数字
              (await roomsMine()).filter((room) => {
                if (!query) return true;
                const needle = query.toLowerCase();
                return (
                  room.name.toLowerCase().includes(needle) || room.no.includes(needle)
                );
              });
        setRooms(next);
        CACHE.set(`${tab}|${query}`, { items: next, at: Date.now() });
        setError(null);
      } catch (err) {
        // 轮询失败不覆盖已有列表：网络抖一下就把满屏房间清空，比不刷新更糟
        if (!silent) setError(toAppError(err, "读取房间列表失败"));
      } finally {
        setRefreshing(false);
        if (!silent) setLoading(false);
      }
    },
    [tab, query, signedIn],
  );

  // 切 Tab / 改搜索词：先用缓存顶上，30 秒内不再发请求，过期则后台刷新
  useEffect(() => {
    const cached = CACHE.get(`${tab}|${query}`);
    shown.current = 0;
    skipNextEnter.current = true;
    if (cached) {
      setRooms(cached.items);
      setLoading(false);
      if (Date.now() - cached.at < CACHE_TTL) {
        setError(null);
        return;
      }
    } else {
      setRooms([]);
      setLoading(true);
    }
    void load(Boolean(cached));
  }, [load, tab, query]);

  // 15 秒一轮，页面不可见时跳过
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") void load(true);
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [load]);

  // 数据回来时只给新增的行补一次落下动画
  useEffect(() => {
    const box = listRef.current;
    if (!box) return;
    const children = Array.from(box.children).filter(
      (el): el is HTMLElement => el instanceof HTMLElement,
    );
    if (skipNextEnter.current) {
      // 空态 / loading 的两帧不算「有内容」，等真正有行时再消费这次跳过
      if (children.length === 0) {
        shown.current = 0;
        return;
      }
      skipNextEnter.current = false;
      shown.current = children.length;
      return;
    }
    if (children.length > shown.current) {
      playEnterElements(children.slice(shown.current));
    }
    shown.current = children.length;
  }, [rooms]);

  const doDelete = useCallback(async () => {
    if (!pendingDelete) return;
    setDeleting(true);
    try {
      await roomDelete(pendingDelete.no);
      setPendingDelete(null);
      invalidateRoomCache();
      await load(true);
    } catch (err) {
      setError(toAppError(err, "删除房间失败"));
      setPendingDelete(null);
    } finally {
      setDeleting(false);
    }
  }, [pendingDelete, load]);

  const emptyText =
    tab === "public"
      ? query
        ? `没有找到叫「${query}」的房间`
        : "大厅里还没有房间。你可以先建一个，它会一直留着。"
      : !signedIn
        ? "登录后才能看到自己的房间。"
        : "你还没有房间。建一个之后，别人在大厅里就能看到。";

  return (
    <Box sx={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <Stack direction="row" sx={{ alignItems: "center", gap: 1.5, flexShrink: 0 }}>
        {/*
          Tab 与搜索框按 2:3 分剩余宽度：
          - Tab 有上限（720，和「外观 → 皮肤/披风」那条一致），窗口再宽也不会拉成一条长龙；
          - 两者都有各自的 flex-basis，窗口变窄时一起缩，搜索框不会被 Tab 挤成 0。
          Tab 给 2 份而不是写死 40%：`.MuiTabs` 里是等分 Tab，写百分比时窗口一窄
          搜索框就没了，按比例分才不会出现「输入框只剩一条线」。
        */}
        <Box sx={{ flex: "2 1 0", minWidth: 220, maxWidth: 720 }}>
          <PillTabs items={TABS} value={tab} onChange={(next) => setTab(next)} />
        </Box>

        {/* 搜索两个 Tab 都留着：切过去突然少一块控件会很怪，而且我的房间也会变多 */}
        <TextField
          size="small"
          label="搜索房名或房号"
          value={input}
          onChange={(event) => setInput(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") setQuery(input.trim());
          }}
          sx={{
            flex: "3 1 0",
            minWidth: 160,
            "& .MuiInputBase-root": { height: CONTROL_H },
            "& .MuiInputBase-input": { fontSize: 13 },
            "& .MuiInputLabel-root": { fontSize: 13 },
          }}
        />

        <Button
          variant="contained"
          sx={{ ...BUTTON_SX, height: CONTROL_H, flexShrink: 0 }}
          onClick={onCreate}
        >
          创建房间
        </Button>
      </Stack>

      {/* 后台刷新只在顶部走一条 2px 进度，不占一行、不写文字（同版本列表） */}
      <Box sx={{ height: 2, flexShrink: 0, mt: 1 }}>
        {refreshing && <LinearProgress sx={{ height: 2 }} />}
      </Box>

      {/* key 跟着 Tab 走：切 Tab 整块重新挂载，入场动画重新播 */}
      <PageTransition
        pageKey={tab}
        render={(key) => (
          <Box
            key={key}
            sx={{
              flex: 1,
              minHeight: 0,
              display: "flex",
              flexDirection: "column",
            }}
          >
            {loading ? (
              <Box sx={{ flex: 1, minHeight: 0, display: "grid", placeItems: "center" }}>
                <Loading />
              </Box>
            ) : error ? (
              <ErrorState variant="banner" error={error} onRetry={() => void load()} />
            ) : rooms.length === 0 ? (
              <Box
                sx={{
                  p: 1.5,
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "flex-start",
                  gap: 1,
                }}
              >
                <Typography sx={{ fontSize: 12.5, color: "text.secondary" }}>
                  {emptyText}
                </Typography>
                {tab === "mine" && !signedIn && (
                  <Button variant="contained" sx={BUTTON_SX} onClick={onNeedLogin}>
                    登录 / 注册
                  </Button>
                )}
              </Box>
            ) : (
              <Box
                ref={listRef}
                sx={{
                  flex: 1,
                  minHeight: 0,
                  overflowY: "auto",
                  scrollbarGutter: "stable",
                  display: "flex",
                  flexDirection: "column",
                  gap: 1.5,
                  pt: 1,
                  pb: 1,
                }}
              >
                {rooms.map((room) => (
                  // 整行都进概览页；自己的房间只是行尾多一个删除。
                  // 「开房」不再是列表上的按钮 —— 它在概览页里，点卡片就能看见。
                  <RoomRow
                    key={room.no}
                    room={room}
                    openHere={localRoomNo === room.no}
                    onOpen={() => onOpen(room)}
                    actions={
                      room.mine ? (
                        <Tooltip title="删除房间">
                          <IconButton
                            size="small"
                            color="error"
                            onClick={() => setPendingDelete(room)}
                          >
                            <DeleteOutlineOutlined sx={{ fontSize: 18 }} />
                          </IconButton>
                        </Tooltip>
                      ) : undefined
                    }
                  />
                ))}
              </Box>
            )}
          </Box>
        )}
      />

      {/* 删房不可逆，而且房号 30 天内回不来 —— 必须把后果说清楚 */}
      <Dialog
        open={pendingDelete !== null}
        onClose={() => setPendingDelete(null)}
        maxWidth="xs"
        fullWidth
      >
        <DialogTitle sx={{ fontSize: 16, fontWeight: 700 }}>删除这个房间？</DialogTitle>
        <DialogContent>
          <DialogContentText sx={{ fontSize: 13 }}>
            「{pendingDelete?.name}」删掉之后，房号 {pendingDelete?.no} 会一起作废，
            房间里的人会被断开；房间名和密码需要重新设置。
          </DialogContentText>
        </DialogContent>
        <DialogActions sx={{ px: 3, pb: 2 }}>
          <Button onClick={() => setPendingDelete(null)}>取消</Button>
          <Button
            variant="contained"
            color="error"
            disabled={deleting}
            onClick={() => void doDelete()}
          >
            删除
          </Button>
        </DialogActions>
      </Dialog>
    </Box>
  );
}
