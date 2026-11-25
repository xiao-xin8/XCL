/**
 * 站点静态皮肤 / 披风清单。
 *
 * 贴图直连站点（`/skins/*` 已允许跨域，启动器直接拿 URL 做 3D 渲染，
 * 不走任何中转）。清单是站点 `public/skins/{presets|capes}/index.json`。
 *
 * 站点根由构建期注入（`bake.toml` 的 `[site] game`），源码里不保留真实域名。
 * 没注入时清单为空、预设地址为空串，调用方按「没有商店素材」处理。
 */
import { invoke } from "@tauri-apps/api/core";

let siteBase = "";
let initPromise: Promise<void> | null = null;

/** 读一次构建期注入的站点根；重复调用复用同一个 Promise。 */
export function initSiteBase(): Promise<void> {
  if (!initPromise) {
    initPromise = invoke<{ siteGame?: string }>("app_info")
      .then((info) => {
        siteBase = (info.siteGame ?? "").trim().replace(/\/+$/, "");
      })
      .catch(() => {
        siteBase = "";
      });
  }
  return initPromise;
}

export type PresetItem = { id: string; url: string };

/** 预设素材的图片地址（「我添加的」皮肤/披风就是这些 id）。没注入站点根时为空串。 */
export function presetUrl(kind: "skin" | "cape", id: string): string {
  if (!siteBase) return "";
  const dir = kind === "skin" ? "presets" : "capes";
  return `${siteBase}/skins/${dir}/${encodeURIComponent(id)}.png`;
}

/** 拉某类静态素材的清单。id 里可能有中文/空格，拼 URL 时要 encode。 */
export async function loadPresets(kind: "skin" | "cape"): Promise<PresetItem[]> {
  await initSiteBase();
  if (!siteBase) return [];
  const dir = kind === "skin" ? "presets" : "capes";
  const res = await fetch(`${siteBase}/skins/${dir}/index.json`);
  if (!res.ok) throw new Error(`皮肤清单读取失败（${res.status}）`);
  const ids = (await res.json()) as string[];
  return ids.map((id) => ({ id, url: presetUrl(kind, id) }));
}
