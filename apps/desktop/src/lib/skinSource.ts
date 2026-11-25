/**
 * 外观贴图的「源图」缓存（前端这一层）。
 *
 * 真正的下载在后端：`texture_sources_get` 批量取图，命中
 * `<cache>/skin/blob/{sha1}.png` 直接读盘，缺的并发拉回来，交回 dataURL。
 * 这里只做三件事：内存缓存、单批去重、订阅通知。
 *
 * 为什么不让 WebView 自己出网：一张 1~3 KB 的小图，实测单张 TTFB 1~3.7 秒，
 * 点一下换皮肤就要干等；而且直连还要对方带跨域头。走本地缓存后切换是即时的。
 */
import { invoke } from "@tauri-apps/api/core";

/** url → dataURL。整屏几十张也就几百 KB。 */
const cache = new Map<string, string>();
/** url → 进行中的批次，避免同一张被重复要。 */
const inflight = new Map<string, Promise<void>>();

const listeners = new Set<() => void>();

/** 一次 IPC 最多带多少条，别把单次消息撑太大。 */
const CHUNK = 200;

function notify() {
  for (const listener of listeners) listener();
}

/** 同步读内存缓存；没取到返回 null。 */
export function getSourceSync(url?: string | null): string | null {
  if (!url) return null;
  return cache.get(url) ?? null;
}

/**
 * 只有 http(s) 才归后端管。
 *
 * 内置资源（`/skins/steve.png`、打包后的 `/assets/xxx.png`）和 `data:` 都是
 * 前端自己的东西，塞给 Rust 它只会当相对路径去 GET，必然失败。
 */
export function isRemoteUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

/** 订阅「有新图到了」，返回退订函数。 */
export function subscribeSources(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * 批量取源图。已经有的直接跳过；正在取的不重复发。
 *
 * 不抛错：单张取不到就是取不到，界面那边自己决定显示什么。
 */
export async function loadSources(urls: string[]): Promise<void> {
  const need: string[] = [];
  const seen = new Set<string>();
  for (const url of urls) {
    if (!isRemoteUrl(url) || seen.has(url)) continue;
    seen.add(url);
    if (cache.has(url) || inflight.has(url)) continue;
    need.push(url);
  }
  if (need.length === 0) {
    // 全都在路上：等它们就好，别重复请求
    const pending: Array<Promise<void>> = [];
    for (const url of urls) {
      const task = inflight.get(url);
      if (task) pending.push(task);
    }
    await Promise.all(pending);
    return;
  }

  const batches: Array<Promise<void>> = [];
  for (let i = 0; i < need.length; i += CHUNK) {
    const chunk = need.slice(i, i + CHUNK);
    const task = (async () => {
      try {
        const got = await invoke<Record<string, string>>("texture_sources_get", {
          urls: chunk,
        });
        let added = 0;
        for (const [url, data] of Object.entries(got)) {
          if (!data) continue;
          cache.set(url, data);
          added++;
        }
        if (added > 0) notify();
      } catch {
        // 取图失败就交给调用方兜底（预览保持原样 / 缩略图走平铺）
      } finally {
        for (const url of chunk) inflight.delete(url);
      }
    })();

    for (const url of chunk) inflight.set(url, task);
    batches.push(task);
  }
  await Promise.all(batches);
}

/** 清掉内存里的源图（设置页清了「皮肤」缓存后调，盘上那份已经被删了）。 */
export function forgetSources() {
  cache.clear();
  inflight.clear();
}
