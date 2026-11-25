/**
 * Minecraft 物品/方块图标地址（与官网同一套规则）。
 *
 * 图标是 jsDelivr 上的 Minecraft 官方资源包纹理（InventivetalentDev/minecraft-assets），
 * 16×16 PNG。国内 testingcf 节点明显更快，失败再退官方主域名。
 * 必须用版本分支（如 26.1.2），master 分支没有贴图。
 */
export const MC_ASSET_VERSION = "26.1.2";

const HOST_PRIMARY = "https://testingcf.jsdelivr.net";
const HOST_FALLBACK = "https://cdn.jsdelivr.net";

const ASSET_PATH = `gh/InventivetalentDev/minecraft-assets@${MC_ASSET_VERSION}/assets/minecraft/textures`;

function url(host: string, texturePath: string): string {
  return `${host}/${ASSET_PATH}/${texturePath}.png`;
}

/**
 * 物品 ID → 候选 URL 列表。带目录只试该目录；只给 ID 就先 item/ 后 block/。
 * 组件按顺序尝试到成功为止，单个 CDN 抖动或方块物品都能兜住。
 */
export function mcTextureUrls(raw?: string | null): string[] {
  if (!raw) return [];
  const clean = raw.toLowerCase().replace(/\.png$/, "").trim();
  if (!clean) return [];

  if (clean.includes("/")) {
    return [url(HOST_PRIMARY, clean), url(HOST_FALLBACK, clean)];
  }
  return [
    url(HOST_PRIMARY, `item/${clean}`),
    url(HOST_PRIMARY, `block/${clean}`),
    url(HOST_FALLBACK, `item/${clean}`),
    url(HOST_FALLBACK, `block/${clean}`),
  ];
}
