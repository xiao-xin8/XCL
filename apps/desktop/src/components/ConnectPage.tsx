import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Box } from "@mui/material";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { toAppError, type AppError } from "../lib/types";
import ConnectLoginDialog, {
  type ConnectAccount,
  type ConnectAuthMode,
} from "./ConnectLoginDialog";
import ErrorState from "./ErrorState";
import Loading from "./Loading";
import { useRegisterNestedPage } from "../lib/nestedNav";
import PageTransition from "../motion/PageTransition";
import { playEnter } from "../motion/pageMotion";
import { LobbyPanel, invalidateRoomCache } from "./connect/LobbyPanel";
import { setRoomCollapsed, setRoomPageVisible, useRoomCollapsed } from "../lib/connectStore";
import { RoomFormPage } from "./connect/RoomFormPage";
import { RoomOverviewPage } from "./connect/RoomOverviewPage";
import { ModuleDialog } from "./connect/ModuleDialog";
import { RoomPage } from "./connect/RoomPage";
import { MODULE_TASK_PREFIX, sessionActive } from "./connect/types";
import type {
  ConnectModuleStatus,
  ConnectState,
  ConnectView,
  InstallTask,
} from "./connect/types";
import type { RoomSummary } from "../lib/rooms";
import {
  roomDelete,
  roomGet,
  roomJoinAndStart,
  roomOpen,
  roomUnwatch,
  roomWatch,
} from "../lib/rooms";

/**
 * 联机页：大厅 / 创建 / 房间概览 / 房间 / 房间设置。
 *
 * 两条和别处不同的约定：
 * 1. 进来一定重新挂载：不在模块级记住上次停在哪一页，每次切回这个页签都从
 *    大厅开始（有会话时直接进房间）。这样入场动画每次都会完整播一遍。
 * 2. 房主进房间后要知道自己房间的号：开房那一刻记在本页状态里；
 *    重置启动器后只能从会话里拿到房号，密码就只能重新设。
 */

/** 上一次开房/进房用的密码。只存内存，不落盘。 */
let rememberedPassword = "";

/**
 * 上次停在哪一页 —— 不记。
 *
 * 之前是模块级记住的，切走再回来会直接落回上次那页，入场动画却只播了一半；
 * 现在每次进入都从大厅开始，行为更好预期。
 */

/** 上次挂载时是不是在房间里（只影响标题栏第一帧，不参与页面动画）。 */
let lastHadRoom = false;

export default function ConnectPage() {
  const [view, setView] = useState<ConnectView>("lobby");
  const [status, setStatus] = useState<ConnectModuleStatus | null>(null);
  const [error, setError] = useState<AppError | null>(null);
  const [task, setTask] = useState<InstallTask | null>(null);
  const [starting, setStarting] = useState(false);
  const [session, setSession] = useState<ConnectState | null>(null);
  /** 概览页正在看的那间房（大厅任意一行点进来） */
  const [overviewRoom, setOverviewRoom] = useState<RoomSummary | null>(null);
  const [overviewBusy, setOverviewBusy] = useState(false);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  /** 当前房间的房号与密码（只在本次运行内有效） */
  const [roomNo, setRoomNo] = useState<string | null>(null);
  const [roomPassword, setRoomPassword] = useState(rememberedPassword);
  /** 开房失败的提示。房间已经建好了，所以留在列表上让人重试，而不是退回创建页。 */
  const [notice, setNotice] = useState<AppError | null>(null);
  /** 云端那份房间档案（房名 / 密码 / 人数上限 / 版本）；房间里才有 */
  const [roomInfo, setRoomInfo] = useState<RoomSummary | null>(null);
  /** 房主是否停在「房间设置」子页（从房间页或概览页都能进，共用同一张表单） */
  const [inSettings, setInSettings] = useState(false);
  /** 「房间设置」正在改哪间房。创建页是同一个组件的 create 模式 */
  const [settingsRoom, setSettingsRoom] = useState<RoomSummary | null>(null);
  /**
   * 在房间里点了左上角返回 / 去干别的：房间页收起来，但会话不动。
   * 这不是退房 —— 真正退房只有房间页里的「退出房间」。
   *
   * 状态放在 `connectStore` 里，右下角的球点一下能把它清掉、把这一页叫回来。
   */
  const roomHidden = useRoomCollapsed();

  const [sessionLoaded, setSessionLoaded] = useState(false);

  /*
   * 联机账号。没登录就不摆大厅 —— 节点只放行登录过的客户端，
   * 摆一堆点进去必然失败的房间，比不摆更糟。
   */
  const [account, setAccount] = useState<ConnectAccount | null>(null);
  const [accountLoaded, setAccountLoaded] = useState(false);
  const [authMode, setAuthMode] = useState<ConnectAuthMode | null>(null);
  /** 联机组件弹窗：创建 / 加入被组件拦住时打开，装好自动关 */
  const [moduleOpen, setModuleOpen] = useState(false);
  /** 弹窗是在「创建房间」时被拦下来的：装完直接进创建页，不用再点一次 */
  const [moduleForCreate, setModuleForCreate] = useState(false);

  useEffect(() => {
    void invoke<ConnectAccount>("connect_account_state")
      .then((state) => {
        setAccount(state);
        // 本地文件说「还在登录」不代表服务端还认：令牌可能已被封号或在别处退出。
        if (state.signedIn) {
          void invoke<ConnectAccount>("connect_account_check")
            .then((fresh) => setAccount(fresh))
            .catch(() => {});
        }
      })
      .catch(() => setAccount(null))
      .finally(() => setAccountLoaded(true));
  }, []);

  // 会话状态：进来先取一次，之后靠事件推
  useEffect(() => {
    void invoke<ConnectState>("connect_state")
      .then((state) => {
        setSession(state);
        if (state.roomNo) setRoomNo(state.roomNo);
      })
      .catch(() => {})
      .finally(() => setSessionLoaded(true));
    const off = listen<ConnectState>("connect://state", (event) => {
      setSession(event.payload);
      if (event.payload.roomNo) setRoomNo(event.payload.roomNo);
    });
    return () => {
      void off.then((fn) => fn());
    };
  }, []);

  const refresh = useCallback(async () => {
    try {
      const next = await invoke<ConnectModuleStatus>("connect_module_status");
      setStatus(next);
      setError(null);
    } catch (err) {
      setError(toAppError(err, "读取联机组件状态失败"));
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  // 装完 / 装失败：后端会发一条状态事件，刷新即可
  useEffect(() => {
    const offStatus = listen<ConnectModuleStatus>("connect://module", (event) => {
      setStatus(event.payload);
      if (event.payload.message) {
        setError({
          code: "unknown",
          title: "联机组件没装好",
          message: event.payload.message,
          retryable: true,
        });
      }
    });
    const offProgress = listen<InstallTask>("download://progress", (event) => {
      if (!event.payload.versionId.startsWith(MODULE_TASK_PREFIX)) return;
      setTask(event.payload);
      if (event.payload.phase !== "running") {
        void refresh();
      }
    });
    return () => {
      void offStatus.then((off) => off());
      void offProgress.then((off) => off());
    };
  }, [refresh]);

  const rootRef = useRef<HTMLDivElement>(null);
  const shownLayout = useRef<string | null>(null);

  // 解压这一步没有进度可报：任务结束但状态没就绪时，每 500ms 主动问一次
  const taskFinished = Boolean(task) && task?.phase !== "running";
  useEffect(() => {
    if (status?.ready) return;
    if (!taskFinished && !status?.installing) return;
    const timer = window.setInterval(() => {
      void refresh();
    }, 500);
    return () => window.clearInterval(timer);
  }, [taskFinished, status?.ready, status?.installing, refresh]);

  // 大厅永远摆出来：没登录、没装组件都能看房间，只是创建 / 加入要过这两道门。
  // 内容晚到时必须自己补一次入场（懒加载把 chunk 拉下来时，外层入场早播完了）。
  const layout = !sessionLoaded || !accountLoaded || !status ? "loading" : "ready";
  useLayoutEffect(() => {
    if (layout === "loading" || shownLayout.current === layout) return;
    shownLayout.current = layout;
    if (rootRef.current) playEnter(rootRef.current);
  }, [layout]);

  const running = sessionActive(session);
  const inRoom = running || session?.phase === "failed";
  const roomView = (inRoom && !roomHidden) || (lastHadRoom && !sessionLoaded);
  useEffect(() => {
    if (sessionLoaded) lastHadRoom = inRoom;
  }, [sessionLoaded, inRoom]);

  /*
   * 房间里：先拉一次房间档案，然后开长轮询等变化。
   *
   * 这不是定时轮询 —— 一次请求在云端挂最多 25 秒，房主改设置 / 开房 / 关房
   * 才会立刻把请求叫醒。安静的房间几乎不产生流量。
   */
  useEffect(() => {
    if (!inRoom || !roomNo) {
      void roomUnwatch().catch(() => undefined);
      setRoomInfo(null);
      return;
    }
    let alive = true;
    void roomGet(roomNo)
      .then((room) => {
        if (alive) setRoomInfo(room);
      })
      .catch(() => undefined);
    void roomWatch(roomNo).catch(() => undefined);
    const off = listen<RoomSummary>("rooms://room", (event) => {
      if (alive) setRoomInfo(event.payload);
    });
    return () => {
      alive = false;
      void off.then((fn) => fn());
      void roomUnwatch().catch(() => undefined);
    };
  }, [inRoom, roomNo]);

  // 标题栏：房间里 / 创建 / 房间概览 / 房间设置都是子页
  useRegisterNestedPage(
    roomView
      ? inSettings
        ? "房间设置"
        : "联机房间"
      : view === "settings"
        ? "房间设置"
        : view === "create"
          ? "创建房间"
          : view === "overview"
            ? "房间概览"
            : null,
    () => {
      // 设置页的上一层是哪，就回哪：房间里来的回房间，概览来的回概览
      if (inRoom && inSettings) {
        setInSettings(false);
        return;
      }
      // 房间里点左上角返回 = 暂时收起房间页，会话继续跑（和切页签同一个意思）
      if (inRoom) {
        setRoomCollapsed(true);
        setView("lobby");
        return;
      }
      if (!inRoom && view === "settings") {
        setView("overview");
        return;
      }
      lastHadRoom = false;
      setInSettings(false);
      setView("lobby");
    },
  );

  // 会话一停就退出设置子页，并把「暂时收起房间页」复位
  useEffect(() => {
    if (inRoom) return;
    setInSettings(false);
    setRoomCollapsed(false);
  }, [inRoom]);

  // 每次进入联机页都回到房间页（有会话时），不记住上次「暂时收起」的状态
  useEffect(() => {
    setRoomCollapsed(false);
  }, []);

  // 右下角的联机球靠它判断「现在要不要留一颗回去的球」
  useEffect(() => {
    setRoomPageVisible(inRoom && !roomHidden);
  }, [inRoom, roomHidden]);
  useEffect(() => () => setRoomPageVisible(false), []);

  const startInstall = useCallback(async () => {
    setStarting(true);
    setError(null);
    try {
      const initial = await invoke<InstallTask>("connect_module_install");
      setTask(initial);
    } catch (err) {
      setError(toAppError(err, "下载联机组件失败"));
    } finally {
      setStarting(false);
    }
  }, []);

  /**
   * 创建 / 加入的两道门槛：先登录，再装组件。
   *
   * 返回 false 表示这次动作已经被拦住，并且已经弹出了对应入口 ——
   * 大厅本身不受影响，房间列表照常能看。
   */
  const requireReady = useCallback(
    (forCreate: boolean): boolean => {
      if (!account?.signedIn) {
        setAuthMode("login");
        return false;
      }
      if (!status?.ready) {
        setModuleForCreate(forCreate);
        setModuleOpen(true);
        return false;
      }
      return true;
    },
    [account?.signedIn, status?.ready],
  );

  // 组件装好就关弹窗；当初是点「创建房间」被拦下来的，直接进创建页
  useEffect(() => {
    if (!moduleOpen || !status?.ready) return;
    setModuleOpen(false);
    if (moduleForCreate) {
      setModuleForCreate(false);
      setView("create");
    }
  }, [moduleForCreate, moduleOpen, status?.ready]);

  /** 建房成功后立刻开房：扫端口 → 起 easytier → 上报会话。 */
  const handleCreated = useCallback(async (room: RoomSummary, password: string) => {
    rememberedPassword = password;
    setRoomPassword(password);
    setRoomNo(room.no);
    setNotice(null);
    try {
      // 端口不在这里扫：进「房间设置」时扫一次，扫到就填进去。
      // 每次进房间都扫一遍要等，而且扫到的未必是你想用的那个端口。
      const state = await roomOpen(room.no, 0);
      setSession(state);
    } catch (err) {
      // 房间已经建出来了，只是这次没开成（端口被占 / 组件没就绪）。
      // 退回大厅，点这间房进概览页就能重试开房，别再走一遍建房流程。
      setNotice(toAppError(err, "进入房间失败"));
      setView("lobby");
      throw err;
    }
    // 房间列表变了（多了一间 / 在线状态变了），缓存作废
    invalidateRoomCache();
  }, []);

  /** 大厅点一条房间：一律先进概览页，看清版本 / 人数 / 要不要密码再决定。 */
  const handleOpenRoom = useCallback((room: RoomSummary) => {
    setOverviewRoom(room);
    setOverviewError(null);
    setOverviewBusy(false);
    setView("overview");
  }, []);

  /**
   * 概览页「开房进入」。
   *
   * 不看云端 `online`：进程崩溃后那个字段会一直停在 1，而本地早就没有会话了。
   * 服务端允许新会话覆盖旧会话，所以直接开就行，顺带把脏状态顶掉。
   */
  const handleOverviewOpen = useCallback(async () => {
    const room = overviewRoom;
    if (!room) return;
    // 已经在这间房里（比如刚从房间里退到大厅）：只是把房间页收回来，不重开会话
    if (running && roomNo === room.no) {
      setRoomCollapsed(false);
      setView("lobby");
      return;
    }
    setOverviewBusy(true);
    setOverviewError(null);
    try {
      const state = await roomOpen(room.no, 0);
      setSession(state);
      setRoomNo(room.no);
      invalidateRoomCache();
    } catch (err) {
      setOverviewError(toAppError(err, "进入房间失败").message);
    } finally {
      setOverviewBusy(false);
    }
  }, [overviewRoom, running, roomNo]);

  /** 概览页「加入房间」：云端校验密码 → 下发会话地址 → 起 easytier。 */
  const handleOverviewJoin = useCallback(
    async (password: string) => {
      const room = overviewRoom;
      if (!room) return;
      setOverviewBusy(true);
      setOverviewError(null);
      try {
        const state = await roomJoinAndStart(room.no, password);
        setSession(state);
        if (state.roomNo) setRoomNo(state.roomNo);
        invalidateRoomCache();
      } catch (err) {
        setOverviewError(toAppError(err, "加入房间失败").message);
      } finally {
        setOverviewBusy(false);
      }
    },
    [overviewRoom],
  );

  /** 概览页「删除房间」：房号一起作废，回大厅。 */
  const handleOverviewDelete = useCallback(async () => {
    const room = overviewRoom;
    if (!room) return;
    setOverviewBusy(true);
    setOverviewError(null);
    try {
      await roomDelete(room.no);
      setOverviewRoom(null);
      invalidateRoomCache();
      setView("lobby");
    } catch (err) {
      setOverviewError(toAppError(err, "删除房间失败").message);
    } finally {
      setOverviewBusy(false);
    }
  }, [overviewRoom]);

  if (!sessionLoaded || !accountLoaded || (!status && !error)) {
    return (
      <Box ref={rootRef} sx={{ display: "grid", placeItems: "center", minHeight: 240 }}>
        <Loading />
      </Box>
    );
  }

  if (!status) {
    return <ErrorState variant="page" error={error ?? undefined} onRetry={refresh} />;
  }

  const signedIn = Boolean(account?.signedIn);
  const canPlay = signedIn && Boolean(status.ready);

  const current = inRoom && !roomHidden ? (inSettings ? "settings" : "room") : view;

  return (
    <Box
      ref={rootRef}
      sx={{ flex: 1, minHeight: 0, minWidth: 0, display: "flex", flexDirection: "column", p: 2 }}
    >
      {notice && !inRoom && (
        <Box sx={{ flexShrink: 0, mb: 1.5 }}>
          <ErrorState variant="banner" error={notice} onRetry={() => setNotice(null)} />
        </Box>
      )}

      <PageTransition
        pageKey={current}
        render={(key) =>
          key === "lobby" ? (
            // 大厅自己管滚动：工具栏固定，只有房间列在滚。
            // 套进外层滚动容器会出现「嵌套滚动」，列表高度还会被压没。
            <LobbyPanel
              onCreate={() => {
                // 没登录 / 没组件都不挡看房间，只挡创建
                if (requireReady(true)) setView("create");
              }}
              onOpen={(room) => handleOpenRoom(room)}
              // 只有本地真的有会话才算「已开房」；云端 online 崩溃后会停在旧值
              localRoomNo={running ? (session?.roomNo ?? roomNo) : null}
              signedIn={signedIn}
              onNeedLogin={() => setAuthMode("login")}
            />
          ) : key === "room" && session ? (
            // 房间页自己管滚动：左右两列各滚各的，外面不能再套一层滚动容器
            <RoomPage
              state={session}
              roomNo={roomNo ?? session.roomNo ?? null}
              password={roomPassword}
              room={roomInfo}
              onExit={() => {
                setInSettings(false);
                setView("lobby");
              }}
              onSettings={() => {
                // 云端档案还没回来就点不动：设置页没有初始值可填
                if (!roomInfo) return;
                setSettingsRoom(roomInfo);
                setInSettings(true);
              }}
            />
          ) : (
            <Box
              sx={{
                flex: 1,
                minHeight: 0,
                overflowY: "auto",
                scrollbarGutter: "stable",
                display: "flex",
                flexDirection: "column",
                gap: 1.5,
                pr: 0.5,
                pb: 1,
                "& > *": { flexShrink: 0 },
              }}
            >
              {key === "settings" && settingsRoom ? (
                <RoomFormPage
                  mode="edit"
                  room={settingsRoom}
                  // 端口只在真有本地会话时能改：不在房间里，改的是一串没人用的数字
                  port={session?.mcPort ?? null}
                  onSaved={(next) => {
                    setSettingsRoom(next);
                    setRoomInfo(next);
                    // 从概览页进来的：返回时看到的是刚保存的值，不是进页前的旧档案
                    setOverviewRoom((current) =>
                      current && current.no === next.no ? next : current,
                    );
                    invalidateRoomCache();
                  }}
                />
              ) : key === "create" ? (
                <RoomFormPage mode="create" onCreated={handleCreated} />
              ) : key === "overview" && overviewRoom ? (
                <RoomOverviewPage
                  room={overviewRoom}
                  openHere={Boolean(running && roomNo === overviewRoom.no)}
                  busy={overviewBusy}
                  error={overviewError}
                  canPlay={canPlay}
                  needLogin={!signedIn}
                  onNeedLogin={() => setAuthMode("login")}
                  onNeedModule={() => {
                    setModuleForCreate(false);
                    setModuleOpen(true);
                  }}
                  onJoin={(password) => void handleOverviewJoin(password)}
                  onOpen={() => void handleOverviewOpen()}
                  onDelete={() => void handleOverviewDelete()}
                  onSettings={() => {
                    setSettingsRoom(overviewRoom);
                    setView("settings");
                  }}
                />
              ) : null}
            </Box>
          )
        }
      />

      {/* 两个门槛都做成弹窗：大厅永远在下面，不用整页替换 */}
      <ConnectLoginDialog
        open={authMode !== null}
        initialMode={authMode ?? "login"}
        onClose={() => setAuthMode(null)}
        onSignedIn={(state) => {
          setAccount(state);
          setAuthMode(null);
        }}
      />
      <ModuleDialog
        open={moduleOpen}
        status={status}
        task={task}
        busy={starting}
        error={error}
        onInstall={startInstall}
        onRetry={refresh}
        onClose={() => setModuleOpen(false)}
      />
    </Box>
  );
}
