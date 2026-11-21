import { useCallback, useEffect, useRef, useState } from "react";
import { Box, Button, IconButton, TextField, Typography, alpha } from "@mui/material";
import AddIcon from "@mui/icons-material/Add";
import RemoveIcon from "@mui/icons-material/Remove";
import Rotate90DegreesCwIcon from "@mui/icons-material/Rotate90DegreesCw";
import { invoke } from "@tauri-apps/api/core";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { blueprintColor, renderBlueprintTopView, rotateBlueprint } from "../../lib/blueprint";
import { toAppError, type AppError, type Blueprint, type BlockTexture, type EntityKind, type MapDimension, type MapEntity, type MapTile, type PasteStats, type SaveView, type TerrainChunk } from "../../lib/types";
import ErrorState from "../ErrorState";
import Loading from "../Loading";
import PillTabs from "../PillTabs";
import { useToast } from "../Toast";
import BlueprintPreviewDialog from "./BlueprintPreviewDialog";
import VoxelViewer3D, { type EditPreview, type VoxelViewerApi } from "./VoxelViewer3D";
import TerrainEditPanel from "./TerrainEditPanel";
import HoldButton from "../HoldButton";
import { DURATION, EASE } from "../../motion/tokens";

/** 瓦片边长，和后端 `TILE_PIXELS` 必须一致。 */
const TILE = 128;
/** 最远一级：1 像素 = 4 方块（后端 zoom 2）。 */
const MIN_ZOOM = -2;
/** 最近一级：1 方块 = 16 像素。再往上就是无意义的马赛克。 */
const MAX_ZOOM = 4;
/** 后端真正渲染的最深层级，之后靠 Leaflet 放大已有瓦片。 */
const MAX_NATIVE_ZOOM = 0;
/** 默认进去的层级：再放大一点（1 方块 = 4 像素），首屏更聚焦、加载更快。 */
const DEFAULT_ZOOM = 2;
/** 主世界维度 id。下界/末地没有出生点，中心归 (0,0)。 */
const DIM_OVERWORLD = "minecraft:overworld";
/** 3D 预览取地形时，蓝图四周各留多少格（1 个 chunk 的余量，再多 JSON 太重）。 */
const TERRAIN_PAD = 16;
/** 地表壳往下取几层。 */
const TERRAIN_DEPTH = 6;
/** 和后端 `terrain::MAX_CHUNKS` 一致。 */
const MAX_TERRAIN_CHUNKS = 128;
/** 蓝图高度的合法范围：1.18+ 世界是 -64..319，两头各留几格。 */
const MIN_BLUEPRINT_Y = -64;
const MAX_BLUEPRINT_Y = 320;

function clampBlueprintY(y: number): number {
  return Math.max(MIN_BLUEPRINT_Y, Math.min(MAX_BLUEPRINT_Y, Math.round(y)));
}

/** 地图浏览位置（center 存世界坐标 x / z，不是 Leaflet 的 lat / lng）。 */
type SavedMapView = { x: number; z: number; zoom: number };

function mapViewKey(versionId: string, folderName: string, dimension: string): string {
  return `xcl.map.view.${versionId}.${folderName}.${dimension}`;
}

function readMapView(key: string): SavedMapView | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<SavedMapView>;
    if (
      typeof v.x === "number" &&
      typeof v.z === "number" &&
      typeof v.zoom === "number"
    ) {
      return { x: v.x, z: v.z, zoom: v.zoom };
    }
  } catch {
    // 坏数据 / localStorage 不可用都当没存过
  }
  return null;
}

function writeMapView(key: string, view: SavedMapView): void {
  try {
    localStorage.setItem(key, JSON.stringify(view));
  } catch {
    // 写不进去（隐私模式等）不影响功能
  }
}

/**
 * 世界坐标直接当地图坐标用的 CRS。
 *
 * `L.CRS.Simple` 默认 y 轴向「北」，而 Minecraft 的 z 轴向「南」（屏幕下），
 * 所以把 transformation 的 y 系数翻回来 —— 这样 `[z, x]` 就是方块坐标本身。
 */
const XclCRS = L.extend({}, L.CRS.Simple, {
  transformation: new L.Transformation(1, 0, 1, 0),
});

/**
 * 逐张 IPC 要瓦片的 TileLayer。
 *
 * 为什么不用 `L.tileLayer(url)` 直接给个地址：我们没有一个能被 WebView 直接
 * 请求的 HTTP 端点，瓦片要经过 Tauri 的命令拿。交给 `createTile` 自己填 `src`
 * 之后，Leaflet 的淡入、缩放过渡、瓦片保留全都照常生效 —— 它只关心
 * 这个 `<img>` 什么时候触发 load。
 */
function createTileLayer(
  versionId: string,
  folderName: string,
  dimension: string,
  onError?: (error: unknown) => void,
): L.TileLayer {
  const IpcTiles = L.TileLayer.extend({
    createTile(this: L.TileLayer, coords: L.Coords, done: L.DoneCallback) {
      const tile = document.createElement("img");
      tile.alt = "";
      tile.setAttribute("role", "presentation");

      // Leaflet 的 z 越小越远（0 = 1 像素 1 方块），后端 zoom 正好相反。
      const zoom = Math.max(0, -coords.z);

      invoke<MapTile>("save_map_tile", {
        versionId,
        folderName,
        dimension,
        zoom,
        tileX: coords.x,
        tileZ: coords.y,
      })
        .then((result) => {
          if (!result.dataUrl) {
            // 没有区块：不设 src，保持透明，也算这张瓦片「加载完成」
            done(undefined, tile);
            return;
          }
          tile.onload = () => done(undefined, tile);
          tile.onerror = () => done(new Error("地图瓦片解码失败"), tile);
          tile.src = result.dataUrl;
        })
        .catch((error: unknown) => {
          // 交给调用方提示；不提示的话整个地图就是一片空白，完全不知道为什么。
          onError?.(error);
          done(error instanceof Error ? error : new Error(String(error)), tile);
        });

      return tile;
    },
  });

  const Ctor = IpcTiles as unknown as new (
    url: string,
    options: L.TileLayerOptions,
  ) => L.TileLayer;

  return new Ctor("", {
    tileSize: TILE,
    minZoom: MIN_ZOOM,
    maxZoom: MAX_ZOOM,
    maxNativeZoom: MAX_NATIVE_ZOOM,
    // 缩放过程中就补瓦片，别等停下来
    updateWhenZooming: true,
    updateWhenIdle: false,
    // 视口外多留两圈，拖回来时不用重新请求
    keepBuffer: 2,
    noWrap: true,
  });
}

/** 实体类别 → 色点颜色。 */
const ENTITY_COLORS: Record<EntityKind, string> = {
  hostile: "#e53935",
  passive: "#43a047",
  neutral: "#f9a825",
  player: "#1e88e5",
};

/** 实体类别 → 图例文字。 */
const ENTITY_LABELS: Record<EntityKind, string> = {
  hostile: "敌对",
  passive: "被动",
  neutral: "中立",
  player: "玩家",
};

/** 图例展示顺序。 */
const ENTITY_ORDER: EntityKind[] = ["hostile", "neutral", "passive", "player"];

/** 缩到比这个更远就不画实体点（一个点会盖住太多方块、糊成一团）。 */
const ENTITY_MIN_ZOOM = 0;

/**
 * 拉取当前视口范围内的实体，清掉旧标记后重画。
 *
 * 实体是存档那一刻的静态位置，所以只在拖动/缩放结束时刷新一次视口，
 * 不做定时器 —— 和瓦片的按需加载是同一套模型。
 */
function loadEntities(
  map: L.Map,
  layer: L.LayerGroup,
  versionId: string,
  folderName: string,
  dimension: string,
) {
  // 缩到远处（1 像素盖多个方块）时实体点没意义，直接清掉。
  if (map.getZoom() < ENTITY_MIN_ZOOM) {
    layer.clearLayers();
    return;
  }
  const sw = map.getBounds().getSouthWest();
  const ne = map.getBounds().getNorthEast();
  // CRS 的 [lat, lng] 就是 [z, x]，见 XclCRS 的 transformation。
  invoke<MapEntity[]>("save_map_entities", {
    versionId,
    folderName,
    dimension,
    minX: sw.lng,
    minZ: sw.lat,
    maxX: ne.lng,
    maxZ: ne.lat,
  })
    .then((entities) => {
      layer.clearLayers();
      for (const e of entities) {
        L.circleMarker([e.z, e.x], {
          radius: 5,
          stroke: true,
          color: "rgba(0,0,0,0.45)",
          weight: 1,
          fillColor: ENTITY_COLORS[e.kind],
          fillOpacity: 0.92,
        })
          .bindTooltip(e.label, { direction: "top", offset: [0, -6] })
          .addTo(layer);
      }
    })
    .catch(() => {
      // 读不到实体（比如旧存档没有 entities 目录）也不打扰地图。
      layer.clearLayers();
    });
}

/**
 * 整页地图：Leaflet + 按需渲染的瓦片。
 *
 * 三件事交给 Leaflet，不自己写 canvas：
 * - 瓦片淡入（`fadeAnimation`，默认 200ms）
 * - 缩放时保留旧层级瓦片，新瓦片盖上去（不会一下白屏）
 * - 超过 `maxNativeZoom` 之后放大已有瓦片（像素块，但看得清）
 */
export default function SaveMapPage(props: {
  versionId: string;
  item: SaveView;
  editable?: boolean;
  /** 这个版本的游戏正在运行 / 准备中：存档文件可能正被写，地图要提示。 */
  running?: boolean;
  /** 应用成功后通知父组件退出编辑态（回详情页）。 */
  onExit?: () => void;
}) {
  const { versionId, item, editable = false, running = false, onExit } = props;
  const toast = useToast();

  /** 瓦片加载失败只提示一次，别每张瓦片刷一条 toast。 */
  const tileErrorShownRef = useRef(false);
  const notifyTileError = useRef<(error: unknown) => void>(() => {});
  notifyTileError.current = (error: unknown) => {
    if (tileErrorShownRef.current) return;
    tileErrorShownRef.current = true;
    toast(toAppError(error, "地图加载失败").message, "error");
  };

  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const blueprintLayerRef = useRef<L.ImageOverlay | null>(null);
  /** 蓝图投影的高亮边框（虚线矩形），拖动时和俯视图一起平移。 */
  const blueprintFrameRef = useRef<L.Rectangle | null>(null);
  /** 蓝图最小角当前的世界坐标 [x, z]。拖动时实时更新，供「应用」写回时定位。 */
  const blueprintAnchorRef = useRef<[number, number]>([0, 0]);
  const [error, setError] = useState<AppError | null>(null);
  const [zoom, setZoom] = useState(0);
  /** 当前看的维度，默认主世界。 */
  const [dimension, setDimension] = useState(DIM_OVERWORLD);
  /** 这个存档里有哪些维度可看；拿不到时只给主世界。 */
  const [dimensions, setDimensions] = useState<MapDimension[]>([]);
  /** 图例是否展开。默认收起，别满屏都是。 */
  const [legendOpen, setLegendOpen] = useState(false);
  /** 编辑态：已导入的蓝图（确认后投影到地图）。 */
  const [blueprint, setBlueprint] = useState<Blueprint | null>(null);
  /** 预览窗口正在展示的蓝图（确认前不落地）。 */
  const [preview, setPreview] = useState<Blueprint | null>(null);
  /** 蓝图中心当前的世界坐标 [x, z]，工具条上展示当前位置。 */
  const [blueprintCenter, setBlueprintCenter] = useState<[number, number] | null>(null);
  /** 写回进行中，禁用「应用」按钮防连点。 */
  const [pasting, setPasting] = useState(false);
  /** 手动高度 Y（字符串，空 = 自动贴地）。 */
  const [customY, setCustomY] = useState("");
  /** 悬停处的地表 Y（null = 没有数据 / 没在悬停）。 */
  const [hoverHeight, setHoverHeight] = useState<number | null>(null);

  /** 右侧 3D 预览是否展开。 */
  const [previewOpen, setPreviewOpen] = useState(false);
  /** 3D 里的地形（地表壳）。 */
  const [terrain, setTerrain] = useState<TerrainChunk[]>([]);
  /** 3D 里蓝图的初始位置（世界坐标：最小角 + 贴地 Y）。null = 还没拉到地形。 */
  const [previewAnchor, setPreviewAnchor] = useState<[number, number, number] | null>(null);
  /** 要拉地形的水平范围（世界坐标闭区间）。蓝图模式 = 蓝图外扩，编辑模式 = 选区外扩。 */
  const [terrainRange, setTerrainRange] = useState<[number, number, number, number] | null>(null);
  /** 当前地形对应的贴地 Y（蓝图底部），拖动时用它算 3D 位置。 */
  const groundYRef = useRef(0);
  /** 贴地 Y 的可渲染副本（工具条 / 高度输入框的占位显示用）。 */
  const [groundY, setGroundY] = useState(64);
  /** 当前实际用的高度（手动值或贴地值），拖动时按这个走。 */
  const heightRef = useRef(64);
  /** 3D 组件的命令式句柄：拖动时直接改 position，不走 React 重渲染。 */
  const viewerApiRef = useRef<VoxelViewerApi | null>(null);

  /** 选区模式：地图上拖矩形，框出要批量编辑的地形。 */
  const [selectMode, setSelectMode] = useState(false);
  /** 选区（世界坐标闭区间，已圆整）。null = 还没框。 */
  const [selection, setSelection] = useState<{
    x0: number;
    z0: number;
    x1: number;
    z1: number;
  } | null>(null);
  const selectionRef = useRef<typeof selection>(null);
  /** 选区矩形的 Leaflet 对象（「重画」时要把框一起藏掉）。 */
  const selectionRectRef = useRef<L.Rectangle | null>(null);
  /** 选区四角手柄。 */
  const selectionHandlesRef = useRef<L.CircleMarker[]>([]);
  /** 地形编辑对话框是否打开。 */
  const [editOpen, setEditOpen] = useState(false);
  /** 编辑预览：3D 里高亮「会被改到的体积」。null = 没有预览。 */
  const [editPreview, setEditPreview] = useState<EditPreview | null>(null);
  /** 方块贴图 + 中文名（按方块名索引）。缺的方块 3D 会回退成纯色块。 */
  const [blockTextures, setBlockTextures] = useState<Record<string, BlockTexture>>({});
  /** 已经请求过贴图的方块名，避免重复拉。 */
  const textureRequestedRef = useRef(new Set<string>());

  /** 缺什么补什么：只请求还没拉过贴图的方块。 */
  const ensureTextures = useCallback(
    (states: string[]) => {
      const missing: string[] = [];
      for (const state of states) {
        const name = state.replace(/^minecraft:/, "").split("[")[0];
        if (textureRequestedRef.current.has(name)) continue;
        textureRequestedRef.current.add(name);
        missing.push(name);
      }
      if (missing.length === 0) return;
      invoke<BlockTexture[]>("save_block_textures", { versionId, names: missing })
        .then((list) => {
          if (list.length === 0) return;
          setBlockTextures((prev) => {
            const next = { ...prev };
            for (const item of list) next[item.name] = item;
            return next;
          });
        })
        .catch(() => {
          // 取不到贴图不算错误：3D 回退成纯色块，列表回退成英文 ID。
        });
    },
    [versionId],
  );
  /** 蓝图已经在图上摆好过（重建时沿用锚点，不跳回视口中心）。 */
  const anchorValidRef = useRef(false);
  /** 旋转时要用的新锚点（保持中心不动）。 */
  const pendingAnchorRef = useRef<[number, number] | null>(null);
  /** 瓦片层：改完地形要整层重拉（region 变了，旧瓦片是旧的）。 */
  const tileLayerRef = useRef<L.TileLayer | null>(null);

  // 选蓝图文件 → 弹预览，确认后再落成 blueprint。
  const importBlueprint = useCallback(async () => {
    try {
      const bp = await invoke<Blueprint | null>("blueprint_pick");
      if (bp) setPreview(bp);
    } catch (err: unknown) {
      toast(toAppError(err, "导入蓝图失败").message, "error");
    }
  }, [toast]);

  // 「应用」把蓝图写回存档。高度：输入框空 = 自动贴地（传 null），填了数字 = 手动。
  const applyBlueprint = useCallback(async () => {
    if (!blueprint || pasting) return;
    const [anchorX, anchorZ] = blueprintAnchorRef.current;
    const manualY = customY.trim() === "" ? null : Number(customY);
    if (manualY !== null && !Number.isFinite(manualY)) {
      toast("高度只能填数字", "error");
      return;
    }
    setPasting(true);
    try {
      const stats = await invoke<PasteStats>("blueprint_paste", {
        versionId,
        folderName: item.folderName,
        dimension,
        anchorX: Math.round(anchorX),
        anchorY: manualY === null ? null : clampBlueprintY(manualY),
        anchorZ: Math.round(anchorZ),
        blocks: blueprint.blocks,
      });
      toast(
        stats.backupId
          ? `已写入 ${stats.blocksWritten} 个方块（${stats.chunksWritten} 个区块），已备份`
          : `已写入 ${stats.blocksWritten} 个方块（${stats.chunksWritten} 个区块），未备份`,
        stats.backupId ? "success" : "warning",
      );
      // 写完了：退出编辑态，回详情页。region 文件 mtime 已变，再进地图会拉到新瓦片。
      onExit?.();
    } catch (err: unknown) {
      toast(toAppError(err, "写回失败").message, "error");
    } finally {
      setPasting(false);
    }
  }, [blueprint, pasting, customY, versionId, item.folderName, dimension, toast, onExit]);

  // 高度变化 → 3D 里蓝图立刻上下移动（只改 group.position，不重建任何几何）。
  useEffect(() => {
    const manual = customY.trim() === "" ? null : Number(customY);
    const y =
      manual !== null && Number.isFinite(manual) ? clampBlueprintY(manual) : groundY;
    heightRef.current = y;
    const anchor = previewAnchor;
    if (!anchor) return;
    viewerApiRef.current?.setAnchor(anchor[0], y, anchor[2]);
  }, [customY, groundY, previewAnchor]);

  /** 高度 ±1（Shift = ±16）。没填手动值时从贴地高度起算。 */
  const nudgeHeight = useCallback(
    (delta: number) => {
      // 函数式更新：连发时每次都基于最新值累加，不受闭包里的旧 customY 影响。
      setCustomY((cur) => {
        const base = cur.trim() === "" ? groundY : Number(cur);
        const from = Number.isFinite(base) ? base : groundY;
        return String(clampBlueprintY(from + delta));
      });
    },
    [groundY],
  );

  /** 蓝图顺时针转 90°：坐标和 facing/axis/rotation 一起转，中心原地不动。 */
  const rotateByQuarter = useCallback(() => {
    if (!blueprint) return;
    const [ax, az] = blueprintAnchorRef.current;
    const [oldW, , oldD] = blueprint.size;
    const next = rotateBlueprint(blueprint, true);
    // 绕中心转：新最小角 = 旧中心 - 新尺寸/2，这样建筑不会甩到一边。
    pendingAnchorRef.current = [
      Math.round(ax + oldW / 2 - next.size[0] / 2),
      Math.round(az + oldD / 2 - next.size[2] / 2),
    ];
    anchorValidRef.current = true;
    setBlueprint(next);
  }, [blueprint]);

  // 拉地形：蓝图换了 / 拖到新位置 / 选区变了之后各拉一次。
  // 拖动过程中不拉（那会每帧一次请求），靠 3D 里平移蓝图层顶着。
  useEffect(() => {
    if (!terrainRange) return;
    let alive = true;

    const [rx0, rz0, rx1, rz1] = terrainRange;
    const cx0 = Math.floor((rx0 - TERRAIN_PAD) / 16);
    const cx1 = Math.floor((rx1 + TERRAIN_PAD) / 16);
    const cz0 = Math.floor((rz0 - TERRAIN_PAD) / 16);
    const cz1 = Math.floor((rz1 + TERRAIN_PAD) / 16);

    const chunks: [number, number][] = [];
    for (let cz = cz0; cz <= cz1 && chunks.length < MAX_TERRAIN_CHUNKS; cz += 1) {
      for (let cx = cx0; cx <= cx1 && chunks.length < MAX_TERRAIN_CHUNKS; cx += 1) {
        chunks.push([cx, cz]);
      }
    }

    invoke<TerrainChunk[]>("save_map_terrain", {
      versionId,
      folderName: item.folderName,
      dimension,
      chunks,
      depth: TERRAIN_DEPTH,
    })
      .then((list) => {
        if (!alive) return;
        let top = -Infinity;
        for (const chunk of list) {
          for (const b of chunk.blocks) {
            if (b.y > top) top = b.y;
          }
        }
        // 贴地 Y = 范围内最高地表 + 1（和 paste 的「宁悬勿埋」一致）。
        const ground = Number.isFinite(top) ? top + 1 : 64;
        groundYRef.current = ground;
        setGroundY(ground);
        setTerrain(list);
        // 顺手把这一片地形的方块贴图拉回来（只拉还没拉过的名字）。
        const states: string[] = [];
        for (const chunk of list) {
          for (const b of chunk.blocks) states.push(b.state);
        }
        ensureTextures(states);
        // 有蓝图时把它的锚点高度校正到新地面；纯地形编辑没有蓝图，3D 锚点由选区算。
        if (blueprint) {
          const [bx, bz] = blueprintAnchorRef.current;
          setPreviewAnchor([bx, ground, bz]);
        }
      })
      .catch(() => {
        if (!alive) return;
        groundYRef.current = 64;
        setGroundY(64);
        setTerrain([]);
        if (blueprint) {
          const [bx, bz] = blueprintAnchorRef.current;
          setPreviewAnchor([bx, 64, bz]);
        }
      });

    return () => {
      alive = false;
    };
  }, [terrainRange, blueprint, versionId, item.folderName, dimension, ensureTextures]);

  // 蓝图换了就把它的方块贴图也拉齐。
  useEffect(() => {
    if (!blueprint) return;
    ensureTextures(blueprint.blocks.map((b) => b.state));
  }, [blueprint, ensureTextures]);

  // 编辑地形时，地形范围跟着选区走（这样 3D 里看到的就是要改的那片地）。
  useEffect(() => {
    if (!editOpen || !selection) return;
    setTerrainRange([selection.x0, selection.z0, selection.x1, selection.z1]);
  }, [editOpen, selection]);

  // 进页面问一下可看的维度，拿不到也不影响主世界。
  useEffect(() => {
    let alive = true;
    invoke<MapDimension[]>("save_map_dimensions", {
      versionId,
      folderName: item.folderName,
    })
      .then((list) => {
        if (alive) setDimensions(list);
      })
      .catch(() => {
        if (alive) setDimensions([]);
      });
    return () => {
      alive = false;
    };
  }, [versionId, item.folderName]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    // 记住上次浏览位置：有就恢复，没有就回出生点（下界/末地归 0,0）。
    const viewKey = mapViewKey(versionId, item.folderName, dimension);
    const saved = readMapView(viewKey);
    const fallback: [number, number] =
      dimension === DIM_OVERWORLD
        ? [item.spawnZ ?? 0, item.spawnX ?? 0]
        : [0, 0];
    const center: [number, number] = saved ? [saved.z, saved.x] : fallback;
    const initialZoom = saved ? saved.zoom : DEFAULT_ZOOM;

    try {
      const map = L.map(container, {
        crs: XclCRS,
        center,
        zoom: initialZoom,
        minZoom: MIN_ZOOM,
        maxZoom: MAX_ZOOM,
        zoomControl: false,
        attributionControl: false,
        zoomSnap: 1,
        zoomDelta: 1,
        wheelPxPerZoomLevel: 90,
        inertia: true,
        // 瓦片淡入：新瓦片从透明渐变进来，不是啪一下贴上。
        // 这是 Map 层开关，TileLayer 继承它。
        fadeAnimation: true,
        zoomAnimation: true,
      });

      mapRef.current = map;
      tileLayerRef.current = createTileLayer(
        versionId,
        item.folderName,
        dimension,
        (error) => notifyTileError.current(error),
      ).addTo(map);
      map.on("zoomend", () => setZoom(map.getZoom()));

      // 记住浏览位置：拖动 / 缩放结束各存一次，下次进来原地恢复。
      const saveView = () => {
        const c = map.getCenter();
        writeMapView(viewKey, { x: c.lng, z: c.lat, zoom: map.getZoom() });
      };
      map.on("moveend", saveView);
      map.on("zoomend", saveView);

      // 悬停显示地表 Y：按 chunk 缓存 16×16 高度表，光标移动时查表（跨 chunk 才请求）。
      const heightCache = new Map<string, (number | null)[]>();
      const heightPending = new Set<string>();
      let hoverTimer: number | undefined;
      const onHoverMove = (e: L.LeafletMouseEvent) => {
        if (hoverTimer !== undefined) return; // 节流：60ms 一次
        hoverTimer = window.setTimeout(() => {
          hoverTimer = undefined;
        }, 60);
        const x = Math.floor(e.latlng.lng);
        const z = Math.floor(e.latlng.lat);
        const cx = Math.floor(x / 16);
        const cz = Math.floor(z / 16);
        const key = `${cx},${cz}`;
        const cached = heightCache.get(key);
        if (cached) {
          setHoverHeight(cached[(z - cz * 16) * 16 + (x - cx * 16)] ?? null);
          return;
        }
        if (heightPending.has(key)) return;
        heightPending.add(key);
        invoke<(number | null)[]>("save_map_heights", {
          versionId,
          folderName: item.folderName,
          dimension,
          chunkX: cx,
          chunkZ: cz,
        })
          .then((heights) => {
            heightCache.set(key, heights);
          })
          .catch(() => {
            heightCache.set(key, new Array(256).fill(null));
          })
          .finally(() => {
            heightPending.delete(key);
          });
      };
      map.on("mousemove", onHoverMove);
      map.on("mouseout", () => setHoverHeight(null));

      // 实体标记层：拖动/缩放结束后按视口刷新，缩放过程中节流跟上。
      const entityLayer = L.layerGroup().addTo(map);
      const refreshEntities = () =>
        loadEntities(map, entityLayer, versionId, item.folderName, dimension);
      refreshEntities();
      map.on("moveend", refreshEntities);

      // 缩放中：缩过阈值立即清空，否则节流刷新，让点跟着缩放走而不是等缩放结束。
      let zoomTimer: number | undefined;
      map.on("zoom", () => {
        if (map.getZoom() < ENTITY_MIN_ZOOM) {
          entityLayer.clearLayers();
          return;
        }
        if (zoomTimer === undefined) {
          zoomTimer = window.setTimeout(() => {
            zoomTimer = undefined;
            refreshEntities();
          }, 120);
        }
      });

      // 出生点 / 玩家位置（独立一层，不随实体刷新清掉）。
      const landmarkLayer = L.layerGroup().addTo(map);
      if (item.spawnX != null && item.spawnZ != null) {
        L.circleMarker([item.spawnZ, item.spawnX], {
          radius: 6,
          color: "#ffffff",
          weight: 2,
          fillColor: "#1a1a1a",
          fillOpacity: 0.4,
        })
          .bindTooltip("出生点", { direction: "top", offset: [0, -8] })
          .addTo(landmarkLayer);
      }
      invoke<[number, number] | null>("save_map_player_pos", {
        versionId,
        folderName: item.folderName,
      }).then((pos) => {
        if (pos) {
          // 后端给 [x, z]，Leaflet 坐标是 [z, x]。
          L.circleMarker([pos[1], pos[0]], {
            radius: 6,
            color: "#ffffff",
            weight: 2,
            fillColor: "#1e88e5",
            fillOpacity: 1,
          })
            .bindTooltip("你在这", { direction: "top", offset: [0, -8] })
            .addTo(landmarkLayer);
        }
      });

      // 页面切换 / 侧栏收起时容器尺寸会变，让 Leaflet 重算一次
      const observer = new ResizeObserver(() => map.invalidateSize());
      observer.observe(container);

      return () => {
        observer.disconnect();
        if (zoomTimer !== undefined) window.clearTimeout(zoomTimer);
        if (hoverTimer !== undefined) window.clearTimeout(hoverTimer);
        map.off("mousemove", onHoverMove);
        mapRef.current = null;
        map.remove();
      };
    } catch (err: unknown) {
      setError(toAppError(err, "打开地图失败"));
      return undefined;
    }
  }, [item.folderName, item.spawnX, item.spawnZ, versionId, dimension]);

  // 编辑态：蓝图投影到地图，可拖动定位。
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    // 换蓝图 / 换维度：3D 要等新地形拉回来再渲染，避免用旧锚点闪一下。
    setPreviewAnchor(null);
    if (blueprintLayerRef.current) {
      blueprintLayerRef.current.remove();
      blueprintLayerRef.current = null;
    }
    if (blueprintFrameRef.current) {
      blueprintFrameRef.current.remove();
      blueprintFrameRef.current = null;
    }
    if (!editable || !blueprint) {
      setBlueprintCenter(null);
      return;
    }
    const url = renderBlueprintTopView(blueprint);
    if (!url) {
      setBlueprintCenter(null);
      return;
    }

    // 蓝图包围盒（方块坐标）。
    let minX = Infinity;
    let minZ = Infinity;
    let maxX = -Infinity;
    let maxZ = -Infinity;
    for (const b of blueprint.blocks) {
      if (b.x < minX) minX = b.x;
      if (b.x > maxX) maxX = b.x;
      if (b.z < minZ) minZ = b.z;
      if (b.z > maxZ) maxZ = b.z;
    }
    const w = maxX - minX + 1;
    const d = maxZ - minZ + 1;

    // 锚点：换蓝图时对齐视口中心；旋转时保持中心不动（pendingAnchor）；
    // 其余情况沿用当前锚点，别每次重建都跳回视口中心。
    const cx = (minX + maxX) / 2;
    const cz = (minZ + maxZ) / 2;
    const size = map.getSize();
    const mc = size.x >= 2 && size.y >= 2 ? map.getCenter() : null;
    const validCenter = mc !== null && Number.isFinite(mc.lng) && Number.isFinite(mc.lat);
    const fallbackX = dimension === DIM_OVERWORLD ? (item.spawnX ?? 0) : 0;
    const fallbackZ = dimension === DIM_OVERWORLD ? (item.spawnZ ?? 0) : 0;

    const pending = pendingAnchorRef.current;
    pendingAnchorRef.current = null;
    let anchorX: number;
    let anchorZ: number;
    if (pending) {
      anchorX = pending[0];
      anchorZ = pending[1];
      anchorValidRef.current = true;
    } else if (anchorValidRef.current) {
      anchorX = blueprintAnchorRef.current[0];
      anchorZ = blueprintAnchorRef.current[1];
    } else {
      anchorX = Math.round((validCenter ? mc!.lng : fallbackX) - (cx - minX));
      anchorZ = Math.round((validCenter ? mc!.lat : fallbackZ) - (cz - minZ));
      anchorValidRef.current = true;
    }

    const bounds: L.LatLngBoundsExpression = [
      [anchorZ, anchorX],
      [anchorZ + d, anchorX + w],
    ];

    const overlay = L.imageOverlay(url, bounds, {
      opacity: 0.8,
      interactive: true,
    }).addTo(map);
    // 高亮边框：主题金色虚线，标出蓝图占的范围。不拦截鼠标，拖动交给投影。
    const frame = L.rectangle(bounds, {
      color: "#F6DE8D",
      weight: 2,
      fill: false,
      dashArray: "8 6",
      interactive: false,
    }).addTo(map);
    blueprintLayerRef.current = overlay;
    blueprintFrameRef.current = frame;
    blueprintAnchorRef.current = [anchorX, anchorZ];
    setBlueprintCenter([anchorX + w / 2, anchorZ + d / 2]);
    // 蓝图一落到地图上就把右侧 3D 打开：不然根本不知道有这个预览。
    setPreviewOpen(true);
    setTerrainRange([anchorX, anchorZ, anchorX + w - 1, anchorZ + d - 1]);

    // 防止浏览器把投影图当普通图片拖走。
    const img = overlay.getElement();
    const preventDrag = (e: Event) => e.preventDefault();
    if (img) img.addEventListener("dragstart", preventDrag);

    // 拖动：按下投影 → 平移 bounds → 抬起。用 window 级监听，拖出容器也能正常结束。
    let dragging = false;
    let lastPoint: L.Point | null = null;

    const setBothBounds = (b: L.LatLngBounds) => {
      overlay.setBounds(b);
      frame.setBounds(b);
    };

    const onDocMove = (ev: MouseEvent) => {
      if (!dragging) return;
      const pt = map.mouseEventToContainerPoint(ev);
      if (lastPoint) {
        const delta = pt.subtract(lastPoint);
        lastPoint = pt;
        const sw = map
          .latLngToContainerPoint(overlay.getBounds().getSouthWest())
          .add(delta);
        const ne = map
          .latLngToContainerPoint(overlay.getBounds().getNorthEast())
          .add(delta);
        const swLatLng = map.containerPointToLatLng(sw);
        setBothBounds(L.latLngBounds(swLatLng, map.containerPointToLatLng(ne)));
        // 3D 跟着走：只改蓝图 group 的 position，不重建矩阵、不触发 React 渲染。
        viewerApiRef.current?.setAnchor(swLatLng.lng, heightRef.current, swLatLng.lat);
      } else {
        lastPoint = pt;
      }
    };

    const onDocUp = () => {
      if (!dragging) return;
      dragging = false;
      lastPoint = null;
      map.dragging.enable();
      overlay.getElement()?.classList.remove("blueprint-dragging");
      window.removeEventListener("mousemove", onDocMove);
      window.removeEventListener("mouseup", onDocUp);
      // 松手吸附到整数方块网格：蓝图尺寸是整数，锚点圆整即可让方块对齐。
      const sw = overlay.getBounds().getSouthWest();
      const snapX = Math.round(sw.lng);
      const snapZ = Math.round(sw.lat);
      setBothBounds(L.latLngBounds([snapZ, snapX], [snapZ + d, snapX + w]));
      blueprintAnchorRef.current = [snapX, snapZ];
      setBlueprintCenter([snapX + w / 2, snapZ + d / 2]);
      // 挪到新地方才补拉地形；同一个锚点重复 set 会被引用相等挡掉。
      setTerrainRange((cur) =>
        cur && cur[0] === snapX && cur[1] === snapZ
          ? cur
          : [snapX, snapZ, snapX + w - 1, snapZ + d - 1],
      );
    };

    const onDown = (e: L.LeafletMouseEvent) => {
      L.DomEvent.stop(e.originalEvent);
      dragging = true;
      lastPoint = e.containerPoint;
      map.dragging.disable();
      overlay.getElement()?.classList.add("blueprint-dragging");
      window.addEventListener("mousemove", onDocMove);
      window.addEventListener("mouseup", onDocUp);
    };

    overlay.on("mousedown", onDown);

    return () => {
      overlay.off("mousedown", onDown);
      if (img) img.removeEventListener("dragstart", preventDrag);
      if (dragging) {
        map.dragging.enable();
        window.removeEventListener("mousemove", onDocMove);
        window.removeEventListener("mouseup", onDocUp);
      }
    };
  }, [blueprint, editable, dimension, item.spawnX, item.spawnZ]);

  // 选区模式：拖矩形 + 整体拖动 + 四角调整大小，全部吸附到方块网格
  // （按住 Shift 吸附到 16 的倍数，也就是 chunk 边界）。
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !editable || !selectMode) return;

    const ACCENT = "#C9A227";
    const rect = L.rectangle(
      [
        [0, 0],
        [0, 0],
      ],
      {
        color: ACCENT,
        weight: 1.5,
        dashArray: "6 4",
        fillColor: "#F6DE8D",
        fillOpacity: 0.16,
        interactive: true,
      },
    ).addTo(map);
    rect.setStyle({ opacity: 0, fillOpacity: 0 });

    // 四角手柄：0=(x0,z0) 1=(x1,z0) 2=(x0,z1) 3=(x1,z1)
    const handles = [0, 1, 2, 3].map(() =>
      L.circleMarker([0, 0], {
        radius: 5,
        color: ACCENT,
        weight: 1.5,
        fillColor: "#ffffff",
        fillOpacity: 1,
        interactive: true,
      })
        .addTo(map)
        .setStyle({ opacity: 0, fillOpacity: 0 }),
    );
    selectionRectRef.current = rect;
    selectionHandlesRef.current = handles;

    type Sel = { x0: number; z0: number; x1: number; z1: number };
    type Drag =
      | { kind: "draw"; start: [number, number] }
      | { kind: "move"; start: [number, number]; base: Sel }
      | { kind: "resize"; corner: number; base: Sel };

    let active: Drag | null = null;
    let preview: Sel | null = null;

    /** Shift 吸附到 16 的倍数（chunk 边界），否则吸附到整数方块。 */
    const snap = (value: number, shift: boolean) =>
      shift ? Math.round(value / 16) * 16 : Math.round(value);

    const worldOf = (event: L.LeafletMouseEvent | MouseEvent): [number, number] => {
      const latlng =
        "latlng" in event ? event.latlng : map.mouseEventToLatLng(event as MouseEvent);
      const shift = (event as MouseEvent).shiftKey === true;
      return [snap(latlng.lng, shift), snap(latlng.lat, shift)];
    };

    const ordered = (a: [number, number], b: [number, number]): Sel => ({
      x0: Math.min(a[0], b[0]),
      x1: Math.max(a[0], b[0]),
      z0: Math.min(a[1], b[1]),
      z1: Math.max(a[1], b[1]),
    });

    /** 把矩形和四个手柄摆到选区位置（纯 Leaflet 操作，不碰 React）。 */
    const paint = (s: Sel) => {
      rect.setBounds(L.latLngBounds([s.z0, s.x0], [s.z1, s.x1]));
      rect.setStyle({ opacity: 1, fillOpacity: 0.16 });
      const corners: Array<[number, number]> = [
        [s.x0, s.z0],
        [s.x1, s.z0],
        [s.x0, s.z1],
        [s.x1, s.z1],
      ];
      corners.forEach(([x, z], i) => {
        handles[i].setLatLng([z, x]);
        handles[i].setStyle({ opacity: 1, fillOpacity: 1 });
      });
    };

    const onWindowMove = (event: MouseEvent) => {
      if (!active) return;
      const cur = worldOf(event);
      if (active.kind === "draw") {
        preview = ordered(active.start, cur);
      } else if (active.kind === "move") {
        const dx = cur[0] - active.start[0];
        const dz = cur[1] - active.start[1];
        const b = active.base;
        preview = { x0: b.x0 + dx, x1: b.x1 + dx, z0: b.z0 + dz, z1: b.z1 + dz };
      } else {
        const b = { ...active.base };
        if (active.corner === 0) {
          b.x0 = cur[0];
          b.z0 = cur[1];
        } else if (active.corner === 1) {
          b.x1 = cur[0];
          b.z0 = cur[1];
        } else if (active.corner === 2) {
          b.x0 = cur[0];
          b.z1 = cur[1];
        } else {
          b.x1 = cur[0];
          b.z1 = cur[1];
        }
        preview = ordered([b.x0, b.z0], [b.x1, b.z1]);
      }
      if (preview) paint(preview);
    };

    const stopDragging = () => {
      active = null;
      preview = null;
      map.dragging.enable();
      window.removeEventListener("mousemove", onWindowMove);
      window.removeEventListener("mouseup", onWindowUp);
    };

    const onWindowUp = () => {
      if (!active) return;
      const finished = preview;
      stopDragging();
      if (!finished) return;
      // 只点了一下没拖开：给个 1×1，不然看起来什么都没发生。
      const s: Sel = {
        x0: finished.x0,
        x1: Math.max(finished.x1, finished.x0),
        z0: finished.z0,
        z1: Math.max(finished.z1, finished.z0),
      };
      paint(s);
      selectionRef.current = s;
      setSelection(s);
    };

    const begin = (drag: Drag) => {
      active = drag;
      map.dragging.disable();
      window.addEventListener("mousemove", onWindowMove);
      window.addEventListener("mouseup", onWindowUp);
    };

    const onMapDown = (event: L.LeafletMouseEvent) => {
      begin({ kind: "draw", start: worldOf(event) });
    };

    const onRectDown = (event: L.LeafletMouseEvent) => {
      const base = selectionRef.current;
      if (!base) return;
      // 必须给 Leaflet 事件（不是 originalEvent）才能设置 `_stopped`，
      // 否则 map 的 mousedown 照样触发，一按就开始重新画框。
      L.DomEvent.stopPropagation(event);
      L.DomEvent.preventDefault(event.originalEvent);
      begin({ kind: "move", start: worldOf(event), base });
    };

    const onHandleDown = (index: number, event: L.LeafletMouseEvent) => {
      const base = selectionRef.current;
      if (!base) return;
      L.DomEvent.stopPropagation(event);
      L.DomEvent.preventDefault(event.originalEvent);
      begin({ kind: "resize", corner: index, base });
    };

    map.on("mousedown", onMapDown);
    rect.on("mousedown", onRectDown);
    const handleListeners = handles.map((handle, index) => {
      const listener = (event: L.LeafletMouseEvent) => onHandleDown(index, event);
      handle.on("mousedown", listener);
      return listener;
    });

    return () => {
      map.off("mousedown", onMapDown);
      rect.off("mousedown");
      handles.forEach((handle, index) => {
        handle.off("mousedown", handleListeners[index]);
        handle.remove();
      });
      window.removeEventListener("mousemove", onWindowMove);
      window.removeEventListener("mouseup", onWindowUp);
      map.dragging.enable();
      rect.remove();
      selectionRectRef.current = null;
      selectionHandlesRef.current = [];
    };
  }, [selectMode, editable, dimension]);

  // 退出选区模式时把选区清掉（留着会让人以为还在生效）。
  useEffect(() => {
    if (selectMode) return;
    selectionRef.current = null;
    setSelection(null);
    setEditOpen(false);
  }, [selectMode]);

  if (error) {
    return (
      <Box sx={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", p: 2 }}>
        <ErrorState variant="page" error={error} />
      </Box>
    );
  }

  /** 右栏是否展开：蓝图预览或地形编辑，任一都需要它。 */
  const showPreview = editable && (previewOpen || editOpen);
  /** 3D 的场景锚点：有蓝图用蓝图锚点，纯地形编辑时用选区最小角。 */
  const viewerAnchor: [number, number, number] | null =
    previewAnchor ?? (selection ? [selection.x0, groundY, selection.z0] : null);

  return (
    <Box sx={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", p: 2 }}>
      {/* 两块独立容器：左地图卡片、右 3D 卡片。右侧从 0 列推开（grid 列宽过渡），
          地图被挤窄而不是被盖住；Leaflet 靠 ResizeObserver 自己 invalidateSize。 */}
      <Box
        data-page-block
        sx={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateColumns: showPreview ? "1fr 1fr" : "1fr 0fr",
          gap: showPreview ? 1.5 : 0,
          transition: `grid-template-columns ${DURATION.enterMoveLeft}ms ${EASE.outFluent}, gap ${DURATION.enterMoveLeft}ms ${EASE.outFluent}`,
        }}
      >
        {/* 左：地图卡片 */}
        <Box
          sx={{
            position: "relative",
            minWidth: 0,
            overflow: "hidden",
            borderRadius: 1,
            border: "1px solid",
            borderColor: "divider",
            bgcolor: "surface.paper",
            // Leaflet 自带的白底和默认字体在这里统一压掉
            "& .leaflet-container": {
              bgcolor: "surface.paper",
              fontFamily: "inherit",
              outline: "none",
              cursor: "grab",
            },
            "& .leaflet-dragging .leaflet-container": { cursor: "grabbing" },
            "& .leaflet-tile": {
              // 放大超过原生层级时是像素块，别让浏览器抹平
              imageRendering: "pixelated",
            },
            // 蓝图投影：默认「可移动」指针，按下拖动时变抓取。
            "& .leaflet-image-layer": { cursor: "move" },
            "& .leaflet-image-layer.blueprint-dragging": { cursor: "grabbing" },
            "& .leaflet-control-attribution": { display: "none" },
          }}
        >
          <Box ref={containerRef} sx={{ position: "absolute", inset: 0 }} />

        {editable && (selectMode ? (
          // 选区模式：工具条整条换掉，只留选区相关操作，避免和蓝图那堆按钮挤在一起。
          <Box
            sx={{
              position: "absolute",
              top: 8,
              left: "50%",
              transform: "translateX(-50%)",
              zIndex: 600,
              display: "flex",
              alignItems: "center",
              gap: 1,
              px: 1,
              py: 0.5,
              borderRadius: 999,
              bgcolor: (t) => t.palette.surface.paper,
              backdropFilter: (t) => t.palette.surface.filter,
              whiteSpace: "nowrap",
              maxWidth: "calc(100% - 16px)",
            }}
          >
            <Typography sx={{ fontSize: 12, color: "text.secondary" }}>
              {selection
                ? `选区 ${selection.x1 - selection.x0 + 1} × ${selection.z1 - selection.z0 + 1} 格`
                : "在地图上拖出矩形"}
            </Typography>
            <Button
              size="small"
              variant="contained"
              disabled={!selection}
              onClick={() => {
                setEditOpen(true);
                // 点「编辑地形」就把右栏推出来，设置全在右栏里，不弹窗。
                setPreviewOpen(true);
              }}
              sx={{ flexShrink: 0 }}
            >
              编辑地形
            </Button>
            <Button
              size="small"
              disabled={!selection}
              onClick={() => {
                selectionRef.current = null;
                setSelection(null);
                selectionRectRef.current?.setStyle({ opacity: 0, fillOpacity: 0 });
                selectionHandlesRef.current.forEach((handle) =>
                  handle.setStyle({ opacity: 0, fillOpacity: 0 }),
                );
              }}
              sx={{ flexShrink: 0 }}
            >
              重画
            </Button>
            <Button size="small" onClick={() => setSelectMode(false)} sx={{ flexShrink: 0 }}>
              退出
            </Button>
          </Box>
        ) : (
          <Box
            sx={{
              position: "absolute",
              top: 8,
              left: "50%",
              transform: "translateX(-50%)",
              zIndex: 600,
              display: "flex",
              alignItems: "center",
              gap: 1,
              px: 1,
              py: 0.5,
              borderRadius: 999,
              bgcolor: (t) => t.palette.surface.paper,
              backdropFilter: (t) => t.palette.surface.filter,
              // 按钮文字不许换行，窄屏时只压缩蓝图名，不挤按钮
              whiteSpace: "nowrap",
              // 右侧预览展开后这一列只有半宽，工具条不许溢出盖到 3D 上
              maxWidth: "calc(100% - 16px)",
              overflow: "hidden",
            }}
          >
            <Button
              size="small"
              variant="outlined"
              onClick={importBlueprint}
              sx={{ flexShrink: 0 }}
            >
              {blueprint ? "替换蓝图" : "导入蓝图"}
            </Button>
            {blueprint && (
              <>
                <Typography
                  sx={{
                    fontSize: 12,
                    color: "text.secondary",
                    maxWidth: 140,
                    minWidth: 0,
                    flexShrink: 1,
                  }}
                  noWrap
                >
                  {blueprint.name}
                </Typography>
                {/* 预览展开后左列只剩半宽，中心坐标在地图上一眼能看出来，先让位 */}
                {blueprintCenter && !previewOpen && (
                  <Typography
                    sx={{
                      fontSize: 12,
                      color: "text.secondary",
                      whiteSpace: "nowrap",
                      fontVariantNumeric: "tabular-nums",
                      flexShrink: 0,
                    }}
                  >
                    中心 {Math.round(blueprintCenter[0])}, {Math.round(blueprintCenter[1])}
                  </Typography>
                )}
                <Button
                  size="small"
                  variant="outlined"
                  onClick={() => setPreviewOpen((open) => !open)}
                  sx={{ flexShrink: 0 }}
                >
                  {previewOpen ? "收起预览" : "预览"}
                </Button>
                <Button
                  size="small"
                  variant="contained"
                  onClick={applyBlueprint}
                  loading={pasting}
                  loadingPosition="start"
                  sx={{ flexShrink: 0 }}
                >
                  应用
                </Button>
                <Button
                  size="small"
                  onClick={() => {
                    setBlueprint(null);
                    setPreviewOpen(false);
                    setTerrain([]);
                    setTerrainRange(null);
                    setPreviewAnchor(null);
                  }}
                  sx={{ flexShrink: 0 }}
                >
                  清除
                </Button>
              </>
            )}
            <Button
              size="small"
              variant="outlined"
              onClick={() => setSelectMode(true)}
              sx={{ flexShrink: 0 }}
            >
              选区
            </Button>
          </Box>
        ))}

        {running && (
          <Box
            sx={{
              position: "absolute",
              top: editable ? 46 : 8,
              left: "50%",
              transform: "translateX(-50%)",
              zIndex: 550,
              px: 1.25,
              py: 0.4,
              borderRadius: 999,
              bgcolor: (t) => alpha(t.palette.warning.main, 0.12),
              backdropFilter: (t) => t.palette.surface.filter,
              maxWidth: "calc(100% - 32px)",
            }}
          >
            <Typography sx={{ fontSize: 11, color: "text.secondary" }} noWrap>
              游戏正在运行 · 存档正被写入，地图可能读不出来，关掉游戏再看
            </Typography>
          </Box>
        )}

        {dimensions.length > 1 && (
          <Box sx={{ position: "absolute", left: 8, top: 8, width: 224, zIndex: 500 }}>
            <PillTabs
              items={dimensions.map((d) => ({ value: d.id, label: d.label }))}
              value={dimension}
              onChange={setDimension}
            />
          </Box>
        )}

        {/* 实体图例：默认折叠，点开才展开，别满屏都是 */}
        <Box
          sx={{
            position: "absolute",
            top: 8,
            right: 8,
            zIndex: 500,
            display: "flex",
            flexDirection: "column",
            alignItems: "flex-end",
            gap: 0.5,
          }}
        >
          <Box
            onClick={() => setLegendOpen((open) => !open)}
            sx={{
              display: "flex",
              alignItems: "center",
              gap: 0.6,
              px: 1,
              py: 0.3,
              borderRadius: 999,
              bgcolor: (t) => t.palette.surface.paper,
              backdropFilter: (t) => t.palette.surface.filter,
              cursor: "pointer",
              userSelect: "none",
            }}
          >
            <Typography sx={{ fontSize: 10.5, color: "text.secondary" }}>
              图例 {legendOpen ? "▾" : "▸"}
            </Typography>
          </Box>
          {legendOpen && (
            <Box
              sx={{
                display: "flex",
                flexDirection: "column",
                gap: 0.6,
                px: 1.4,
                py: 1,
                borderRadius: 1,
                bgcolor: (t) => t.palette.surface.paper,
                backdropFilter: (t) => t.palette.surface.filter,
                boxShadow: 2,
              }}
            >
              {ENTITY_ORDER.map((kind) => (
                <Box key={kind} sx={{ display: "flex", alignItems: "center", gap: 1 }}>
                  <Box
                    sx={{
                      width: 8,
                      height: 8,
                      borderRadius: 999,
                      bgcolor: ENTITY_COLORS[kind],
                      flexShrink: 0,
                    }}
                  />
                  <Typography sx={{ fontSize: 11, color: "text.secondary", lineHeight: 1 }}>
                    {ENTITY_LABELS[kind]}
                  </Typography>
                </Box>
              ))}
            </Box>
          )}
        </Box>

        <Box
          sx={{
            position: "absolute",
            left: 8,
            bottom: 8,
            px: 0.9,
            py: 0.2,
            borderRadius: 999,
            bgcolor: (t) => t.palette.surface.paper,
            backdropFilter: (t) => t.palette.surface.filter,
            pointerEvents: "none",
            zIndex: 500,
            display: "flex",
            alignItems: "center",
            gap: 1,
          }}
        >
          <Typography sx={{ fontSize: 10.5, color: "text.secondary" }}>
            {scaleLabel(zoom)}
          </Typography>
          {hoverHeight !== null && (
            <Typography
              sx={{
                fontSize: 10.5,
                color: "text.secondary",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              Y: {hoverHeight}
            </Typography>
          )}
        </Box>

        <Box
          sx={{
            position: "absolute",
            right: 8,
            bottom: 8,
            px: 0.9,
            py: 0.2,
            borderRadius: 999,
            bgcolor: (t) => t.palette.surface.paper,
            backdropFilter: (t) => t.palette.surface.filter,
            pointerEvents: "none",
            zIndex: 500,
          }}
        >
          <Typography sx={{ fontSize: 10.5, color: "text.secondary" }}>
            拖动平移 · 滚轮缩放
          </Typography>
        </Box>
        </Box>

        {/* 右：3D 卡片。独立容器，宽度由 grid 列宽推进来（0fr → 1fr）。
            3D 铺满整个卡片，标题和编辑设置都是浮在上面的层。 */}
        <Box
          sx={{
            position: "relative",
            minWidth: 0,
            overflow: "hidden",
            borderRadius: 1,
            border: "1px solid",
            borderColor: "divider",
            bgcolor: "surface.paper",
            opacity: showPreview ? 1 : 0,
            pointerEvents: showPreview ? "auto" : "none",
            transition: `opacity ${DURATION.enterMoveLeft}ms ${EASE.outFluent}`,
          }}
        >
          {/* 顶部浮层：标题 + 高度调节 + 收起，压在 3D 上面 */}
          <Box
            sx={{
              position: "absolute",
              top: 8,
              left: 8,
              right: 8,
              zIndex: 2,
              display: "flex",
              alignItems: "center",
              gap: 1,
              px: 1,
              py: 0.4,
              minWidth: 0,
              borderRadius: 999,
              bgcolor: (t) => t.palette.surface.paper,
              backdropFilter: (t) => t.palette.surface.filter,
            }}
          >
            <Typography sx={{ fontSize: 12.5, fontWeight: 600, flexShrink: 0 }}>
              {editOpen ? "编辑地形" : "预览"}
            </Typography>
            {blueprint && (
              <Typography
                sx={{ fontSize: 11.5, color: "text.secondary", minWidth: 0, flexShrink: 1 }}
                noWrap
              >
                {blueprint.name}
              </Typography>
            )}
            <Box sx={{ flex: 1 }} />
            {/* 高度调节：−/+ 每次 1 格（Shift 16 格），输入框可直接填，留空 = 贴地。
                改数字只动 3D 里蓝图的 position，地形不重拉。 */}
            {blueprint && (
              <>
            <HoldButton
              step={-1}
              onStep={nudgeHeight}
              label="降低高度（按住连续下降，Shift 每步 16 格）"
              sx={{ p: 0.25, flexShrink: 0 }}
            >
              <RemoveIcon sx={{ fontSize: 16 }} />
            </HoldButton>
            <TextField
              size="small"
              value={customY}
              onChange={(event) => setCustomY(event.target.value)}
              placeholder={String(groundY)}
              sx={{
                width: 68,
                flexShrink: 0,
                "& .MuiInputBase-root": { height: 26 },
                "& .MuiInputBase-input": {
                  fontSize: 12,
                  py: 0,
                  px: 0.75,
                  textAlign: "center",
                  fontVariantNumeric: "tabular-nums",
                },
              }}
              slotProps={{
                htmlInput: {
                  inputMode: "numeric",
                  "aria-label": `蓝图高度 Y，留空自动贴地（${groundY}）`,
                },
              }}
            />
            <HoldButton
              step={1}
              onStep={nudgeHeight}
              label="升高高度（按住连续上升，Shift 每步 16 格）"
              sx={{ p: 0.25, flexShrink: 0 }}
            >
              <AddIcon sx={{ fontSize: 16 }} />
            </HoldButton>
            <Button
              size="small"
              onClick={() => setCustomY("")}
              disabled={customY.trim() === ""}
              sx={{ minWidth: 0, px: 0.75, flexShrink: 0 }}
            >
              贴地
            </Button>
            <IconButton
              size="small"
              aria-label="蓝图顺时针旋转 90 度"
              onClick={rotateByQuarter}
              sx={{ p: 0.25, flexShrink: 0 }}
            >
              <Rotate90DegreesCwIcon sx={{ fontSize: 17 }} />
            </IconButton>
              </>
            )}
            <Button
              size="small"
              onClick={() => {
                setPreviewOpen(false);
                setEditOpen(false);
              }}
              sx={{ flexShrink: 0 }}
            >
              收起
            </Button>
          </Box>
          {/* 3D 铺满整张卡片，所有控件都浮在它上面 */}
          <Box sx={{ position: "absolute", inset: 0, zIndex: 0 }}>
            {viewerAnchor && (blueprint || terrain.length > 0) ? (
              <VoxelViewer3D
                blueprint={blueprint}
                terrain={terrain}
                anchor={viewerAnchor}
                apiRef={viewerApiRef}
                textures={blockTextures}
                editPreview={editOpen ? editPreview : null}
              />
            ) : (
              <Box
                sx={{
                  position: "absolute",
                  inset: 0,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Loading />
              </Box>
            )}
          </Box>
          {editOpen && selection && (
            <TerrainEditPanel
              versionId={versionId}
              folderName={item.folderName}
              dimension={dimension}
              selection={selection}
              defaultY={groundY}
              textures={blockTextures}
              onNeedTextures={ensureTextures}
              onPreviewChange={(next) =>
                setEditPreview(
                  next
                    ? {
                        min: next.min,
                        max: next.max,
                        color:
                          next.block === "minecraft:air" ? null : blueprintColor(next.block),
                      }
                    : null,
                )
              }
              onApplied={(stats) => {
                const skipped =
                  stats.chunksSkipped > 0 ? `，跳过 ${stats.chunksSkipped} 个未生成区块` : "";
                toast(
                  stats.backupId
                    ? `已写入 ${stats.blocksWritten} 个方块（${stats.chunksWritten} 个区块）${skipped}，已备份`
                    : `已写入 ${stats.blocksWritten} 个方块（${stats.chunksWritten} 个区块）${skipped}，未备份`,
                  stats.backupId ? "success" : "warning",
                );
                // region 变了：瓦片整层重拉，别让浏览器/后端把旧图缓存住。
                const map = mapRef.current;
                if (map && tileLayerRef.current) {
                  tileLayerRef.current.remove();
                  tileErrorShownRef.current = false;
                  tileLayerRef.current = createTileLayer(
                    versionId,
                    item.folderName,
                    dimension,
                    (error) => notifyTileError.current(error),
                  ).addTo(map);
                }
                // 和贴蓝图一样：改完直接退出编辑态，回详情页。
                onExit?.();
              }}
            />
          )}
          {!editOpen && (
            <Box
              sx={{
                position: "absolute",
                left: 8,
                bottom: 8,
                zIndex: 2,
                px: 1,
                py: 0.3,
                borderRadius: 999,
                bgcolor: (t) => t.palette.surface.paper,
                backdropFilter: (t) => t.palette.surface.filter,
                pointerEvents: "none",
              }}
            >
              <Typography sx={{ fontSize: 10.5, color: "text.secondary" }} noWrap>
                左键拖动旋转 · 右键平移 · 滚轮缩放
              </Typography>
            </Box>
          )}
        </Box>
      </Box>

      <BlueprintPreviewDialog
        blueprint={preview}
        onCancel={() => setPreview(null)}
        onConfirm={() => {
          if (preview) {
            // 新蓝图从视口中心开始摆，不要沿用上一份的锚点。
            anchorValidRef.current = false;
            setBlueprint(preview);
          }
          setPreview(null);
        }}
      />
    </Box>
  );
}

/** zoom 0 = 1 像素 1 方块；正数表示一个方块占几个像素，负数表示一个像素几个方块。 */
function scaleLabel(zoom: number): string {
  if (zoom === 0) return "1 像素 = 1 方块";
  if (zoom > 0) return `1 方块 = ${1 << zoom} 像素`;
  return `1 像素 = ${1 << -zoom} 方块`;
}
