/**
 * 联机会话的只读订阅。
 *
 * 房间页自己会 listen `connect://state`，但右下角的悬浮球活在页面之外，
 * 也要知道「现在还在不在房间里」。这个事件是全局广播的，两边各听一份就够，
 * 不需要为一个布尔值铺一层 Provider。
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import type { ConnectState } from "../components/connect/types";

export function useConnectSession(): ConnectState | null {
  const [session, setSession] = useState<ConnectState | null>(null);

  useEffect(() => {
    let alive = true;
    void invoke<ConnectState>("connect_state")
      .then((state) => {
        if (alive) setSession(state);
      })
      .catch(() => undefined);
    const off = listen<ConnectState>("connect://state", (event) => {
      if (alive) setSession(event.payload);
    });
    return () => {
      alive = false;
      void off.then((fn) => fn());
    };
  }, []);

  return session;
}

// ---------- 房间页是不是正开着 ----------

/**
 * 房间里点左上角返回，只是「暂时不看这一页」，会话照旧 ——
 * 右下角那颗球要判断「现在需不需要留一颗回去的球」：
 * 房间页开着就不留，人在别处（别的页签、甚至本页的大厅）就留。
 *
 * 这个状态只在联机页内部变化，用一个模块级镜像最省事，
 * 反向依赖（球去探测页面）会绕一大圈。
 */
let roomPageVisible = false;
const visibleSubscribers = new Set<() => void>();

export function setRoomPageVisible(visible: boolean): void {
  if (roomPageVisible === visible) return;
  roomPageVisible = visible;
  for (const fn of visibleSubscribers) fn();
}

function readRoomPageVisible(): boolean {
  return roomPageVisible;
}

export function useRoomPageVisible(): boolean {
  return useSyncExternalStore(
    (fn) => {
      visibleSubscribers.add(fn);
      return () => {
        visibleSubscribers.delete(fn);
      };
    },
    readRoomPageVisible,
    readRoomPageVisible,
  );
}

/**
 * 主动收起了房间页（房间里点左上角返回）。
 *
 * 单独存一份而不放在联机页的 state 里：球活在页面外面，它得能把这一页
 * 「叫回来」。点球时先把这个标志清掉再切页签，否则停在联机页时点球没有反应
 * （页签没变 → 不会重新挂载）。
 */
let roomCollapsed = false;
const collapsedSubscribers = new Set<() => void>();

export function setRoomCollapsed(collapsed: boolean): void {
  if (roomCollapsed === collapsed) return;
  roomCollapsed = collapsed;
  for (const fn of collapsedSubscribers) fn();
}

function readRoomCollapsed(): boolean {
  return roomCollapsed;
}

export function useRoomCollapsed(): boolean {
  return useSyncExternalStore(
    (fn) => {
      collapsedSubscribers.add(fn);
      return () => {
        collapsedSubscribers.delete(fn);
      };
    },
    readRoomCollapsed,
    readRoomCollapsed,
  );
}
