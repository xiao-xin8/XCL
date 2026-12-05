import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  Box,
  Button,
  CircularProgress,
  IconButton,
  Paper,
  Stack,
  Tooltip,
  Typography,
  alpha,
} from "@mui/material";
import { invoke } from "@tauri-apps/api/core";
import CheckOutlined from "@mui/icons-material/CheckOutlined";
import AddOutlined from "@mui/icons-material/AddOutlined";
import UploadOutlined from "@mui/icons-material/UploadOutlined";
import StorefrontOutlined from "@mui/icons-material/StorefrontOutlined";
import ArrowBackOutlined from "@mui/icons-material/ArrowBackOutlined";
import RefreshOutlined from "@mui/icons-material/RefreshOutlined";
import CloseOutlined from "@mui/icons-material/CloseOutlined";
import BrokenImageOutlined from "@mui/icons-material/BrokenImageOutlined";
import type { AccountAppearance, AccountTexture, AppError } from "../../lib/types";
import { toAppError } from "../../lib/types";
import { loadPresets, presetUrl } from "../../lib/presets";
import { invalidate } from "../../lib/api";
import UploadTextureDialog from "./UploadTextureDialog";
import steveUrl from "/skins/steve.png";
import PillTabs from "../PillTabs";
import SkinViewer3D from "../SkinViewer3D";
import Loading from "../Loading";
import ErrorState from "../ErrorState";
import {
  getSkinThumb,
  getCapeThumb,
  getSkinThumbSync,
  getCapeThumbSync,
  preloadThumbs,
  subscribeThumbs,
} from "../../lib/skinThumb";
import { getSourceSync, loadSources, subscribeSources } from "../../lib/skinSource";
import { playEnter } from "../../motion/pageMotion";
import { useToast } from "../Toast";

type Kind = "skin" | "cape";
type View = "mine" | "store";

/** 列表里的一项：静态素材（无 texId）或素材库条目（有 texId）。 */
type Item = {
  key: string;
  name: string;
  url: string;
  texId?: string;
  /** 加入「我的库」用的 id：预设名或素材库 id。商店里靠它判断是否已拥有。 */
  ownId?: string;
};

const KIND_TABS = [
  { value: "skin" as Kind, label: "皮肤" },
  { value: "cape" as Kind, label: "披风" },
];

/**
 * 外观：左独立预览卡 + 右容器。
 *
 * 右容器顶部一排：皮肤/披风 Tab + 商店 / 上传 / 应用（图标，颜色由浅到深）。
 * 「我的」= 自己上传的；「商店」= 站点静态素材 + 公开上传。选中只改预览，
 * 点「应用」才真正换上。缩略图单例 3D 渲染 + 缓存，贴图直连 URL。
 */
export default function AppearanceSection(props: {
  appearance: AccountAppearance | null;
  ready: boolean;
  error: AppError | null;
  onChanged: () => void;
}) {
  const { appearance, ready, error, onChanged } = props;
  const toast = useToast();

  const [kind, setKind] = useState<Kind>("skin");
  const [view, setView] = useState<View>("mine");
  // 皮肤 / 披风各自的「待应用选中项」分开存：换 Tab 不会互相清掉，
  // 预览能跨 Tab 保持（比如披风那边选了件披风，切到皮肤 Tab 预览里还穿着它）。
  const [selectedSkin, setSelectedSkin] = useState<Item | null>(null);
  const [selectedCape, setSelectedCape] = useState<Item | null>(null);
  const [mine, setMine] = useState<Record<Kind, Item[]>>({ skin: [], cape: [] });
  const [store, setStore] = useState<Record<Kind, Item[]>>({ skin: [], cape: [] });
  // 已经「加入我的库」的 id。商店里靠它把卡片置灰、不再允许选中。
  const [owned, setOwned] = useState<Record<Kind, Set<string>>>({
    skin: new Set<string>(),
    cape: new Set<string>(),
  });
  const [loading, setLoading] = useState(false);
  const [listError, setListError] = useState<AppError | null>(null);
  const [presetError, setPresetError] = useState(false);
  const [busy, setBusy] = useState(false);
  const mineRef = useRef<HTMLDivElement>(null);
  const storeRef = useRef<HTMLDivElement>(null);

  const reload = useCallback(async () => {
    setLoading(true);
    setListError(null);
    try {
      const [mineSkin, pubSkin, mineCape, pubCape, ownedSkin, ownedCape] = await Promise.all([
        invoke<AccountTexture[]>("connect_account_textures", { kind: "skin", scope: "mine" }),
        invoke<AccountTexture[]>("connect_account_textures", { kind: "skin", scope: "public" }),
        invoke<AccountTexture[]>("connect_account_textures", { kind: "cape", scope: "mine" }),
        invoke<AccountTexture[]>("connect_account_textures", { kind: "cape", scope: "public" }),
        invoke<string[]>("connect_account_owned", { kind: "skin" }),
        invoke<string[]>("connect_account_owned", { kind: "cape" }),
      ]);

      // 素材库 id → url 映射（皮肤和披风各自一份）。owned 的 id 里可能混着
      // 素材库 id（如 s_xxx）和站点预设名；只有素材库 id 才用 xcld 地址，
      // 其余按预设拼站点地址 —— 和官网 texUrl 的分流一致。
      const skinUrlById = new Map<string, string>();
      const capeUrlById = new Map<string, string>();
      for (const t of [...mineSkin, ...pubSkin]) skinUrlById.set(t.id, t.url);
      for (const t of [...mineCape, ...pubCape]) capeUrlById.set(t.id, t.url);

      setOwned({ skin: new Set(ownedSkin), cape: new Set(ownedCape) });

      // 「我的」= 我上传的素材 + 我添加的（owned，可能是预设名或素材 id）
      const mineLists = {
        skin: dedupe([
          ...texItems(mineSkin),
          ...ownedItems("skin", ownedSkin, skinUrlById),
        ]),
        cape: dedupe([
          ...texItems(mineCape),
          ...ownedItems("cape", ownedCape, capeUrlById),
        ]),
      };
      // 先把磁盘上已有的缩略图读进内存，再落 state：挂载首帧就能同步命中，
      // 不会先画一排转圈再一张张换。没命中时这一步几乎不花时间。
      await preloadThumbLists(mineLists);
      setMine(mineLists);

      // 静态素材：失败不影响「我的」，商店里只少这一块
      let presetSkin: Item[] = [];
      let presetCape: Item[] = [];
      try {
        const [ps, pc] = await Promise.all([loadPresets("skin"), loadPresets("cape")]);
        presetSkin = ps.map(presetItem);
        presetCape = pc.map(presetItem);
        setPresetError(false);
      } catch {
        setPresetError(true);
      }

      const storeLists = {
        skin: dedupe([...presetSkin, ...texItems(pubSkin)]),
        cape: dedupe([...presetCape, ...texItems(pubCape)]),
      };
      await preloadThumbLists(storeLists);
      setStore(storeLists);
    } catch (err) {
      setListError(toAppError(err, "读取素材失败"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void reload();
    // 只依赖 mount：素材列表挂载即拉一次，不反复 reload
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 数据回来后让「当前可见层」的卡片逐块掉落。用 ref 挡住重复触发：
  // 同一个 (view, kind) 组合只播一次（首载 + 切 Tab / 切商店各算一次新组合）。
  const playedKey = useRef<string>("");
  useEffect(() => {
    if (loading || !ready) return;
    const key = `${view}:${kind}`;
    const target = view === "mine" ? mineRef.current : storeRef.current;
    if (!target) return;
    // 同一个 key 不重复播（首载播过了，切走又切回来且数据没变就不重播）
    if (playedKey.current === key) return;
    playedKey.current = key;
    playEnter(target);
  }, [loading, ready, kind, view]);

  // 换 Tab 不再清空选中 —— 皮肤/披风是独立维度，各留各的预览。
  const model: "default" | "slim" = appearance?.model === "slim" ? "slim" : "default";

  // 源图到了要重渲染：预览和卡片都同步读缓存，靠这个 tick 把新图带出来。
  const [, bumpSourceTick] = useState(0);
  useEffect(() => subscribeSources(() => bumpSourceTick((t) => t + 1)), []);

  // 工具条够宽就把按钮文字也显示出来（图标 + 文字更好认），窄了退回纯图标。
  // 用 ResizeObserver 量工具条本身，而不是窗口：窗口大小不等于这块地方大小。
  const barRef = useRef<HTMLDivElement>(null);
  const [wideBar, setWideBar] = useState(false);
  /** 上传走弹窗：先选文件、看预览，再决定是否公开。 */
  const [uploadOpen, setUploadOpen] = useState(false);
  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    // 「我的」有 4 个按钮，阈值高一些；商店只有 2 个，早一点放文字
    const need = view === "store" ? 430 : 560;
    const observer = new ResizeObserver(() => setWideBar(el.clientWidth >= need));
    observer.observe(el);
    return () => observer.disconnect();
  }, [view]);

  // 选中 / 当前外观一变，就立刻去要源图（命中磁盘是毫秒级，没命中才开始下载）。
  // 提前这一步，是为了让「点一下」和「开始加载」之间没有空档。
  useEffect(() => {
    const urls: string[] = [];
    if (selectedSkin) urls.push(selectedSkin.url);
    if (selectedCape) urls.push(selectedCape.url);
    if (appearance?.skinUrl) urls.push(appearance.skinUrl);
    if (appearance?.capeUrl) urls.push(appearance.capeUrl);
    if (urls.length > 0) void loadSources(urls);
  }, [selectedSkin, selectedCape, appearance?.skinUrl, appearance?.capeUrl]);

  // 预览：角色身体（皮肤）永远要有，否则人物直接消失。
  // 皮肤和披风各自独立：皮肤选中的披风 = 选中皮肤，披风 = 选中披风。
  // 没选中就落到「当前已穿的」；皮肤没穿过就给默认 Steve 兜底。
  //
  // 一律优先用后端缓存回来的 dataURL：远端 URL 每次都要出网（单张 TTFB 1~3.7 秒），
  // 点一下换皮肤就干等，那正是要消灭的。还没取到时先保持原来那件（上面盖转圈），
  // 别把远端 URL 塞给 viewer 让它自己去慢慢拉。
  const currentSkinSrc = appearance?.skinUrl
    ? (getSourceSync(appearance.skinUrl) ?? appearance.skinUrl)
    : steveUrl;
  const currentCapeSrc = appearance?.capeUrl
    ? (getSourceSync(appearance.capeUrl) ?? appearance.capeUrl)
    : null;
  const selectedSkinSrc = selectedSkin ? getSourceSync(selectedSkin.url) : null;
  const selectedCapeSrc = selectedCape ? getSourceSync(selectedCape.url) : null;
  const previewSkin = selectedSkin ? (selectedSkinSrc ?? currentSkinSrc) : currentSkinSrc;
  const previewCape = selectedCape ? (selectedCapeSrc ?? currentCapeSrc) : currentCapeSrc;
  // 选中了但源图还没到：预览里显示的还是上一件，必须给个「在处理」的信号
  const previewPending =
    (!!selectedSkin && !selectedSkinSrc) || (!!selectedCape && !selectedCapeSrc);

  // 当前 Tab 对应的选中项（应用/复位都针对当前 Tab 的维度）。
  const activeSelected = kind === "skin" ? selectedSkin : selectedCape;
  // 商店里：选中项是否已经在我的库里（在库里的卡片是灰的，本来也选不上）。
  const activeOwned = !!activeSelected?.ownId && owned[kind].has(activeSelected.ownId);
  // 点选：写进当前 Tab 对应的维度。
  const pick = useCallback(
    (item: Item) => {
      if (kind === "skin") setSelectedSkin(item);
      else setSelectedCape(item);
    },
    [kind],
  );

  const apply = useCallback(async () => {
    if (!activeSelected || busy) return;
    const label = kind === "cape" ? "披风" : "皮肤";
    setBusy(true);
    try {
      if (activeSelected.texId) {
        await invoke("connect_account_equip_texture", { id: activeSelected.texId, model });
        toast(`已换上${label}`, "success");
      } else {
        // 站点静态素材：没有素材 id，按 URL 设置；返回尺寸，用来判断是不是高清素材
        const size = await invoke<{ width: number; height: number }>(
          "connect_account_apply_texture_url",
          { url: activeSelected.url, kind, model },
        );
        // 皮肤原版只认 64×64（旧版 64×32）、披风只认 64×32；更大的要靠客户端 Mod
        const hd = size.width > 64 || size.height > (kind === "skin" ? 64 : 32);
        if (hd) {
          // 不拦，只提醒：装没装 OptiFine / HD 皮肤 Mod 决定它在游戏里是否正确
          toast(
            `已换上${label}：${size.width}×${size.height} 属高清素材，原版客户端会显示错位，需要 OptiFine 或 HD 皮肤 Mod`,
            "info",
          );
        } else {
          toast(`已换上${label}`, "success");
        }
      }
      if (kind === "skin") setSelectedSkin(null);
      else setSelectedCape(null);
      // 让父组件重新拉 appearance + profile，预览跟着刷新
      onChanged();
    } catch (err) {
      toast(toAppError(err, "应用失败").message, "error");
    } finally {
      setBusy(false);
    }
  }, [activeSelected, busy, model, kind, toast, onChanged]);

  /** 皮肤/披风不做压缩：原图直传（像素图一缩就糊、尺寸也不对）。 */
  const uploadTexture = useCallback(
    async (file: File, name: string, isPublic: boolean): Promise<boolean> => {
      setBusy(true);
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        await invoke("connect_account_upload_texture_bytes", {
          kind,
          // 不填名字就用文件名（弹窗里已经预填），再兜一层
          name: (name || file.name.replace(/\.[^.]+$/, "")).slice(0, 40),
          public: isPublic,
          bytes: Array.from(bytes),
        });
        // 公开素材会发积分：余额和任务进度在别的分区显示，这里顺手失效
        if (isPublic) {
          invalidate("connect_account_points_tasks");
          invalidate("connect_account_points_overview");
        }
        toast(isPublic ? "已上传并公开到商店" : "已上传", "success");
        setView("mine");
        await reload();
        return true;
      } catch (err) {
        toast(toAppError(err, "上传失败").message, "error");
        return false;
      } finally {
        setBusy(false);
      }
    },
    [kind, reload, toast],
  );

  /** 复位：卸下当前皮肤/披风（回到默认）。 */
  const reset = useCallback(async () => {
    if (busy) return;
    setBusy(true);
    try {
      await invoke("connect_account_remove_texture", { kind });
      toast(kind === "cape" ? "已复位披风" : "已复位皮肤", "success");
      if (kind === "skin") setSelectedSkin(null);
      else setSelectedCape(null);
      onChanged();
    } catch (err) {
      toast(toAppError(err, "复位失败").message, "error");
    } finally {
      setBusy(false);
    }
  }, [kind, busy, toast, onChanged]);

  /**
   * 商店：把选中的素材「加入我的库」。
   *
   * 注意这不是「应用」—— 和官网的 `POST /v1/account/{skins|capes}/own` 一样，
   * 只是把这个 id 记进自己的库里，之后它出现在「我的」里，随时可以换回来。
   */
  const addToLibrary = useCallback(async () => {
    const item = activeSelected;
    if (!item?.ownId || busy || owned[kind].has(item.ownId)) return;
    setBusy(true);
    try {
      const ids = await invoke<string[]>("connect_account_own", { kind, id: item.ownId });
      setOwned((prev) => ({ ...prev, [kind]: new Set(ids) }));
      // 直接塞进「我的」，不重拉列表：预设清单还要走一次网络，没必要
      setMine((prev) => ({ ...prev, [kind]: dedupe([...prev[kind], item]) }));
      if (kind === "skin") setSelectedSkin(null);
      else setSelectedCape(null);
      toast(kind === "cape" ? "已加入披风库" : "已加入皮肤库", "success");
    } catch (err) {
      toast(toAppError(err, "添加失败").message, "error");
    } finally {
      setBusy(false);
    }
  }, [activeSelected, busy, kind, owned, toast]);

  if (!ready) {
    return (
      <Box sx={{ py: 6, display: "grid", placeItems: "center" }}>
        <Loading />
      </Box>
    );
  }

  if (error) {
    return <ErrorState variant="banner" error={error} />;
  }

  return (
    <Stack
      direction="row"
      spacing={1.5}
      sx={{ alignItems: "stretch", flex: 1, minHeight: 0 }}
    >
      {/* 左：独立预览卡 */}
      <Paper
        variant="outlined"
        sx={{
          width: 220,
          flexShrink: 0,
          alignSelf: "flex-start",
          borderRadius: 1,
          p: 1.5,
          display: "flex",
          flexDirection: "column",
          gap: 1,
        }}
      >
        <Box
          sx={{
            position: "relative",
            width: "100%",
            height: 248,
            display: "grid",
            placeItems: "center",
            overflow: "hidden",
          }}
        >
          {previewSkin || previewCape ? (
            <SkinViewer3D skinUrl={previewSkin} capeUrl={previewCape} model={model} height={236} />
          ) : (
            <Typography sx={{ fontSize: 11.5, color: "text.secondary" }}>还没有外观</Typography>
          )}
          {/* 选中的图还在取：压一层淡底 + 转圈。不挡点击（pointerEvents none），
              否则下面的「退出预览」按钮就点不到了。 */}
          {previewPending && (
            <Box
              sx={{
                position: "absolute",
                inset: 0,
                zIndex: 1,
                display: "grid",
                placeItems: "center",
                pointerEvents: "none",
                bgcolor: (t) => alpha(t.palette.background.paper, 0.55),
              }}
            >
              <Loading />
            </Box>
          )}
          {/* 只要有任一维度在预览，就给一个圆形叉。
              「退出预览」是两个维度一起退 —— 之前只清当前 Tab，于是站在皮肤 Tab
              点它等于什么都没发生（清的是本来就没选的那一边），看着就是「点了没反应」。 */}
          {(selectedSkin || selectedCape) && (
            <Tooltip title="退出预览" placement="right">
              <IconButton
                size="small"
                onClick={() => {
                  setSelectedSkin(null);
                  setSelectedCape(null);
                }}
                disabled={busy}
                sx={{
                  position: "absolute",
                  left: 2,
                  bottom: 2,
                  width: 26,
                  height: 26,
                  p: 0,
                  borderRadius: "50%",
                  bgcolor: "primary.main",
                  color: "primary.contrastText",
                  boxShadow: (t) => t.shadows[2],
                  "&:hover": { bgcolor: "primary.dark" },
                }}
              >
                <CloseOutlined sx={{ fontSize: 16 }} />
              </IconButton>
            </Tooltip>
          )}
        </Box>
      </Paper>

      {/* 右：大容器 */}
      <Paper
        variant="outlined"
        sx={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          borderRadius: 1,
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* 一排：Tab 占满整条 + 右侧动作。
            「我的」= 上传 / 复位 / 应用；「商店」= 返回 / 添加（入库，不是应用）。
            宽了就显示文字 + 图标，窄了只剩图标。 */}
        <Box
          ref={barRef}
          sx={{
            display: "flex",
            alignItems: "center",
            gap: 1,
            px: 1.5,
            py: 1,
            borderBottom: "1px solid",
            borderColor: "divider",
          }}
        >
          {/* Tab 条给个宽度上限：窗口再宽也不拉成一条长龙，窄了照样跟着缩。
              上限之后多出来的空白由下面的弹性块吃掉，按钮依旧贴右。 */}
          <Box sx={{ width: "min(100%, 720px)", minWidth: 0, flexShrink: 1 }}>
            <PillTabs items={KIND_TABS} value={kind} onChange={setKind} />
          </Box>
          <Box sx={{ flex: 1 }} />
          <Box sx={{ display: "flex", alignItems: "center", gap: 1, flexShrink: 0 }}>
            {view === "store" ? (
              <>
                <Tooltip title="返回我的">
                  <IconButton
                    size="small"
                    onClick={() => setView("mine")}
                    sx={{ color: "text.secondary" }}
                  >
                    <ArrowBackOutlined fontSize="small" />
                  </IconButton>
                </Tooltip>
                <BarButton
                  wide={wideBar}
                  variant="contained"
                  icon={<AddOutlined sx={{ fontSize: 18 }} />}
                  label="添加"
                  title={activeOwned ? "已经在你的库里" : "加入我的库"}
                  disabled={!activeSelected?.ownId || activeOwned || busy}
                  onClick={() => void addToLibrary()}
                />
              </>
            ) : (
              <>
                <Tooltip title="皮肤商店">
                  <IconButton
                    size="small"
                    onClick={() => setView("store")}
                    sx={{ color: "text.secondary" }}
                  >
                    <StorefrontOutlined fontSize="small" />
                  </IconButton>
                </Tooltip>
                <BarButton
                  wide={wideBar}
                  icon={<UploadOutlined sx={{ fontSize: 18 }} />}
                  label="上传"
                  disabled={busy}
                  onClick={() => setUploadOpen(true)}
                />
                <BarButton
                  wide={wideBar}
                  icon={<RefreshOutlined sx={{ fontSize: 18 }} />}
                  label="复位"
                  disabled={busy}
                  onClick={() => void reset()}
                />
                <BarButton
                  wide={wideBar}
                  variant="contained"
                  icon={<CheckOutlined sx={{ fontSize: 18 }} />}
                  label="应用"
                  disabled={!activeSelected || busy}
                  onClick={() => void apply()}
                />
              </>
            )}
          </Box>
        </Box>

        {/* 两层：我的 / 商店，横向滑动；撑满右容器剩余高度 */}
        <Box sx={{ position: "relative", overflow: "hidden", flex: 1, minHeight: 240 }}>
          <Box
            ref={mineRef}
            sx={{
              height: "100%",
              p: 1.5,
              overflowY: "auto",
              scrollbarGutter: "stable",
              transform: view === "mine" ? "translateX(0)" : "translateX(-100%)",
              transition: "transform 320ms cubic-bezier(0.4, 0, 0.2, 1)",
            }}
          >
            <Grid
              kind={kind}
              items={mine[kind]}
              loading={loading}
              busy={busy}
              selectedKey={activeSelected?.key ?? null}
              empty="还没有上传过素材，点上方上传按钮加一张。"
              onPick={pick}
            />
          </Box>

          <Box
            ref={storeRef}
            sx={{
              position: "absolute",
              inset: 0,
              p: 1.5,
              overflowY: "auto",
              scrollbarGutter: "stable",
              transform: view === "store" ? "translateX(0)" : "translateX(100%)",
              transition: "transform 320ms cubic-bezier(0.4, 0, 0.2, 1)",
            }}
          >
            <Grid
              kind={kind}
              items={store[kind]}
              loading={loading}
              busy={busy}
              selectedKey={activeSelected?.key ?? null}
              ownedIds={owned[kind]}
              empty={
                presetError
                  ? "商店素材暂时拉不到，检查一下网络。"
                  : "商店里还没有素材。"
              }
              onPick={pick}
            />
          </Box>
        </Box>

        {listError && (
          <Box sx={{ px: 1.5, pb: 1.5 }}>
            <ErrorState variant="banner" error={listError} onRetry={() => void reload()} />
          </Box>
        )}
      </Paper>

      <UploadTextureDialog
        open={uploadOpen}
        kind={kind}
        model={model}
        skinUrl={currentSkinSrc ?? steveUrl}
        capeUrl={currentCapeSrc ?? null}
        busy={busy}
        onClose={() => setUploadOpen(false)}
        onSubmit={uploadTexture}
      />
    </Stack>
  );
}

/** 工具条上的动作按钮：够宽就「图标 + 文字」，窄了只剩图标（悬停给提示）。 */
function BarButton({
  icon,
  label,
  title,
  wide,
  variant = "outlined",
  disabled,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  /** 悬停提示；不传就用 label。窄的时候才有意义。 */
  title?: string;
  wide: boolean;
  variant?: "outlined" | "contained";
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <Tooltip title={wide ? "" : (title ?? label)}>
      <Button
        variant={variant}
        size="small"
        disabled={disabled}
        onClick={onClick}
        sx={{ minWidth: 0, px: wide ? 1.5 : 1.25 }}
      >
        <Box sx={{ display: "flex", alignItems: "center", gap: wide ? 0.75 : 0 }}>
          {icon}
          {wide && (
            <Box component="span" sx={{ fontSize: 12.5, whiteSpace: "nowrap" }}>
              {label}
            </Box>
          )}
        </Box>
      </Button>
    </Tooltip>
  );
}

/** 3D 缩略图网格；点一下只选中。 */
function Grid({
  kind,
  items,
  loading,
  busy,
  selectedKey,
  empty,
  ownedIds,
  onPick,
}: {
  kind: Kind;
  items: Item[];
  loading: boolean;
  busy: boolean;
  selectedKey: string | null;
  empty: string;
  /** 商店里「已经在我的库」的 id；命中就置灰、不给选。传空/不传表示不判。 */
  ownedIds?: Set<string>;
  onPick: (item: Item) => void;
}) {
  if (loading && items.length === 0) {
    return (
      <Box sx={{ py: 5, display: "grid", placeItems: "center" }}>
        <Loading />
      </Box>
    );
  }
  if (items.length === 0) {
    return (
      <Typography sx={{ fontSize: 12, color: "text.secondary", lineHeight: 1.7, py: 2 }}>
        {empty}
      </Typography>
    );
  }
  return (
    <Box
      data-page-stagger
      sx={{
        display: "grid",
        gridTemplateColumns: "repeat(auto-fill, minmax(96px, 1fr))",
        gap: 1.25,
      }}
    >
      {items.map((t) => {
        const active = selectedKey === t.key;
        // 商店里已经在库的素材：置灰、不给选 —— 选中它没有任何意义
        const isOwned = !!ownedIds && !!t.ownId && ownedIds.has(t.ownId);
        const card = (
          <Box
            key={t.key}
            onClick={() => (busy || isOwned ? undefined : onPick(t))}
            sx={{
              border: "1px solid",
              borderColor: active ? "primary.main" : "divider",
              borderWidth: active ? 2 : 1,
              borderRadius: 1,
              overflow: "hidden",
              bgcolor: "surface.paper",
              cursor: isOwned ? "default" : busy ? "default" : "pointer",
              opacity: isOwned ? 0.42 : busy ? 0.6 : 1,
              filter: isOwned ? "grayscale(1)" : undefined,
              "&:hover": {
                borderColor: isOwned ? "divider" : active ? "primary.main" : "text.disabled",
              },
            }}
          >
            <Thumb kind={kind} url={t.url} />
            <Typography sx={{ fontSize: 10.5, px: 0.75, py: 0.5 }} noWrap>
              {t.name}
            </Typography>
          </Box>
        );
        if (!isOwned) return card;
        return (
          <Tooltip key={t.key} title="已加入你的库">
            {card}
          </Tooltip>
        );
      })}
    </Box>
  );
}

/** 缩略图：单例 3D 渲染 + 缓存 + 按需渲染；渲染失败降级为原始 PNG 平铺。 */
function Thumb({ kind, url }: { kind: Kind; url: string }) {
  // 挂载首帧同步读缓存：命中就秒出，不再「转圈 → 异步 Promise → 出图」闪一下。
  const [src, setSrc] = useState<string | null>(() =>
    kind === "cape" ? getCapeThumbSync(url) : getSkinThumbSync(url),
  );
  const [failed, setFailed] = useState(false);
  const [inView, setInView] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);

  // 按需：进入视口才置 inView，离开不取消（渲染一次就够了）
  useEffect(() => {
    const el = boxRef.current;
    if (!el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setInView(true);
      },
      { rootMargin: "200px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);

  // 缓存可能比挂载晚到（预取还没回来 / 刚在别处渲染完）：订阅一次，
  // 命中就把图换上。同一张的 dataURL 不会变，重复 set 同一个值 React 会跳过。
  useEffect(() => {
    const read = () => (kind === "cape" ? getCapeThumbSync(url) : getSkinThumbSync(url));
    const sync = read();
    if (sync) setSrc(sync);
    return subscribeThumbs(() => {
      const hit = read();
      if (hit) setSrc(hit);
    });
  }, [kind, url]);

  useEffect(() => {
    if (!inView) return;
    let alive = true;
    setFailed(false);
    const render = kind === "cape" ? getCapeThumb(url) : getSkinThumb(url);
    render.then((data) => {
      if (!alive) return;
      // 缓存命中时 data 可能和当前 src 相同，这里只在有值时才覆盖
      if (data) setSrc(data);
      else if (!src) setFailed(true);
    });
    return () => {
      alive = false;
    };
    // src 不进依赖：避免出图后又触发一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inView, kind, url]);

  // 渲染失败：留个空槽 + 一个淡淡的坏图图标。
  // 以前是「把原图铺上来兜底」，可披风原图是 64×32 的展开贴图，铺出来就是
  // 两片碎布（截图里那样），比空着更像出故障。
  if (failed) {
    return (
      <Box
        ref={boxRef}
        sx={{
          width: "100%",
          aspectRatio: "1",
          display: "grid",
          placeItems: "center",
          bgcolor: (t) => alpha(t.palette.text.primary, 0.03),
        }}
      >
        <BrokenImageOutlined sx={{ fontSize: 18, color: "text.disabled" }} />
      </Box>
    );
  }

  if (!src) {
    return (
      <Box
        ref={boxRef}
        sx={{
          width: "100%",
          aspectRatio: "1",
          display: "grid",
          placeItems: "center",
          bgcolor: (t) => alpha(t.palette.text.primary, 0.03),
        }}
      >
        <CircularProgress size={16} />
      </Box>
    );
  }
  return (
    <Box
      ref={boxRef}
      component="img"
      src={src}
      alt=""
      draggable={false}
      sx={{
        width: "100%",
        aspectRatio: "1",
        objectFit: "contain",
        display: "block",
        bgcolor: (t) => alpha(t.palette.text.primary, 0.03),
      }}
    />
  );
}

function texItems(list: AccountTexture[]): Item[] {
  return list.map((t) => ({
    key: `tex:${t.id}`,
    name: t.name || t.id,
    url: t.url,
    texId: t.id,
    ownId: t.id,
  }));
}

/** 「我添加的」：owned id 可能是素材库 id（用 xcld url）或站点预设名（拼预设 url）。 */
function ownedItems(
  kind: Kind,
  ids: string[],
  texUrlById: Map<string, string>,
): Item[] {
  return ids.map((id) => {
    const texUrl = texUrlById.get(id);
    if (texUrl) {
      // 素材库素材：和「我上传的」共用同一 key，dedupe 时天然去重
      return { key: `tex:${id}`, name: id, url: texUrl, texId: id, ownId: id };
    }
    return { key: `preset:${id}`, name: id, url: presetUrl(kind, id), ownId: id };
  });
}

function presetItem(p: { id: string; url: string }): Item {
  return { key: `preset:${p.id}`, name: p.id, url: p.url, ownId: p.id };
}

function dedupe(list: Item[]): Item[] {
  const seen = new Set<string>();
  const out: Item[] = [];
  for (const item of list) {
    if (seen.has(item.key)) continue;
    seen.add(item.key);
    out.push(item);
  }
  return out;
}

/** 把两层列表里的图一次性喂给缩略图缓存（批量读盘，各自一个 IPC）。 */
function preloadThumbLists(lists: Record<Kind, Item[]>): Promise<void> {
  return Promise.all([
    preloadThumbs("skin", lists.skin.map((item) => item.url)),
    preloadThumbs("cape", lists.cape.map((item) => item.url)),
  ]).then(() => undefined);
}
