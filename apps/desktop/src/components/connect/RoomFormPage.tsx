/**
 * 房间表单（创建 / 修改共用一页）。
 *
 * 一张表管一间房的全部信息：房名、私有与密码、游戏版本与加载器、人数上限、封面。
 * 创建和修改不是两套 UI —— 它们填的是同一组字段，只是按钮一个是「创建并开房」、
 * 一个是「保存修改」。分成两个页面的话，字段迟早会各写一套、各差一点。
 *
 * 填的两组信息，一组是「人能认出来的」（房名 / 密码 / 封面），
 * 另一组是「进服必须知道的」（游戏版本 / 加载器 / 人数上限）——
 * 后者不是装饰：别人在列表里看到房间，要能判断自己进不进得去。
 *
 * 所有控件都用设置页那套现成的行（`TextRow / SwitchRow / SelectRow / NumberRow`），
 * 不自己拼 Box + Typography —— 那样字号、行距、控件高度都会和别处差一点。
 */
import { useEffect, useRef, useState } from "react";
import { Box, Button, Stack, TextField, Typography, alpha } from "@mui/material";
import { invoke } from "@tauri-apps/api/core";

import { BUTTON_SX } from "../../lib/buttons";
import { compressRoomCover } from "../../lib/imageCompress";
import {
  roomCover,
  roomCreate,
  roomGet,
  roomUpdate,
  type RoomSummary,
} from "../../lib/rooms";
import { toAppError, type LocalVersion } from "../../lib/types";
import SettingGroup from "../settings/SettingGroup";
import Reveal from "../settings/Reveal";
import { ActionRow, NumberRow, SelectRow, SwitchRow, TextRow } from "../settings/controls";

/** 版本分类 → 人看得懂的名字。没列到的直接不显示，不写「未知」。 */
const KIND_LABEL: Record<string, string> = {
  vanilla: "原版",
  snapshot: "快照",
  fabric: "Fabric",
  forge: "Forge",
  neoForge: "NeoForge",
  optiFine: "OptiFine",
  liteLoader: "LiteLoader",
};

/**
 * 「当前版本」这条伪选项的 id。
 *
 * 房间写的是 1.20.1 Fabric，本机只装了 1.21 —— 那种情况下下拉框里没有对应项，
 * 直接落到第一条会把房间版本悄悄改掉。所以把房间当前值原样插进选项，
 * 只改别的字段时它保持不变。
 */
const CURRENT = "__current";

type Option = { id: string; label: string; gameVersion: string; loader: string };

/** 已安装版本 → 可选项。同一个 MC 版本 + 同一种加载器只留一条。 */
function buildOptions(list: LocalVersion[], room: RoomSummary | null): Option[] {
  const seen = new Set<string>();
  const out: Option[] = [];
  for (const version of list) {
    if (!version.launchable) continue;
    const loader = KIND_LABEL[version.kind] ?? "";
    const gameVersion = version.gameVersion ?? version.id;
    const key = `${gameVersion}|${loader}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: version.id,
      label: [gameVersion, loader].filter(Boolean).join(" · "),
      gameVersion,
      loader,
    });
  }
  if (room && (room.gameVersion || room.loader)) {
    const known = out.some(
      (item) => item.gameVersion === room.gameVersion && item.loader === room.loader,
    );
    if (!known) {
      out.unshift({
        id: CURRENT,
        label: `${[room.gameVersion, room.loader].filter(Boolean).join(" · ")}（当前，本机没装）`,
        gameVersion: room.gameVersion,
        loader: room.loader,
      });
    }
  }
  return out;
}

export function RoomFormPage(props: {
  /** create：建一间；edit：改已有的（`room` 必填） */
  mode: "create" | "edit";
  room?: RoomSummary;
  /** 房主本地会话的游戏端口；没有会话（不在房间里）就不显示「进服」这组 */
  port?: number | null;
  onCreated?: (room: RoomSummary, password: string) => Promise<void>;
  onSaved?: (room: RoomSummary) => void;
}) {
  const { mode, room, port: livePort, onCreated, onSaved } = props;
  const editing = mode === "edit";

  const [name, setName] = useState(() => room?.name ?? "");
  const [description, setDescription] = useState(() => room?.description ?? "");
  const [isPrivate, setIsPrivate] = useState(() => room?.private ?? false);
  const [password, setPassword] = useState("");
  const [options, setOptions] = useState<Option[]>([]);
  const [picked, setPicked] = useState("");
  const [maxPlayers, setMaxPlayers] = useState(() => room?.maxPlayers ?? 8);
  const [cover, setCover] = useState<Uint8Array | null>(null);
  const [coverUrl, setCoverUrl] = useState<string | null>(() => room?.coverUrl ?? null);
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  // 版本列表只读本机已装的：没装过的版本自己都进不去，写进房间信息只会误导别人
  useEffect(() => {
    void invoke<LocalVersion[]>("installed_versions")
      .then((list) => {
        const built = buildOptions(list, room ?? null);
        setOptions(built);
        setPicked((current) => {
          if (current) return current;
          const match = built.find(
            (item) => item.gameVersion === room?.gameVersion && item.loader === room?.loader,
          );
          if (match) return match.id;
          if (room && (room.gameVersion || room.loader)) return CURRENT;
          return built[0]?.id ?? "";
        });
      })
      .catch(() => undefined);
  }, [room]);

  // 端口：房主自己填/扫，本地会话一改就重编地址并上报云端
  const [port, setPort] = useState(() => (livePort ? String(livePort) : ""));
  const [scanning, setScanning] = useState(false);
  useEffect(() => {
    if (livePort) setPort(String(livePort));
  }, [livePort]);
  useEffect(() => {
    const value = Number(port);
    if (!Number.isInteger(value) || value <= 0 || value > 65535) return;
    const timer = window.setTimeout(() => {
      void invoke("connect_set_port", { port: value }).catch(() => undefined);
    }, 500);
    return () => window.clearTimeout(timer);
  }, [port]);

  const selected = options.find((item) => item.id === picked);
  const nameTooLong = Array.from(name.trim()).length > 24;
  const descriptionTooLong = Array.from(description.trim()).length > 200;
  // 修改时密码留空表示「不改」，所以只有填了才校验长度
  const passwordTyped = password.trim().length > 0;
  const passwordBad =
    isPrivate &&
    passwordTyped &&
    (Array.from(password.trim()).length < 4 || Array.from(password.trim()).length > 64);
  const canSubmit =
    name.trim().length > 0 && !nameTooLong && !descriptionTooLong && !passwordBad && !busy;

  const pickCover = async (file: File | undefined) => {
    if (!file) return;
    try {
      const bytes = await compressRoomCover(file);
      setCover(bytes);
      const blob = new Blob([new Uint8Array(bytes)], { type: "image/webp" });
      setCoverUrl((old) => {
        if (old?.startsWith("blob:")) URL.revokeObjectURL(old);
        return URL.createObjectURL(blob);
      });
    } catch (err) {
      setHint(toAppError(err, "读取封面失败").message);
    }
  };

  const scan = async () => {
    setScanning(true);
    try {
      const ports = await invoke<number[]>("connect_scan_port");
      if (ports[0] != null) setPort(String(ports[0]));
    } catch {
      // 扫不到就自己填
    } finally {
      setScanning(false);
    }
  };

  /**
   * 进这一页扫一次端口，扫到就填进去（之后由 500ms 防抖写到本地会话）。
   *
   * 只在本地会话还没有端口时扫：已经有值就说明这个端口正在用，再扫一次反而可能
   * 把它改成别的监听端口。也不再在「进入房间」时扫 —— 那是每次都要等一遍。
   */
  const autoScanned = useRef(false);
  useEffect(() => {
    if (!editing || livePort || autoScanned.current) return;
    autoScanned.current = true;
    void scan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editing, livePort]);

  const submit = async () => {
    setBusy(true);
    setHint(null);
    try {
      if (!editing) {
        const created = await roomCreate({
          name: name.trim(),
          description: description.trim(),
          private: isPrivate,
          password: isPrivate ? password.trim() : "",
          gameVersion: selected?.gameVersion ?? "",
          loader: selected?.loader ?? "",
          maxPlayers,
        });
        // 封面是锦上添花：传失败不该让「房间已经建好」这件事变成错误
        if (cover) {
          await roomCover(created.no, cover).catch(() => undefined);
        }
        await onCreated?.(created, isPrivate ? password.trim() : "");
        return;
      }

      const next = await roomUpdate({
        no: room!.no,
        name: name.trim(),
        description: description.trim(),
        private: isPrivate,
        // 留空 = 不改密码；服务端对「私有但没密码」会拒
        password: passwordTyped ? password.trim() : undefined,
        gameVersion: selected?.gameVersion ?? "",
        loader: selected?.loader ?? "",
        maxPlayers,
      });
      if (cover) {
        await roomCover(room!.no, cover).catch(() => undefined);
      }
      // 换过封面就得再读一次：房间档案里的 coverUrl 带着版本号
      const fresh = cover ? await roomGet(room!.no).catch(() => next) : next;
      setPassword("");
      setCover(null);
      setHint("已保存，房间里的人会立刻看到");
      onSaved?.(fresh);
    } catch (err) {
      setHint(toAppError(err, editing ? "保存房间设置失败" : "创建房间失败").message);
    } finally {
      setBusy(false);
    }
  };

  const portValid = Number(port) > 0 && Number(port) <= 65535;
  // 没有本地会话时改端口不会生效（`connect_set_port` 改的是正在跑的会话）
  const inSession = livePort != null;
  const portDesc = !inSession
    ? "进入房间后改这里才会生效"
    : portValid
      ? "已生效，好友那边自动跟着变"
      : "还没填，好友暂时进不来";

  return (
    <>
      <SettingGroup
        title="房间信息"
        desc={
          editing
            ? "改完点保存：房名、密码、版本会立刻同步给房间里的人。"
            : "房名和密码是给朋友认的；房间建好之后会一直留着，房主不在时显示为离线。"
        }
      >
        {/* 表单行之间不画分隔线：这一页是「填一张表」，不是一排设置项。
            SettingGroup 的 `& > * + *` 会给直接子项加分隔线，包一层就没有了。 */}
        <Box>
          <TextRow
            title="房间名"
            desc={nameTooLong ? "最多 24 个字" : "最多 24 个字，可以重名"}
            value={name}
            onChange={setName}
            placeholder="例如 小鑫的世界"
          />
          <TextRow
            title="房间介绍"
            desc={
              descriptionTooLong
                ? "最多 200 个字"
                : "写给准备进房的人看：怎么玩、什么规矩、装哪些模组"
            }
            value={description}
            onChange={setDescription}
            placeholder="例如 纯生存，不炸家，晚上开语音"
            multiline
            rows={3}
          />
          <SwitchRow
            title="私有房间"
            desc="打开后需要密码才能进；关掉就是谁都能进。"
            checked={isPrivate}
            onChange={(next) => {
              setIsPrivate(next);
              if (!next) setPassword("");
            }}
          />
          {/* 开关多出来的内容走统一的高度动画（grid 0fr↔1fr，同版本设置的展开） */}
          <Reveal open={isPrivate}>
            <TextRow
              title={editing ? "新密码" : "密码"}
              desc={
                editing
                  ? passwordBad
                    ? "密码要 4～64 个字符"
                    : "留空表示不改密码"
                  : passwordBad
                    ? "密码要 4～64 个字符"
                    : "进房间时要填；只发给你想请的人"
              }
              value={password}
              onChange={setPassword}
              placeholder="4～64 个字符"
            />
          </Reveal>
        </Box>
      </SettingGroup>

      <SettingGroup
        title="进服信息"
        desc="别人靠这些判断自己进不进得去。选本机已安装的版本，加载器会自动带上。"
      >
        <Box>
          <SelectRow
            title="游戏版本"
            desc={
              options.length === 0 ? "本机还没有可用的版本，先去下载页装一个" : undefined
            }
            value={picked}
            options={options.map((item) => ({ value: item.id, label: item.label }))}
            onChange={setPicked}
            width={220}
          />
          <NumberRow
            title="人数上限"
            desc="含房主在内，2～32 人"
            value={maxPlayers}
            onChange={setMaxPlayers}
            min={2}
            max={32}
          />
          <ActionRow title="封面" desc="可以不上传；上传后会自动压成小图">
            <Stack direction="row" sx={{ alignItems: "center", gap: 1 }}>
              <Box
                sx={{
                  width: 38,
                  height: 38,
                  flexShrink: 0,
                  borderRadius: 1,
                  overflow: "hidden",
                  bgcolor: (t) => alpha(t.palette.primary.main, 0.35),
                  display: "grid",
                  placeItems: "center",
                  fontSize: 15,
                  fontWeight: 600,
                }}
              >
                {coverUrl ? (
                  <Box
                    component="img"
                    src={coverUrl}
                    alt=""
                    sx={{ width: 1, height: 1, objectFit: "cover" }}
                  />
                ) : (
                  Array.from(name)[0] ?? "房"
                )}
              </Box>
              <Button size="small" onClick={() => fileRef.current?.click()}>
                {coverUrl ? "换一张" : "选图"}
              </Button>
            </Stack>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(event) => {
                void pickCover(event.target.files?.[0]);
                event.target.value = "";
              }}
            />
          </ActionRow>

          {/* 端口是这间房「进得去」的最后一个条件，和版本 / 人数同级，不另开一张卡 */}
          {editing && (
            <ActionRow title="游戏端口" desc={portDesc}>
              <Stack direction="row" sx={{ alignItems: "center", gap: 1 }}>
                <TextField
                  label="端口"
                  size="small"
                  value={port}
                  onChange={(event) => setPort(event.target.value.replace(/[^0-9]/g, ""))}
                  placeholder="扫不到就自己填"
                  sx={{ width: 120 }}
                  error={port.length > 0 && !portValid}
                />
                <Button
                  variant="outlined"
                  size="small"
                  onClick={() => void scan()}
                  disabled={scanning}
                >
                  {scanning ? "扫描中…" : "扫描本机"}
                </Button>
              </Stack>
            </ActionRow>
          )}

          {/* 保存跟着表单走，不再单独占一张卡 */}
          <Box sx={{ px: 2, py: 1.5 }}>
            <Button
              fullWidth
              variant="contained"
              sx={BUTTON_SX}
              disabled={!canSubmit}
              onClick={() => void submit()}
            >
              {busy ? "正在处理…" : editing ? "保存修改" : "创建并进入"}
            </Button>
            {hint && (
              <Typography
                sx={{
                  fontSize: 12,
                  color: hint.startsWith("已保存") ? "text.secondary" : "error.main",
                  mt: 1,
                }}
              >
                {hint}
              </Typography>
            )}
          </Box>
        </Box>
      </SettingGroup>
    </>
  );
}
