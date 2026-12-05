# 账号服务的托管位置与形态

> **⚠️ 本文的 Casdoor / drasl 调研均已作废，只剩历史价值。**
>
> 现状：账号后端就是 `xcld` 本体（悉尼服务器上的 Go 服务），不跑第三方皮肤站容器。
> 它一个进程听两个地址：`xclapi.xiaoxinhub.com` → 8081（启动器 + `/mcapi` 外置登录），
> `mcauth.xiaoxinhub.com` → 8082（MC 外置登录机器接口）。mcauth 的隧道仍指向 8082，
> 第二个口是否启用由 `--public-addr` / `XCL_PUBLIC_ADDR` 决定。
> 现行设计见 `ACCOUNT-DESIGN.md`；下面第一至四节是 Casdoor 时期的记录，第五节是 drasl 时期的记录。

> **当时的结论：用 drasl（MC 外置登录），不用 Casdoor。**
>
> 需求澄清后确认：要的是 **Yggdrasil 外置登录 + 皮肤站**，不是通用 IAM。Casdoor 走的是 OIDC，MC 客户端不认，已删除（`/opt/casdoor`、`/var/lib/casdoor` 均已清理）。
>
> 选 drasl 的理由：Go 原生实现 Mojang API + authlib-injector API（协议层最完整）、单容器部署、**实测内存 11.6 MB**、皮肤/披风/多角色/OIDC 关联齐全。前端极简（注册/改密/传皮肤），想要 React 皮肤站前台就自己写一层，后端 API 够用。
>
> 以下第一至四节是 Casdoor 时期的记录，第五节是 drasl 时期的记录，均仅作历史参考。

> 2026-11-22 核实。本文只讲**账号/鉴权**这一段，不涉及游戏服务器中心（Paper + Eaglercraft + 插件）与站点其余部分。

## 一、为什么在悉尼

**国内风控。** 账号接口要长期稳定对外提供 HTTPS，放在境内机器上会持续承担备案、端口、投诉封禁的风险；一旦被封，玩家登录和联机同时断，且恢复周期不可控。游戏服务器中心留在原地不动，只有账号这一段出去。

由此定下两条不变量：

1. **账号服务在境外（当前 = AWS 悉尼 Lightsail `13.236.116.189`）**，境内机器不再承载任何对外账号接口。
2. **只有鉴权逻辑过境**。游戏服务器中心、站点内容、聊天，都不跟着搬。

## 二、当前拓扑（实测）

```
XCL 客户端 ──HTTPS──> xclapi.xiaoxinhub.com ──(CF 边缘)──> cloudflared :20241 ──> 127.0.0.1:8081 xcld
MC 客户端 ──HTTPS──> mcauth.xiaoxinhub.com ──(CF 边缘)──> cloudflared ─────────> 127.0.0.1:8082 xcld（同一进程）
XCL 客户端 ──TCP────> 桥接地址:11010 ─────────────────────────────────────────> 0.0.0.0:11010 xcld ──> 127.0.0.1:11011 easytier-core
```

| 项 | 值 |
|---|---|
| 主机 | `13.236.116.189`（AWS Lightsail，Debian 13，root） |
| 运维通道 | OpsAPI `https://ops.xiaoxinhub.com`（`X-Admin-Token`），**绝不能停** |
| 进程 | `/opt/xcld/xcld`，systemd `xcld.service`（`User=xcld`，`ProtectSystem=strict`） |
| HTTP | `127.0.0.1:8081`，仅回环；外网经 cloudflared 隧道（**token 模式，ingress 只能在 CF 面板改**） |
| 桥接 | `0.0.0.0:11010`，对外裸 TCP，上游 `127.0.0.1:11011`（easytier-core，仅 tcp） |
| 配置/密钥 | `/etc/xcld/xcld.env`（chmod 640）：`XCL_SIGN_KEY` / `XCL_SIGN_PUBKEY` / `XCL_POW_SEED` / `XCL_BRIDGE_ADVERTISE` / `XCL_PUBLIC_ADDR` / `XCL_YGG_BASE_URL` / `XCL_INTERNAL_SECRET` / `XCL_BRIDGE_SECRET` / `XCL_CORS_ORIGINS` / `XCL_TURNSTILE_*` / `XCL_RESEND_*` / `XCL_SITE_NAME` |
| 数据 | `/var/lib/xcld/`：`xcl.db`（SQLite）+ `room.key` + `skins/` + `covers/` + `cooling.json` |
| 客户端内置地址 | `bake.toml` → `accountServer = https://xclapi.xiaoxinhub.com`，构建期烘进 `baked.rs` |
| 熔断 | `RestartPreventExitStatus=75` + `xcld-recover.timer`（按 `cooling.json` 递增冷却） |

同机还有若干与 XCL 无关的服务（cloudflared / opsapi / 1panel / notifyhub / qrsvc / pxyuyin / xinapi / server-status / carbon / xin-tts / easytier-shared）——**动账号服务时不要碰它们**，尤其 cloudflared 和 opsapi。

## 三、目标形态：账号交给成熟实现，门卫保持薄

现在的 `xcld` 是手搓的：注册/登录/续期/令牌签发 + TCP 桥接门卫 + 限流熔断，全在一个 Go 二进制里。痛点是自己维护认证细节（密码策略、2FA、邮箱验证、找回、审计），bug 面大。

目标拆成两层：

1. **身份层**：用成熟自托管 IdP 管账号生命周期（注册、登录、2FA、邮件验证、找回、封禁、审计）。候选见下。
2. **门卫层**：保留一个**极薄**的 Go 服务，只做三件事——校验 IdP 签发的令牌（JWKS 验签 + 过期）、查封禁、把连接转发给 easytier-core。**不再自己存密码、不再自己发令牌。**

这样「成熟系统」承担复杂度，「门卫」承担低延迟与 TCP 语义，两者边界清楚。

### 选型：定为 Casdoor

| 方案 | 语言/形态 | 许可证 | 结论 |
|---|---|---|---|
| **Casdoor** | **Go 单二进制 + React 控制台**，SQLite/MySQL/Postgres | **Apache-2.0** | **选定** |
| Zitadel | Go + Postgres | **AGPL-3.0**（v3 起） | 否决：爆改有传染风险 |
| authentik | Python + TypeScript，Docker 多容器 | MIT（部分功能另授权） | 否决：不是 Go，容器多 |
| Keycloak | Java | Apache-2.0 | 否决：JVM 吃内存 |
| Ory Kratos / Hydra | Go，但拆成两个服务 | Apache-2.0 | 否决：只有身份不带 OAuth2 服务端，自己拼的成本更高 |
| ~~Blessing Skin / drasl~~ | PHP / Go | — | **不适用**：那是 MC 外置登录（Yggdrasil API），管「游戏客户端怎么认人」，不管启动器账号存续 |

**为什么是 Casdoor**（2026-11 核实：v4.27.1，14.8k stars，Apache-2.0）：

1. **Go 单二进制 + React**，和现有 `xcld` 的部署形态一致（systemd + 一个进程），不用为它引入容器编排。
2. **Apache-2.0**：想怎么爆改就怎么改，改完不用开源。Zitadel v3 起是 AGPL-3.0，改了自己用没问题，但一旦分发就有传染义务——对「要长期自己魔改」的场景这是硬伤。
3. **该有的都是现成的**：注册、邮箱验证码、找回密码、TOTP/WebAuthn、社交登录、审计日志、用户/组织/角色、管理后台。
4. **SQLite 起步**，人多了再换 Postgres，不用改 schema 思路。
5. 授权模型建在 Casbin 上（ACL/RBAC/ABAC），以后要加「管理员/服主/普通玩家」这类权限，不用另造一套。
6. 中文项目、中文文档，改代码时读得懂。

代价：发版频繁（半年好几个小版本），**升级必须锁版本、读 changelog**；企业级生命周期治理（离职回收、访问复核）不在范围内，对 MC 场景无影响。

## 三·五、能力边界：Casdoor 给什么，我们补什么

原则：**认证的全部复杂度交给 Casdoor，MC 特有的业务数据自己拿**。两者之间只靠 OIDC 令牌 + 用户 id 关联，不共享表。

### Casdoor 直接给（不用写）

| 面 | 内容 |
|---|---|
| 身份 | 注册、账号密码、邮箱验证码、找回密码、改密、TOTP/WebAuthn 两步验证 |
| 后台 | 用户 / 组织 / 角色 / 权限 / 应用 / 身份源 / 会话 / 令牌 / 审计日志 / Webhook，React 控制台，可整套换皮加字段 |
| 授权 | Casbin：ACL/RBAC/ABAC，控制台里配策略，API 里 `enforce` |
| 协议 | OIDC / OAuth2 / SAML / CAS / LDAP / SCIM，令牌签发与轮换 |
| 封禁 | 用户状态、会话吊销、令牌失效 |
| 审计 | 登录、改密、管理操作全留痕 |

### 我们必须自己写（Casdoor 不管，也不该管）

| 面 | 为什么自己写 | 存放 |
|---|---|---|
| **角色（profile）** | MC 的「角色」= 一个账号下的多个游戏身份（名字/皮肤/披风/上次进服），和 Casdoor 的 user/role 不是一个概念 | 自建 SQLite：`profiles(user_id, name, skin, cape, created_at)` |
| **皮肤 / 披风** | 需要按 MC 的皮肤格式存 PNG、下发 textures 属性 | 文件目录 + 表索引，`/var/lib/xclmc/skins/` |
| **进服票 / 会话** | 网页端或启动器进服时的一次性票据、心跳 | 自建表，逻辑与现有 `mc_entry_tokens` / `mc_sessions` 一致 |
| **积分 / 兑换 / 服务器申请** | 纯业务，与认证无关 | 自建表，按现有 `point_ledger` / `server_applications` 结构搬 |
| **桥接门卫** | TCP 语义 + 低延迟，不能走 HTTP | `xcld-gate`：JWKS 验签 + 封禁表 + 转发 11011 |

一句话：**Casdoor 是「这个人是谁」，我们写的是「这个人有什么、能做什么」。**

### XCL 前端要补的全套（这次一并做全）

- 账号：注册 / 登录 / 两步验证 / 找回密码（走 Casdoor 的 OIDC 端点，弹窗内完成）
- **角色管理**：新建、改名、删除、切换当前角色
- **皮肤 / 披风**：上传、预览（`SkinViewer3D` 已有）、应用、恢复默认
- 会话：当前登录设备、退出全部设备（对应 Casdoor 的 session 列表）
- 权限：管理员与普通玩家的能力差异（Casbin 策略下发，前端只读结果）
- 进服：拿一次性票 → 启动器注入 → 网关消费，链路保持不变

### 关于「不再依赖 Cloudflare Workers」

- **业务 API 全部自托管**在悉尼同一个 Go 服务里，额度顾虑消失（这是搬家的真正收益）。
- 静态前端（HTML/JS/图片）仍可以留在 CF Pages —— 那部分**不计 Workers 请求**，是纯静态 CDN，免费且无限；想彻底自持就用 nginx 一起托管，二选一都不影响账号。
- 唯一还需要 CF 的是**域名解析与 TLS 边缘**（cloudflared 隧道）。这不是「依赖 Workers」，是入口，随时可换 Caddy + Let's Encrypt 直连。

## 四、附：Casdoor 迁移步骤（未执行，已放弃）

1. **先起 Casdoor，不动线上**：`/opt/casdoor/`（二进制 + `conf/` + `web/`），SQLite 落 `/var/lib/casdoor/casdoor.db`，监听 `127.0.0.1:8082`（8081 已被 `xcld` 占），systemd 单元照 `xcld.service` 的写法（`User=casdoor` / `ProtectSystem=strict` / `ReadWritePaths`）。cloudflared 加一条 `auth.xiaoxinhub.com` ingress。
2. **建组织与应用**：一个 organization + 一个 application，拿 client id/secret；XCL 客户端走 OIDC（登录交互可沿用现成的设备码形态，或先保留账号密码表单）。
3. **写薄门卫 `xcld-gate`**：从 Casdoor 的 OIDC discovery 文档取 `jwks_uri` 验签，校验 `aud/exp`，查本地极小封禁表（只存封禁与在线会话），11010 语义与上游 `11011` 转发完全不变。**不再自己存密码、不再自己发令牌。**
4. **灰度**：`bake.toml` 支持双账号源，按账号切流；老 `xcld` 保持在线随时回退。
5. **数据迁移**：3 个账号，人工核对后在 Casdoor 后台重建即可，不需要写迁移脚本。
6. **收尾**：老 `xcld` 的 HTTP 面下线，只留门卫；`xclapi` 域名改为指向 Casdoor 或 302。

### 建议的落地顺序（先做不动线上的一半）

- ① 本地/沙箱把 Casdoor 跑起来、摸清 OIDC 与后台配置（不碰悉尼）；
- ② 薄门卫先按「新旧双验签」写（老 `XCL_SIGN_KEY` 与 Casdoor JWKS 都认），这样切流是纯配置；
- ③ 悉尼上只新增 `/opt/casdoor` 一个目录与一个 unit，端口 8082，不动 8081/11010/11011；
- ④ 等 ②③ 都稳了，再改客户端内置地址。

## 四·五、实测结论：密码哈希可以原样搬

2026-11-22 在悉尼机上实测（Casdoor v4.30.0）：

- Casdoor 的 `user` 表有 `password_type`，支持 `argon2id`，实现是 `alexedwards/argon2id` 的默认参数。
- `xcld` 的 argon2id 参数正好是 `m=65536,t=3,p=2`，编码也是 PHC + `base64.RawStdEncoding` —— **与 Casdoor 完全兼容**。
- 用一个用 `xcld` 自己函数生成的哈希建测试账号，`POST /api/login`（`type: "login"`）直接通过。**结论：3 个账号的密码原样搬过去，用户无感，不需要重置。**

迁移时发现的四个坑（都已修）：

1. **绑定地址**：Beego 默认 `*:8082`。必须在 `conf/app.conf` 加 `httpaddr = 127.0.0.1`，否则后台直接暴露公网。
2. **会话目录**：Beego 的 session 落在 `<工作目录>/tmp`。`ProtectSystem=strict` 下那是只读，症状是登录返回 `Unauthorized operation`（日志里是 `SessionRead failed ... tmp/...`）。修法：`ReadWritePaths` 加 `/opt/casdoor/tmp` 并 `chown casdoor`。
3. **SQLite 并发**：默认 DSN 并发登录会 `database is locked`。DSN 改成 `/var/lib/casdoor/casdoor.db?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)`（驱动是 `modernc.org/sqlite`，用 `_pragma=` 语法），5 并发登录复测全过。
4. **登录必须带 `type: "login"`**：不带会回 `unknown response type: `；`type: "code"` 走的是授权码流程，密码登录用 `login`。

迁移做法（可复现）：停服务 → 用 SQLite 直接写 `user` 表（字段沿用内置 admin 行做模板，`password` 填原 argon2id 串、`password_type='argon2id'`、`properties` 记 `xcl_id`）→ 起服务。**必须停服务再写**，运行中写会 `SQLITE_BUSY` 且读到的状态不可信。

## 五、边界与红线

### 历史部署：drasl（2026-11-22 已删除）

> 容器、`/srv/drasl`、镜像全部删净；8082 现由 `xcld` 接管。下表只作记录。

| 项 | 值 |
|---|---|
| 镜像 | `unmojang/drasl`（v4.0.2） |
| 目录 | `/srv/drasl/`：`docker-compose.yaml`、`config/config.toml`、`data/`（SQLite + 皮肤 + 私钥） |
| 端口 | 宿主机 `127.0.0.1:8082` → 容器 `25585`（**沿用原隧道端口，不新增映射**） |
| 域名 | **`https://mcauth.xiaoxinhub.com`**（CF 隧道 ingress 已通，外网 200） |
| 内存 | 实测 **11.6 MB**，CPU 空闲 0% |
| 管理 | 首个用 `xiaoxin` 注册的账号自动成为管理员（`DefaultAdmins`） |
| UUID | `PlayerUUIDGeneration = "offline"`，与 offline-mode 服务器算出的 UUID 一致 |
| 注册 | 用户名+密码开放注册，暂不要求邀请码 |

**客户端接入（历史）**：当时写的是 `https://mcauth.xiaoxinhub.com`，**现已改为 `https://xclapi.xiaoxinhub.com`**。

**运维**：`cd /srv/drasl && docker compose pull && docker compose up -d`，升级前读 `doc/release-notes.md`。


- **不在境内新增任何对外账号接口**（风控）。
- **不动游戏服务器中心**：插件、网关、纸片服务、Eaglercraft 资源全部留在原位。
- **不动聊天服务**。
- **不动同机其它 9 个服务**；改 cloudflared ingress 前先 `GET /accounts/{acc}/cfd_tunnel/{id}/configurations` 备份现状。
- 密钥只走 `/etc/xcld/xcld.env`（或 IdP 的 `.env`），不进 Git、不进文档。

## 六、另一套不要混淆的东西

`MC/xinverse`（Cloudflare Pages + D1 + Durable Objects）是**网页版 MC 的站点后端**：站点账号、Yggdrasil 外置登录、皮肤/披风、积分、服务器接入申请、聊天。它和本文的 `xcld` 是两套独立系统。

若「账号系统搬迁」指的是 xinverse 那套（从 D1 挪出来），那是另一份方案，需要单独确认范围后再写。
