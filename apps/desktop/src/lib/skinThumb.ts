/**
 * 皮肤 3D 缩略图：全局只用一个 SkinViewer，串行渲染，结果先落内存、再落磁盘。
 *
 * 为什么要单例：Chrome/WebView2 同时存活的 WebGL 上下文有硬上限（约 16 个），
 * 每张缩略图 new 一个 viewer 的话，列表一多就会把上下文用光、整块变黑。
 *
 * 为什么慢的从来不是渲染：一张 192px 的小人只要十几毫秒，真正吃掉时间的是
 * 每张图都要去远端拉一次（实测 TTFB 1~3.7 秒）。所以这里把两件事分开：
 *
 *  1. 取图：全部并行（默认 6 并发）+ 单飞去重，立刻把请求全放出去；
 *  2. 渲染：仍然串行（只有一个 WebGL 上下文），但排到它的时候图片已经在
 *     内存里解码好了，队列里只剩「画 + 编码」这点活。
 *
 * 成品还会批量写进 `<cache>/skin/thumb/`，下次打开直接从这里读，连源图都不碰。
 *
 * 皮肤缩略图 = 目标皮肤；披风缩略图 = 默认 Steve 皮肤 + 目标披风（披风是
 * 背面 64×32 的贴图，绝不能当皮肤往人物身上套）。贴图直连，依赖对方带
 * `Access-Control-Allow-Origin`。
 */
import { invoke } from "@tauri-apps/api/core";
import { SkinViewer } from "skinview3d";
import { forgetSources, getSourceSync, isRemoteUrl, loadSources } from "./skinSource";
// 披风缩略图需要一个人形底：用项目内置的 Steve 皮肤（public/skins/steve.png）。
import steveUrl from "/skins/steve.png";

export type ThumbKind = "skin" | "cape";

/** 缩略图边长。必须和 `thumb_cache` 里的 size 参数一致（进文件名）。 */
const SIZE = 192;

/** 攒够几张再写盘；攒不满就等这么久写一次。 */
const FLUSH_DELAY = 400;
const FLUSH_BATCH = 8;

/** `kind:url` → dataURL（本进程内）。 */
const cache = new Map<string, string>();
/** `kind:url` → 进行中的「问磁盘 + 渲染」流程。 */
const pending = new Map<string, Promise<string>>();
/** url → 进行中的源图加载（皮肤和披风可能共用同一个 url，别下两遍）。 */
const sources = new Map<string, Promise<HTMLImageElement>>();
/** `kind:url` → 已经问过磁盘（命中与否都算）。 */
const diskAsked = new Map<string, Promise<void>>();

const listeners = new Set<() => void>();

let queue: Promise<void> = Promise.resolve();
let shared: SkinViewer | null = null;

/** 默认 Steve 皮肤（披风缩略图的人形底）。 */
const DEFAULT_SKIN = steveUrl;

const keyOf = (kind: ThumbKind, url: string) => `${kind}:${url}`;

/** 缓存有新内容时通知已挂载的缩略图（它们同步读内存，命中就换图）。 */
function notify() {
  for (const listener of listeners) listener();
}

/** 订阅缓存更新，返回退订函数。 */
export function subscribeThumbs(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * 丢掉内存里的缩略图（设置页清了「皮肤」缓存后调）。
 *
 * 不清的话，磁盘已经被删了、界面里还挂着一整屏旧图，看起来就像没清干净。
 * 清完下次进外观页会重新读盘（读不到就重渲染）。
 */
export function forgetThumbCache() {
  cache.clear();
  diskAsked.clear();
  sources.clear();
  forgetSources();
  writeBuffer.skin.clear();
  writeBuffer.cape.clear();
  // 已经排好的写盘也要撤掉，否则刚清完又把旧图写回去
  if (flushTimer !== undefined) {
    window.clearTimeout(flushTimer);
    flushTimer = undefined;
  }
}

// ---------- 源图：走后端缓存，不再由 WebView 出网 ----------

/**
 * 拿一张已解码的源图。
 *
 * 远端图由 `skinSource` 从后端拿（命中 `<cache>/skin/blob` 就是本地读盘）；
 * 本地资源（内置 Steve、`data:`）不能走后端 —— 那是打包进前端的路径，
 * Rust 那边 reqwest 根本不认识，问了必然失败（披风缩略图就是这么全挂的）。
 * 单飞去重：皮肤和披风可能指向同一个 URL，别解两遍。
 */
function loadSource(url: string): Promise<HTMLImageElement> {
  const existing = sources.get(url);
  if (existing) return existing;

  const task = (async () => {
    let src = url;
    if (isRemoteUrl(url)) {
      const cached = getSourceSync(url);
      if (cached) {
        src = cached;
      } else {
        await loadSources([url]);
        const fetched = getSourceSync(url);
        if (!fetched) throw new Error("皮肤图取不到");
        src = fetched;
      }
    }

    const image = new Image();
    image.decoding = "async";
    if (isRemoteUrl(url)) {
      // 走到这里 src 已经是 dataURL，跨域无意义；留个注释说明当初为什么要它
      image.crossOrigin = "anonymous";
    }
    image.src = src;
    await image.decode().catch(() => undefined);
    return image;
  })();

  // 失败不缓存，下次还能重试
  task.catch(() => sources.delete(url));
  sources.set(url, task);
  return task;
}

// ---------- 磁盘缓存 ----------

/**
 * 批量预取：打开列表时一次问完，返回前内存里已经就位。
 *
 * 调用方应该在 `setState` 之前 await 它 —— 这样缩略图挂载首帧就能同步
 * 命中，直接出图，既不闪也不排队。
 */
export async function preloadThumbs(kind: ThumbKind, urls: string[]): Promise<void> {
  const missing = Array.from(new Set(urls.filter((url) => url)));
  const need = missing.filter((url) => {
    const key = keyOf(kind, url);
    return !cache.has(key) && !diskAsked.has(key);
  });
  if (need.length === 0) return;

  const task = (async () => {
    try {
      const got = await invoke<Record<string, string>>("thumb_cache_get", {
        kind,
        size: SIZE,
        urls: need,
      });
      let added = 0;
      for (const [url, data] of Object.entries(got)) {
        if (!data) continue;
        cache.set(keyOf(kind, url), data);
        added++;
      }
      if (added > 0) notify();
    } catch {
      // 缓存读不出来就当没命中，继续走渲染
    }
  })();

  for (const url of need) diskAsked.set(keyOf(kind, url), task);
  await task;

  // 没有缩略图的那些，顺手把源图也批量取回来：渲染迟早要用，而且点选
  // 预览时就不用再等一次网络。故意不 await —— 列表不该为了几十张小图卡住。
  const stillMissing = need.filter(
    (url) => isRemoteUrl(url) && !cache.has(keyOf(kind, url)),
  );
  if (stillMissing.length > 0) void loadSources(stillMissing);
}

/** 单张兜底查盘：列表后来才出现的项（比如刚上传完）走这里。 */
function ensureFromDisk(kind: ThumbKind, url: string): Promise<void> {
  const key = keyOf(kind, url);
  if (cache.has(key)) return Promise.resolve();
  const asked = diskAsked.get(key);
  if (asked) return asked;

  const task = invoke<Record<string, string>>("thumb_cache_get", {
    kind,
    size: SIZE,
    urls: [url],
  })
    .then((got) => {
      const data = got[url];
      if (data) {
        cache.set(key, data);
        notify();
      }
    })
    .catch(() => undefined);

  diskAsked.set(key, task);
  return task;
}

/** 待写盘的成品，按 kind 分开攒批。 */
const writeBuffer: Record<ThumbKind, Map<string, string>> = {
  skin: new Map(),
  cape: new Map(),
};
let flushTimer: number | undefined;

function queueWrite(kind: ThumbKind, url: string, data: string) {
  writeBuffer[kind].set(url, data);
  const buffered = writeBuffer.skin.size + writeBuffer.cape.size;
  if (buffered >= FLUSH_BATCH) {
    void flushWrites();
    return;
  }
  if (flushTimer !== undefined) return;
  flushTimer = window.setTimeout(() => void flushWrites(), FLUSH_DELAY);
}

async function flushWrites() {
  if (flushTimer !== undefined) {
    window.clearTimeout(flushTimer);
    flushTimer = undefined;
  }
  for (const kind of ["skin", "cape"] as const) {
    const buffer = writeBuffer[kind];
    if (buffer.size === 0) continue;
    const items = Array.from(buffer, ([url, data]) => ({ url, data }));
    buffer.clear();
    try {
      await invoke("thumb_cache_put", { kind, size: SIZE, items });
    } catch {
      // 写盘失败无所谓：下次重渲染一遍就是了，别让界面看到报错
    }
  }
}

// ---------- 渲染 ----------

function getViewer(): SkinViewer {
  if (shared && !shared.disposed) return shared;
  const canvas = document.createElement("canvas");
  canvas.width = SIZE;
  canvas.height = SIZE;
  const viewer = new SkinViewer({
    canvas,
    width: SIZE,
    height: SIZE,
    model: "auto-detect",
    preserveDrawingBuffer: true,
  });
  viewer.autoRotate = false;
  viewer.animation = null;
  viewer.zoom = 0.92;
  // 上下文被浏览器回收（通常是与其它 three 实例争抢、数量超限）后，
  // 丢进黑名单重建，别复用到一个已经 lost 的上下文 —— 那会 framebuffer 0 尺寸。
  canvas.addEventListener("webglcontextlost", () => {
    if (shared === viewer) shared = null;
    try {
      viewer.dispose();
    } catch {
      /* 上下文已失效，忽略 */
    }
  });
  shared = viewer;
  return viewer;
}

function reset(viewer: SkinViewer) {
  viewer.playerObject.rotation.y = 0;
  viewer.loadCape(null);
}

function snapshot(viewer: SkinViewer): Promise<string> {
  viewer.render();
  // toDataURL 是同步 + 主线程 PNG 编码，一张张会卡主线程；
  // toBlob 是异步编码，不阻塞。转成 dataURL 供 <img src> 使用。
  return new Promise((resolve) => {
    viewer.canvas.toBlob((blob) => {
      if (!blob) return resolve("");
      const reader = new FileReader();
      reader.onloadend = () => resolve(typeof reader.result === "string" ? reader.result : "");
      reader.onerror = () => resolve("");
      reader.readAsDataURL(blob);
    }, "image/png");
  });
}

/** GPU 渲染串行化：一个 viewer 不能同时画两张。 */
function enqueue(job: () => Promise<string>): Promise<string> {
  const task = queue.then(job);
  queue = task.then(
    () => {},
    () => {},
  );
  return task;
}

/** 源图已经在手上，只做「画 + 编码」，这段排队也很快。 */
function renderReady(kind: ThumbKind, url: string, skin: HTMLImageElement, cape?: HTMLImageElement) {
  return enqueue(async () => {
    const viewer = getViewer();
    try {
      reset(viewer);
      // 传 HTMLImageElement 走的是同步分支：不下载、不等待，直接画进 canvas
      viewer.loadSkin(skin);
      if (kind === "cape") {
        if (!cape) return "";
        viewer.loadCape(cape);
        viewer.playerObject.rotation.y = Math.PI; // 背面
      }
      const data = await snapshot(viewer);
      if (data) {
        cache.set(keyOf(kind, url), data);
        notify();
        queueWrite(kind, url, data);
      }
      return data;
    } catch {
      return "";
    }
  });
}

/** 取一张缩略图：内存 → 磁盘 → 渲染。同一张永远只做一次。 */
function request(kind: ThumbKind, url: string): Promise<string> {
  const key = keyOf(kind, url);
  const cached = cache.get(key);
  if (cached) return Promise.resolve(cached);
  const inflight = pending.get(key);
  if (inflight) return inflight;

  const task = (async () => {
    // 先把所有源图的请求都放出去，别等排到渲染才开始下载
    const skinPromise = loadSource(kind === "cape" ? DEFAULT_SKIN : url);
    const capePromise = kind === "cape" ? loadSource(url) : null;

    await ensureFromDisk(kind, url);
    const fromDisk = cache.get(key);
    if (fromDisk) return fromDisk;

    const skin = await skinPromise.catch(() => null);
    const cape = capePromise ? await capePromise.catch(() => null) : undefined;
    if (!skin) return "";
    return renderReady(kind, url, skin, cape ?? undefined);
  })();

  pending.set(key, task);
  void task.then(
    () => pending.delete(key),
    () => pending.delete(key),
  );
  return task;
}

/** 生成皮肤缩略图（全身、透明背景）。 */
export function getSkinThumb(url: string): Promise<string> {
  return request("skin", url);
}

/** 生成披风缩略图：默认 Steve 皮肤 + 目标披风，背面朝前。 */
export function getCapeThumb(url: string): Promise<string> {
  return request("cape", url);
}

/** 同步读内存缓存：命中直接返回 dataURL，未命中返回 null。
 *  给缩略图挂载首帧用 —— 预取过的列表就能「秒出」。 */
export function getSkinThumbSync(url: string): string | null {
  return cache.get(keyOf("skin", url)) ?? null;
}

export function getCapeThumbSync(url: string): string | null {
  return cache.get(keyOf("cape", url)) ?? null;
}
