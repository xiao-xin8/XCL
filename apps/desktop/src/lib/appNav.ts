import { useSyncExternalStore } from "react";
import type { NavKey } from "../components/TitleBar";

/**
 * 从任意深层组件请求切换顶部页签。
 *
 * 为什么不用 context：`App` 里的 `nav` 是唯一真源，但下载页在 `PageTransition`
 * 下面好几层，为这一个动作铺一层 Provider 不值当。这里只做「一个订阅者」的
 * 极简转发 —— 页签只有一个，本来也只该有一个 App 在监听。
 *
 * 切页动画由 `PageTransition` 负责（它认 `nav` 的变化），这里只管把意图递上去。
 */
type Listener = (nav: NavKey) => void;

let listener: Listener | null = null;

/** 请求切到某个页签。没有 App 在监听时静默忽略（组件卸载后触发不会崩）。 */
export function navigateTo(nav: NavKey): void {
  listener?.(nav);
}

/** `App` 挂载时绑定。返回解绑函数。 */
export function bindNavigate(fn: Listener): () => void {
  listener = fn;
  return () => {
    if (listener === fn) listener = null;
  };
}

// ---------- 当前页签（只读） ----------

/**
 * 有些常驻在页面外面的东西（右下角悬浮球）要判断「现在是不是正停在某一页」：
 * 联机房间里离开页面之后才留球，停在联机页时不摆一个盖住按钮的球。
 *
 * 这里存一份 `nav` 的镜像，由 `App` 每次换页签时推上来，组件用
 * `useSyncExternalStore` 订阅 —— 不再走 context，也不额外渲染。
 */
let currentNav: NavKey | null = null;
const navSubscribers = new Set<() => void>();

/** `App` 每次换页签调用一次。 */
export function publishNav(nav: NavKey): void {
  if (currentNav === nav) return;
  currentNav = nav;
  for (const fn of navSubscribers) fn();
}

export function subscribeNav(fn: () => void): () => void {
  navSubscribers.add(fn);
  return () => {
    navSubscribers.delete(fn);
  };
}

function readNav(): NavKey | null {
  return currentNav;
}

/** 当前页签。`App` 第一次推上来之前是 `null`。 */
export function useCurrentNav(): NavKey | null {
  return useSyncExternalStore(subscribeNav, readNav, readNav);
}
