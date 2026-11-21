import { invoke } from "@tauri-apps/api/core";
import type { BlockEntry } from "./types";

/**
 * 编辑面板默认展示的常用方块。
 *
 * 为什么要内置一份：存档里出现过什么方块得扫 region 才知道，那一步会把 UI 卡死。
 * 所以默认给一份「建筑/地形编辑常用」的固定清单，剩下靠
 * 「添加方块」自己加，加过的会存下来。
 */
export const COMMON_BLOCKS: string[] = [
  "stone",
  "cobblestone",
  "stone_bricks",
  "mossy_stone_bricks",
  "cracked_stone_bricks",
  "chiseled_stone_bricks",
  "smooth_stone",
  "bricks",
  "deepslate",
  "cobbled_deepslate",
  "deepslate_bricks",
  "deepslate_tiles",
  "polished_deepslate",
  "granite",
  "polished_granite",
  "diorite",
  "polished_diorite",
  "andesite",
  "polished_andesite",
  "tuff",
  "calcite",
  "dirt",
  "coarse_dirt",
  "grass_block",
  "podzol",
  "sand",
  "red_sand",
  "sandstone",
  "smooth_sandstone",
  "gravel",
  "clay",
  "terracotta",
  "oak_log",
  "oak_planks",
  "oak_leaves",
  "spruce_log",
  "spruce_planks",
  "birch_log",
  "birch_planks",
  "dark_oak_planks",
  "jungle_planks",
  "acacia_planks",
  "glass",
  "white_stained_glass",
  "white_concrete",
  "gray_concrete",
  "black_concrete",
  "white_wool",
  "quartz_block",
  "smooth_quartz",
  "iron_block",
  "gold_block",
  "copper_block",
  "obsidian",
  "netherrack",
  "glowstone",
  "sea_lantern",
  "torch",
  "snow_block",
  "packed_ice",
  "moss_block",
  "mud_bricks",
  "water",
  "lava",
];

/** 自定义添加的方块（持久化在 localStorage）。 */
const CUSTOM_KEY = "xcl.map.customBlocks";

export function loadCustomBlocks(): string[] {
  try {
    const raw = localStorage.getItem(CUSTOM_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export function saveCustomBlocks(names: string[]): void {
  try {
    localStorage.setItem(CUSTOM_KEY, JSON.stringify(names));
  } catch {
    // 存不进去（隐私模式）不影响这次使用
  }
}

/** 全部方块清单：进程内缓存一份，别每次开弹窗都问后端。 */
let catalogCache: BlockEntry[] | null = null;
let catalogPending: Promise<BlockEntry[]> | null = null;

export function loadCatalog(): Promise<BlockEntry[]> {
  if (catalogCache) return Promise.resolve(catalogCache);
  if (catalogPending) return catalogPending;
  catalogPending = invoke<BlockEntry[]>("save_block_catalog")
    .then((list) => {
      catalogCache = list;
      return list;
    })
    .catch(() => {
      catalogPending = null;
      return [];
    })
    .finally(() => {
      catalogPending = null;
    });
  return catalogPending;
}
