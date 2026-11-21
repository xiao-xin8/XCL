import type { Blueprint } from "./types";

/**
 * 蓝图俯视图的方块颜色。粗略分类，够看出建筑结构就行 ——
 * 预览不是正式渲染，正式的颜色等写回存档时再走方块颜色表。
 */
export function blueprintColor(state: string): string {
  const key = state.replace(/^minecraft:/, "").split("[")[0];
  if (key.includes("log") || key.includes("planks") || key.includes("wood") || key.includes("door")) {
    return "#8d6e63";
  }
  if (key.includes("leaves")) return "#2e7d32";
  if (key.includes("grass") || key.includes("dirt") || key.includes("farmland")) return "#6d4c41";
  if (
    key.includes("stone") ||
    key.includes("cobble") ||
    key.includes("deepslate") ||
    key.includes("andesite") ||
    key.includes("diorite") ||
    key.includes("granite")
  ) {
    return "#78909c";
  }
  if (key.includes("water")) return "#1e88e5";
  if (key.includes("glass")) return "#b3e5fc";
  if (key.includes("sand")) return "#fdd835";
  if (key.includes("wool") || key.includes("concrete") || key.includes("quartz")) return "#eceff1";
  if (
    key.includes("ore") ||
    key.includes("gold") ||
    key.includes("iron") ||
    key.includes("diamond") ||
    key.includes("coal") ||
    key.includes("emerald") ||
    key.includes("redstone")
  ) {
    return "#616161";
  }
  if (key.includes("brick") || key.includes("terracotta")) return "#d84315";
  if (key.includes("snow") || key.includes("ice")) return "#ffffff";
  if (key.includes("lava") || key.includes("torch") || key.includes("lantern") || key.includes("glowstone")) {
    return "#ff9800";
  }
  return "#b0bec5";
}

/**
 * 把蓝图绕 Y 轴转 90°。坐标和方块朝向一起转，否则楼梯、原木、告示牌会歪。
 *
 * 只处理最常见的几种朝向属性：`facing`（楼梯/门/箱子）、`axis`（原木/柱）、
 * `rotation`（告示牌/旗帜，0..15）。其余属性原样保留 —— 这个库不可能穷举
 * 全部方块的全部属性，能转对主流建筑件就够了。
 */
export function rotateBlueprint(blueprint: Blueprint, clockwise = true): Blueprint {
  const blocks = blueprint.blocks;
  if (blocks.length === 0) return blueprint;

  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const b of blocks) {
    if (b.x < minX) minX = b.x;
    if (b.x > maxX) maxX = b.x;
    if (b.z < minZ) minZ = b.z;
    if (b.z > maxZ) maxZ = b.z;
  }
  const width = maxX - minX + 1;
  const depth = maxZ - minZ + 1;

  const rotated = blocks.map((b) => {
    const lx = b.x - minX;
    const lz = b.z - minZ;
    // 从上往下看，顺时针 90°：(x, z) → (depth-1 - z, x)
    const nx = clockwise ? depth - 1 - lz : lz;
    const nz = clockwise ? lx : width - 1 - lx;
    return { ...b, x: nx, y: b.y, z: nz, state: rotateState(b.state, clockwise) };
  });

  return {
    ...blueprint,
    blocks: rotated,
    // 转 90° 后宽和长互换。
    size: [depth, blueprint.size[1], width],
  };
}

const FACING_CW: Record<string, string> = {
  north: "east",
  east: "south",
  south: "west",
  west: "north",
};
const FACING_CCW: Record<string, string> = {
  north: "west",
  west: "south",
  south: "east",
  east: "north",
};

/** 旋转一个 block state 字符串里的朝向属性。 */
function rotateState(state: string, clockwise: boolean): string {
  const open = state.indexOf("[");
  if (open < 0 || !state.endsWith("]")) return state;
  const name = state.slice(0, open);
  const inner = state.slice(open + 1, -1);
  if (!inner) return state;

  const parts = inner.split(",").map((pair) => {
    const eq = pair.indexOf("=");
    if (eq < 0) return pair;
    const key = pair.slice(0, eq);
    const value = pair.slice(eq + 1);
    if (key === "facing") {
      return `${key}=${(clockwise ? FACING_CW : FACING_CCW)[value] ?? value}`;
    }
    if (key === "axis") {
      const flipped = value === "x" ? "z" : value === "z" ? "x" : value;
      return `${key}=${flipped}`;
    }
    if (key === "rotation") {
      const n = Number(value);
      if (Number.isFinite(n)) {
        const next = ((n + (clockwise ? 4 : 12)) % 16 + 16) % 16;
        return `${key}=${next}`;
      }
    }
    return pair;
  });
  return `${name}[${parts.join(",")}]`;
}

/**
 * 把蓝图渲染成俯视 PNG（data URL）。每个 (x, z) 取最高的方块，一格一像素。
 * 超出 `maxSize` 时整体降采样，避免超大蓝图把 canvas 撑爆。
 */
export function renderBlueprintTopView(blueprint: Blueprint, maxSize = 512): string {
  const top = new Map<string, { y: number; state: string }>();
  for (const b of blueprint.blocks) {
    const key = `${b.x},${b.z}`;
    const cur = top.get(key);
    if (!cur || b.y > cur.y) {
      top.set(key, { y: b.y, state: b.state });
    }
  }
  if (top.size === 0) return "";

  let minX = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxZ = -Infinity;
  for (const key of top.keys()) {
    const [x, z] = key.split(",").map(Number);
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  const width = maxX - minX + 1;
  const depth = maxZ - minZ + 1;
  const scale = Math.max(1, Math.ceil(Math.max(width, depth) / maxSize));
  const canvasW = Math.ceil(width / scale);
  const canvasH = Math.ceil(depth / scale);

  const canvas = document.createElement("canvas");
  canvas.width = canvasW;
  canvas.height = canvasH;
  const ctx = canvas.getContext("2d");
  if (!ctx) return "";

  for (const [key, v] of top) {
    const [x, z] = key.split(",").map(Number);
    const px = Math.floor((x - minX) / scale);
    const pz = Math.floor((z - minZ) / scale);
    ctx.fillStyle = blueprintColor(v.state);
    ctx.fillRect(px, pz, 1, 1);
  }
  return canvas.toDataURL("image/png");
}
