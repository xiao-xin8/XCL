/**
 * 识别「这串地址是不是我们自己的认证服务器」。
 *
 * 添加第三方账号时，玩家可能填 API 根（`…/mcapi`）、站点根（`…`），
 * 也可能照老教程填到 `/authserver` 那一层。三种都算命中 —— 命中就不该
 * 再问邮箱密码，直接转到 XCL 账号登录。
 *
 * 纯字符串处理，不联网；`own` 由后端给（没注入账号服务的构建给 null）。
 */
export function matchesXclServer(input: string, own: string | null): boolean {
  const target = canonical(own);
  if (!target) return false;
  const typed = canonical(input);
  if (!typed) return false;
  // 站点根 = 去掉 `/mcapi` 那一层。填根地址等价于填认证地址。
  const root = target.replace(/\/mcapi$/, "");
  return typed === target || typed === root;
}

/**
 * 规范化成 `协议://主机/路径`：小写、去尾斜杠、剥掉结尾的 `/authserver`。
 * 不像地址就返回空串（别拿半截输入去比）。
 */
function canonical(raw: string | null): string {
  if (!raw) return "";
  const trimmed = raw.trim();
  if (!/^https?:\/\//i.test(trimmed)) return "";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "";
  }
  let path = url.pathname.replace(/\/+$/, "").toLowerCase();
  if (path.endsWith("/authserver")) {
    path = path.slice(0, -"/authserver".length);
  }
  return `${url.protocol.toLowerCase()}//${url.host.toLowerCase()}${path}`;
}
