# 账号系统设计（2026-11-22 定稿）

> 这份文档定的是**边界**：谁存什么、谁调谁、什么不做。后面所有代码以它为准，改了先改这里。

## 一、一句话

**`xcld` 是唯一身份源；一个账号就是一个角色；管理只在 XCL 客户端和服务器官网；不做网页皮肤站。**

## 二、谁管什么

| 数据 | 归属 | 说明 |
|---|---|---|
| 账号：用户名、密码、登录态、封禁 | **`xcld`** | 唯一权威，别处不许再存一份 |
| 角色：名字、UUID、皮肤、披风 | **`xcld`** | 单角色，跟着账号走（见第三节） |
| MC 外置登录（Yggdrasil） | **`xcld`** | `xclapi.xiaoxinhub.com/mcapi` |
| 联机令牌与桥接门卫 | **`xcld`** | 11010，仍只认自家的 Ed25519 令牌 |
| 积分、签到、兑换、背包、改名卡 | **`xcld`** | 已迁入：`point_accounts` / `point_ledger` / `inventory` |
| 素材库、皮肤 / 披风 / 头像、已购 | **`xcld`** | 文件按内容哈希存 `skins/`，官网与启动器共用同一套 |
| 联机房间（房号、组网票据、封面） | **`xcld`** | 房间是持久实体；`net_secret` 加密落 `<data>/room.key` |
| 游戏服统计、排行榜、道具发货 | **`xcld`** | 插件直接上报 `/v1/bridge/ingest`，不再依赖官网的 D1 |
| 聊天（房间、消息） | **服务器侧** | 业务，不迁 |
| 服务器接入申请、审核、文档 | **服务器侧** | 业务，不迁 |
| 公告、维护开关 | **服务器侧** | 业务，不迁 |

判据改成两句话：**「这个人是谁、他有什么」（身份、角色、皮肤、积分与背包）归 `xcld`；
「他和别人怎么互动」（聊天、服务器申请、公告）归服务器侧。**

## 三、单角色模型（硬约束）

**一个账号 = 一个角色，不做多角色。所有地方都按这个来。**

- 角色名 **=** 账号名。
- 角色 UUID 在注册时按 `md5("OfflinePlayer:" + 当时的角色名)` 生成，之后固定不变；与 `online-mode=false` 服务器算出来的一致。
- **改名只改用户名，UUID 保持原值**（见 §三·五）：
  - 服务器侧按 UUID 存的玩家数据（领地、经济、统计）不会因为改名而丢失；
  - 代价是改名后 UUID 不再等于新名字的离线 UUID，凡是「按名字重算 UUID」的外部逻辑都会对不上。
- 所以改名 = 改账号名 + 作废旧凭据；要让服务器侧数据跟着换身份，才需要另做「一整套迁移」。

这条约束能省掉的东西：`profiles` 表、角色切换、角色管理页、多角色配额、角色与账号的绑定关系。

## 三·五、改名（方案 A：服务器侧销卡 → 调我们，已实现）

- **改名卡已经在 `xcld` 的 `inventory` 里**（积分一起迁过来了）。两条入口：
  - 客户端：`POST /v1/points/rename`（Bearer），服务端自己销卡再改名，一步完成；
  - 官网 / 业务后端：在自己那边销卡后用共享密钥 `X-XCL-Internal` 调
    `POST /v1/internal/rename`（body：`{profileId | username, newName}`），`xcld` 只负责改名。
- `xcld` 侧行为：
  1. 校验名字 3–16 位 `[A-Za-z0-9_]`（**账号名就是玩家名，规则必须和 MC 一致**）；
  2. 改 `users.username`，**UUID 不动**；
  3. 作废该账号全部登录态：启动器 `sessions` + MC `ygg_tokens`；
  4. 同名重入幂等返回 `changed:false`（服务器侧失败重试时不会重复报错）。
- 密钥没配时接口返回 **404**（当作不存在），避免「忘配 = 谁都能改名」。
- 没做「踢在线玩家」：桥接只在建连时校验，改名后旧连接不会自己断。要踢得等服务器侧踢人指令，现阶段靠客户端下次重连自然生效。

## 四、主入口是 XCL 客户端

- 注册、登录、改密、皮肤上传、皮肤预览，**客户端都能做**。官网作为 SSO 客户端（见 §六·三）也能登录 / 注册 / 改密，但走的是同一套接口、同一份数据，不另存账号。
- **不做网页皮肤站**，不做网页注册页，不做网页上传页。
- **对外是两个地址、同一个进程**：`xclapi.xiaoxinhub.com`（8081）给启动器与 `/mcapi` 外置登录；`mcauth.xiaoxinhub.com`（8082）给 MC 外置登录机器接口（`/authserver/*`、`/sessionserver/*`、`/textures/*`）。两个隧道都指向这一个 `xcld`，账号、密码校验、限流、封禁只有一份。

皮肤上传复用客户端现成的 `SkinViewer3D` 做预览，提交走 `xcld` 的接口。

## 五、服务器官网：功能一个不下架，只换后端接口

官网（`mc.xiaoxinhub.com`）所有页面保留，**只把「账号相关」的接口改成调 `xcld`**：

| 官网功能 | 现在 | 以后 |
|---|---|---|
| 注册 / 登录 / 退出 | 自己的 D1 + `web_tokens` | 调 `xcld`（或由服务器后端代理） |
| 我的信息 / 修改密码 | 自己的 D1 | 调 `xcld` |
| 积分、签到、兑换、背包 | 自己的 D1 | **已迁 `xcld`**，走 `/v1/points/*` |
| 聊天、服务器申请、公告 | 自己的 D1 | **不动**，继续自己管 |
| 进服（网页版 MC） | 自己签 `mc_session` cookie | 改为走 `xcld` 的外置登录签票 |

服务器侧**仍然跑自己的后端**，不是只剩前端；只是「身份」这一块的实现换成了调我们。

**已定：官网直连 `xcld`**（服务器后端不代理）。官网只需把接口域名换成 `xclapi.xiaoxinhub.com`，跨域由 `xcld` 的白名单放行（`XCL_CORS_ORIGINS`，逗号分隔）。

## 六、MC 外置登录（已实现接口，见 `internal/api/yggdrasil.go`）

| 端点 | 用途 |
|---|---|
| `POST /authserver/authenticate` | 账号密码换令牌 |
| `POST /authserver/refresh` | 换新令牌 |
| `POST /authserver/validate` / `invalidate` / `signout` | 校验 / 作废 / 全量登出 |
| `GET /sessionserver/session/minecraft/profile/{uuid}` | 查角色（含皮肤属性） |
| `POST /sessionserver/session/minecraft/join` | 进服握手 |
| `GET /sessionserver/session/minecraft/hasJoined` | 服务端认领玩家 |
| `GET /` + `GET /minecraftservices/publickeys` | authlib-injector 发现 + 签名公钥 |
| `GET /textures/{前两位}/{hash}.png` | 皮肤/披风原图 |

服务器侧配置：`online-mode=false`，再用 authlib-injector 指向 **`https://xclapi.xiaoxinhub.com/mcapi`**（认证接口挂在 `/mcapi` 一层下，与启动器 `/v1/*` 分开）。`mcauth.xiaoxinhub.com` 也由同一进程提供机器接口（8082），两个地址都可用；官网旧的 `/skinapi` 已停用。

### 六·一、XCL 账号就是一个 MC 账号

登录了 XCL 账号，账号列表里就自动有一条「XCL 账号」，可以直接拿它启动 ——
不需要再单独添加第三方账号，也不需要启动器在本地存一份密码。

| 环节 | 做法 |
|---|---|
| 换令牌 | `POST /v1/auth/yggdrasil`（Bearer 会话）直接签一张 Yggdrasil accessToken，和密码登录签出来的是同一张表里的令牌 |
| 同步时机 | 联机登录 / 注册 / 续期 / 确认登录态之后各同步一次；打开账号页读列表前也同步一次（覆盖老版本升级上来的人） |
| 账号形态 | `kind = Authlib`，`server_url = …/mcapi`，没有邮箱与密码。判据只看地址 —— 手动填自家地址的账号和它合并成同一条 |
| 令牌过期 | `ensure_authlib_session` 先 refresh；refresh 不成就用会话重新签（不需要密码） |
| 登出 | 联机会话没了就把这条账号收掉；连同 `account_list` 的同步，登出后列表里自然消失 |

账号页「添加账号 → 第三方账号」里如果填的是自家地址（API 根、站点根、
`/authserver` 那层都认），不再走邮箱密码表单：关掉那个弹窗直接转去登录
XCL 账号；已经登录过的则直接同步出账号。

### 六·二、邮箱验证（注册与找回密码）

注册必须有邮箱并验证：没有邮箱的账号找不回密码，等于一次性账号。

| 端点 | 用途 |
|---|---|
| `POST /v1/auth/email/code` | 发验证码（`purpose` = `register` / `reset`），要过人机验证 |
| `POST /v1/auth/register` | 注册，字段 `username` / `password` / `email` / `emailCode` |
| `POST /v1/auth/password/forgot` | 同「发 reset 码」 |
| `POST /v1/auth/password/reset` | 邮箱 + 验证码 + 新密码，重置后作废全部登录态 |

- 码：6 位数字，10 分钟有效，一次一用，输错 5 次作废；库里只存 HMAC 哈希。
- 限流：同邮箱 60 秒冷却 / 每天 3 封；同 IP 每小时 5 封；全站每小时 20 封、每天 80 封。
- 发信走 Resend：`XCL_RESEND_KEY` / `XCL_RESEND_FROM` / `XCL_SITE_NAME`。**密钥缺失时注册直接拒绝**（503），不做「假装发出去了」的降级。
- 防枚举：发信接口不区分「邮箱是否注册」，回同一句话。
- 老账号：`email_verified_at = 0`，**登录与邮箱登录都不受影响**，只有找回密码会顺手把它标记为已验证。

**官网（mc.xiaoxinhub.com）不再自己发信**：`functions/lib/verify.ts` 只剩 Turnstile 校验，
验证码的生成 / 发送 / 校验全部走 xcld 的内部接口（同一套模板、同一套限流）：

| 内部端点 | 用途 |
|---|---|
| `POST /v1/internal/email/code` | 官网代发验证码（它先过自己的 Turnstile） |
| `POST /v1/internal/email/verify` | 校验并作废一条码（注册前先过这关） |
| `POST /v1/internal/password/reset` | 验码 + 改密一步到位 |
| `POST /v1/internal/register` | 代注册（官网表单直接建号） |
| `POST /v1/internal/password` | 改密，照旧必须验旧密码 |
| `POST /v1/internal/skin` / `/v1/internal/avatar` | 代传外观，按 `account` 定位人而不是 bearer |
| `POST /v1/internal/rename` | 销卡改名（见 §三·五） |
| `POST /v1/internal/user/ban` | 封禁 / 解封，可带到期时间；封禁即作废登录态与 MC 令牌 |
| `POST /v1/internal/user/role` | 改角色（`user` / `admin` / `superadmin`） |
| `POST /v1/internal/verify-token` | 验令牌，只回「这个人是谁」，聊天等内部功能用它鉴权 |

全部要 `X-XCL-Internal` 共享密钥；没配密钥时按「接口不存在」返回 404。

### 六·三、官网是 SSO 客户端，不是账号系统

官网（Pages Functions）不再签发自己的会话：

| 项 | 做法 |
|---|---|
| 登录 / 注册 / 改密 / 找回 | 全部调 xcld；`/api/login` 把 xcld 的令牌原样返回给前端（字段名仍叫 `accessToken`） |
| 每个请求的鉴权 | 边缘用 Ed25519 公钥**本地验签**（`XCL_SIGN_PUBKEY`），零回源；本地判不过才调一次 `/v1/internal/verify-token` 兜底 |
| 身份映射 | 令牌里是 xcld 的数字 user id；D1 `users` 加了 `xcl_uid` 列按邮箱对齐（30/30 已迁完） |
| 会话表 | `web_tokens` 进入过渡期：旧令牌仍可用，一周后删除 |

令牌布局是 97 字节定长二进制（版本 1 + user id u64 + session 16 字节 + exp u64 + 64 字节签名），
签名域前缀 `xcl-access-v1` + `0x00`；改了布局必须同时改 `functions/lib/xclToken.ts`。

### 六·四、积分、素材与联机房间也在 `xcld`

这三块原先记在官网的 D1 里，现在都成了 `xcld` 的表，官网页只是换接口：

| 面 | 表 / 目录 | 要点 |
|---|---|---|
| 积分与背包 | `point_accounts` / `point_ledger` / `inventory` | 签到、连签奖励、被动奖励（在线 / 时长）都在服务端结算；「每日一次」靠流水唯一索引兜底，不看时钟 |
| 素材库 | `textures` / `user_skins` / `user_capes` + `skins/` | 内容寻址，同一份图重复上传幂等；ID 是内容哈希，不是自增 |
| 换代币改名 | `POST /v1/points/rename` | 客户端销改名卡 → 改用户名，UUID 不动 |
| 联机房间 | `rooms` + `covers/` | 房号永久，房主下线只改 `online`；`net_secret` 加密后落库、密钥单独在 `room.key` |
| 游戏服统计 | `servers` / `player_stats` / `bridge_commands` | 插件直接打 `/v1/bridge/ingest`；排行榜只吐名字与数值 |

判据没有变：**这些是「这个人有什么」，不是「这个人和谁聊天」。** 聊天仍然留在服务器侧，
只通过 `/v1/internal/verify-token` 认人。

## 七、迁移范围

**账号（含角色名、皮肤文件）、积分与素材已经迁入 `xcld`。** 聊天、服务器申请、公告仍留在服务器侧原处。

- 源：`xcl.db` 的 `users`（已在悉尼），以及 `xinverse` D1 的 `users` / `user_skins` / `user_textures` / 积分与背包相关表。
- 密码：`xcld` 用的是 argon2id，同格式直接搬；来自 D1 的哈希若不是 argon2id，走「首次登录时改密」。
- 迁移完核对：账号数、每个角色的 UUID、皮肤文件数与 hash、积分余额与流水条数。

## 八、明确不做

- 多角色 / 角色切换 / 角色管理页
- 网页皮肤站、网页注册、网页上传
- 让桥接认识外部令牌（只认自家 Ed25519）
- 把聊天 / 服务器接入申请 / 公告搬进 `xcld`
