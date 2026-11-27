/**
 * 联机房间（云端目录）的前端入口。
 *
 * 前端不自己发 HTTP：房间在云端，但令牌、错误翻译、字段裁剪都在 Rust 那边做完了，
 * 这里只是把命令包一层类型。`rooms_*` 的返回体与 `crates/xcl-service/src/rooms.rs`
 * 一一对应，改字段时两边一起改。
 */
import { invoke } from "@tauri-apps/api/core";
import type { ConnectState } from "../components/connect/types";

/** 大厅里的一行。`no` 是永久房号，`online` 只表示房主在不在。 */
export type RoomSummary = {
  no: string;
  name: string;
  /** 房间介绍：只在概览页展示的一段话，可能为空 */
  description: string;
  ownerName: string;
  /** 这间房是不是当前账号的（大厅里也要能直接管理自己的房间） */
  mine: boolean;
  private: boolean;
  hasPassword: boolean;
  online: boolean;
  /** 在线且游戏端口已就绪 —— 只有这种能真正进服 */
  ready: boolean;
  players: number;
  maxPlayers: number;
  gameVersion: string;
  loader: string;
  /** 相对路径（`/v1/rooms/123456/cover?v=...`），没有封面时为空串 */
  cover: string;
  /** 绝对地址，后端已经拼好；没有封面时为 null */
  coverUrl: string | null;
  createdAt: number;
  updatedAt: number;
  lastOnlineAt: number;
  /** 服务端写入计数：变化通知的游标 */
  revision: number;
};

export type RoomPage = {
  items: RoomSummary[];
  total: number;
  page: number;
  pageSize: number;
};

/** 建房参数。私有房必须带密码（后端会拒）。 */
export type NewRoomInput = {
  name: string;
  description: string;
  private: boolean;
  password: string;
  gameVersion: string;
  loader: string;
  maxPlayers: number;
};

export type RoomPatchInput = {
  no: string;
  name?: string;
  description?: string;
  private?: boolean;
  password?: string;
  gameVersion?: string;
  loader?: string;
  maxPlayers?: number;
  /** 换网络密钥：把已经拿到密钥的人请出去，房里所有人掉线 */
  rotate?: boolean;
};

export function roomsList(query: string, page: number, onlineOnly: boolean) {
  return invoke<RoomPage>("rooms_list", { query, page, onlineOnly });
}

export function roomsMine() {
  return invoke<RoomSummary[]>("rooms_mine");
}

export function roomCreate(input: NewRoomInput) {
  return invoke<RoomSummary>("room_create", input);
}

export function roomUpdate(input: RoomPatchInput) {
  return invoke<RoomSummary>("room_update", input);
}

export function roomDelete(no: string) {
  return invoke<void>("room_delete", { no });
}

export function roomOpen(no: string, port: number) {
  return invoke<ConnectState>("room_open", { no, port });
}

/** 房间详情（进房间页先拉一次，之后靠 `rooms://room` 推）。 */
export function roomGet(no: string) {
  return invoke<RoomSummary>("room_get", { no });
}

/** 开始监听房间变化：长轮询，不是定时轮询；变化时后端发 `rooms://room`。 */
export function roomWatch(no: string) {
  return invoke<void>("rooms_watch", { no });
}

export function roomUnwatch() {
  return invoke<void>("rooms_unwatch");
}

export function roomJoinAndStart(no: string, password: string) {
  return invoke<ConnectState>("room_join_and_start", { no, password });
}

export function roomCover(no: string, bytes: Uint8Array) {
  return invoke<void>("room_cover", { no, bytes: Array.from(bytes) });
}

/** 6 位纯数字房号。输入框和粘贴都用它清洗。 */
export function normalizeRoomNo(raw: string): string {
  return raw.replace(/\D/g, "").slice(0, 6);
}

/** 大厅里显示的版本信息，缺项直接不显示（不写「未知」）。 */
export function roomVersionLabel(room: RoomSummary): string {
  return [room.loader, room.gameVersion].filter(Boolean).join(" ");
}
