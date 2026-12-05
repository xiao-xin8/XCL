# xcld —— XCL 账号服务

一个 Go 二进制，三件事：

- **账号 HTTP**：注册、登录、续期、退出、改密、找回、外观与素材、积分、联机房间
- **MC 外置登录**：挂在 `/mcapi` 下的整套 Yggdrasil（authlib-injector 可直连）
- **TCP 桥接**：节点主入口（11010）。没有登录态，连接直接断，一个字节都不回

三者合在一个进程里不是图省事：桥接每条连接都要查「这个账号还在不在、被封了没有」，
分成两个服务就得反过来调 HTTP 或定时拉黑名单，既有延迟又会有「封了还能用一会儿」的窗口。
另外，启动器要用 XCL 账号直接进游戏，令牌签发和账号校验本来就在同一份数据上。

```
客户端 ──HTTPS──> Cloudflare ──> xcld :8081   （账号 / 外观 / 积分 / 房间，含 /mcapi 外置登录）
MC 客户端 ──HTTPS──> Cloudflare ──> xcld :8082 （同一进程，机器接口；由 --public-addr 决定是否监听）
客户端 ──TCP────> xcld :11010 ──> easytier core :11011  （联机主链路）
```

Cloudflare 只做 HTTP 那一层（TLS、WAF、隐藏源 IP）。**TCP 它包不了**——免费版不代理
任意端口，Spectrum 是按流量计费的付费产品，所以数据面必须自己守着。

## 接口

错误统一是 `{"code": "...", "message": "..."}`，前端按 `code` 分支，不要匹配文案。

- 公开：`bad_request` `bad_email` `bad_code` `username_taken` `email_taken`
  `bad_credentials` `banned` `unauthorized` `captcha_failed` `captcha_expired`
  `rate_limited` `mail_unavailable` `mail_failed` `not_found` `server_error`
- 外置登录是 Yggdrasil 自己的错误体：`{"error": "...", "errorMessage": "..."}`，
  `error` 的取值（如 `ForbiddenOperationException`）按协议固定，不能自己编。

### 账号

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/health` | 账号数、在线会话数、运行时长 |
| GET | `/v1/captcha` | 取人机验证方式与题目（Turnstile 时返回 siteKey） |
| POST | `/v1/auth/register` | 注册（需邮箱验证码），成功直接返回登录令牌 |
| POST | `/v1/auth/login` | 登录，用户名或邮箱都可以 |
| POST | `/v1/auth/refresh` | 续期（`Authorization: Bearer`），沿用同一会话 |
| POST | `/v1/auth/logout` | 退出登录，立刻作废这条会话 |
| GET | `/v1/auth/me` | 当前账号 |
| POST | `/v1/auth/password` | 改密（需登录 + 旧密码），作废其它会话与全部 MC 令牌 |
| POST | `/v1/auth/email/code` | 发验证码，`purpose` = `register` / `reset` |
| POST | `/v1/auth/password/forgot` | 等价于发一张 `reset` 码 |
| POST | `/v1/auth/password/reset` | 邮箱 + 验证码 + 新密码，重置后作废全部登录态 |
| POST | `/v1/auth/yggdrasil` | 用已登录会话换一张 MC 令牌（启动器把 XCL 账号当游戏账号用） |

### 外观与素材

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/account/appearance` | 当前账号的皮肤 / 披风 / 头像地址 |
| POST | `/v1/account/skin` | multipart：`file`、`type`(skin\|cape)、`model`(default\|slim)、`remove=1` 卸下 |
| POST | `/v1/account/avatar` | multipart：`file`（不按皮肤尺寸校验） |
| GET | `/v1/account/textures` | `?scope=mine\|public&type=skin\|cape` |
| POST | `/v1/account/textures` | multipart：`file`、`type`、`name`、`public`(0\|1)，ID 取内容哈希 |
| POST | `/v1/account/textures/equip` | `{id, model}`，穿自己的或公开素材 |
| GET | `/v1/account/skins` | 已购皮肤列表 |
| POST | `/v1/account/skins/own` | `{id}`，认领站点静态目录里的皮肤 |
| GET | `/v1/account/capes` | 已购披风列表 |
| POST | `/v1/account/capes/own` | `{id}` |
| GET | `/v1/account/server-stats` | 账号维度的游戏服统计（按 UUID 关联） |

### 积分 / 背包

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/points` | 余额、累计、签到天数、今日公开素材数、改名卡 |
| POST | `/v1/points/checkin` | 签到，连签满周期有额外奖励 |
| GET | `/v1/points/ledger` | 积分流水 |
| GET | `/v1/points/catalog` | 兑换目录（公开） |
| POST | `/v1/points/redeem` | `{item}` 兑换 |
| GET | `/v1/points/vault` | 背包；顺带 `LEFT JOIN bridge_commands` 给出 `ref_status`（发货到哪一步） |
| GET | `/v1/points/tasks` | 被动奖励结算（当日在线、累计时长） |
| GET | `/v1/points/delivery-servers` | 可发货的服务器 |
| POST | `/v1/points/send-item` | `{itemId, serverId}` 发道具进服 |
| POST | `/v1/points/rename` | `{profileId, newName}` 消耗改名卡改名 |

### 联机房间

房间是持久实体：房号永久、房主下线只改 `online`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/rooms` | 大厅列表，`?q=&page=&online=1`，每页 20 |
| GET | `/v1/rooms/mine` | 自己的房间 |
| POST | `/v1/rooms` | 建房（`name` / `description` / `private` / `password` / `gameVersion` / `loader` / `maxPlayers`） |
| GET | `/v1/rooms/{no}` | 房间详情 |
| GET | `/v1/rooms/{no}/wait` | 长轮询，房间 `revision` 变了就返回 |
| PATCH | `/v1/rooms/{no}` | 改设置；`rotate=true` 换组网密钥并强制下线 |
| DELETE | `/v1/rooms/{no}` | 删房 |
| POST | `/v1/rooms/{no}/join` | `{password}`，返回组网票据（netName / netSecret / hostIp / mcPort / node） |
| POST | `/v1/rooms/{no}/host` | 房主开房用的组网身份，随时可开 |
| POST | `/v1/rooms/{no}/session` | 上报本场会话（sessionId / startedAt / hostIp / mcPort / node / players） |
| DELETE | `/v1/rooms/{no}/session` | 结束会话 |
| PUT | `/v1/rooms/{no}/cover` | 上传封面 |
| GET | `/v1/rooms/{no}/cover` | 取封面 |

### 游戏服

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/bridge/ingest` | 插件上报玩家数据与指令结果（`secret` + `server` + `players` + `commandResults`） |
| GET | `/v1/servers/{serverId}/leaderboard` | 公开榜单，`?type=playtime\|kills\|distance&limit=10`（上限 50） |

榜单只吐「玩家名 + 数值」，不返回 uuid / IP / 坐标 / 背包。

### MC 外置登录（`/mcapi`）

全部挂在 `/mcapi` 一层下面，不占根路径。根路径是 authlib-injector 的发现入口，必须存在。

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/mcapi/` | 发现入口（serverName、skinDomains、签名公钥） |
| GET | `/mcapi/minecraftservices/publickeys` | 属性签名公钥 |
| GET | `/mcapi/textures/{前两位}/{hash}.png` | 皮肤 / 披风原图，内容寻址、长缓存 |
| POST | `/mcapi/authserver/authenticate` | 账号密码换令牌 |
| POST | `/mcapi/authserver/refresh` | 换新令牌 |
| POST | `/mcapi/authserver/validate` / `invalidate` / `signout` | 校验 / 作废 / 全量登出 |
| GET | `/mcapi/sessionserver/session/minecraft/profile/{uuid}` | 查角色（含皮肤属性） |
| POST | `/mcapi/sessionserver/session/minecraft/join` | 进服握手 |
| GET | `/mcapi/sessionserver/session/minecraft/hasJoined` | 服务端认领玩家 |

服务器侧配置 `online-mode=false`，再用 authlib-injector 指向
`https://<账号域名>/mcapi`。`mcauth` 那个地址由同一进程的第二个监听（`--public-addr`）提供，
两个地址都能用。

### 后台与内部接口

后台接口用 Bearer 令牌 + 角色（`user` / `admin` / `superadmin`）：

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/v1/admin/textures` | 素材管理，`?page=&pageSize=` |
| POST | `/v1/admin/textures/delete` | `{id}` 删除素材 |

内部接口只给服务器侧（官网后端）调，统一要求请求头 `X-XCL-Internal`。
**没配 `XCL_INTERNAL_SECRET` 时整个内部接口按「不存在」返回 404**，不做「忘配 = 谁都能调」。

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/internal/register` | 代注册 |
| POST | `/v1/internal/email/code` | 代发验证码（官网先过自己的 Turnstile） |
| POST | `/v1/internal/email/verify` | 校验并作废一条码 |
| POST | `/v1/internal/password/reset` | 验码 + 改密一步到位 |
| POST | `/v1/internal/password` | 改密（验旧密码） |
| POST | `/v1/internal/rename` | `{profileId \| username, newName}`，改用户名，UUID 不动 |
| POST | `/v1/internal/user/ban` | `{account, banned, reason, until}`，封禁即作废登录态与 MC 令牌 |
| POST | `/v1/internal/user/role` | `{account, role}` |
| POST | `/v1/internal/skin` / `/v1/internal/avatar` | 代传外观（multipart，按 `account` 定位人） |
| POST | `/v1/internal/verify-token` | 验令牌，只回「这个人是谁」 |

## 客户端要实现的协议

### 注册

注册**必须有邮箱并验证**：没有邮箱的账号找不回密码，等于一次性账号。

```jsonc
// 1) POST /v1/auth/email/code
{ "email": "a@b.com", "purpose": "register",
  "captcha": { "provider": "pow", "challenge": "...", "nonce": "..." } }

// 2) POST /v1/auth/register
{
  "username": "xiaoxin",        // 3~16 位，仅字母 / 数字 / 下划线
  "password": "password123",    // 8~128 位
  "email": "a@b.com",
  "emailCode": "123456",        // 6 位，10 分钟有效，一次一用
  "deviceName": "DESKTOP-XXX",  // 可选，只用于认出登录设备
  "captcha": { "provider": "pow", "challenge": "...", "nonce": "..." }
}
```

返回（注册和登录同构）：

```jsonc
{ "token": "...", "expiresAt": 1796110667,
  "bridge": "bridge.example.com:11010",   // 客户端该去连哪个地址
  "user": { "id": 1, "uuid": "…32 位…", "username": "xiaoxin", "email": "a@b.com",
            "createdAt": 1793518667, "lastLoginAt": 1793518667 } }
```

`bridge` 是**桥接地址**（服务端通过 `XCL_BRIDGE_ADVERTISE` 配置）。必须由服务端下发，
不能由客户端拿账号域名加个端口去猜 —— 账号接口走 Cloudflare，桥接走裸 TCP，
两者解析到的 IP 根本不是一个。

令牌有效期 30 天，剩 7 天时调 `/v1/auth/refresh` 静默续期。

### 登录

`POST /v1/auth/login`：`{ "username", "password", "deviceName" }`。
`username` 那栏填邮箱也可以（老账号按邮箱迁过来的仍要能进）。

### 邮箱验证码

- 码：6 位数字，10 分钟有效，一次一用，输错 5 次作废；库里只存 HMAC 哈希。
- 限流：同邮箱 60 秒冷却 / 每天 3 封；同 IP 每小时 5 封；全站每小时 20 封、每天 80 封。
- 防枚举：发信接口不区分「邮箱是否注册」，回同一句话。
- 发信走 Resend：`XCL_RESEND_KEY` / `XCL_RESEND_FROM` / `XCL_SITE_NAME`。
  **密钥缺失时注册直接 503（`mail_unavailable`）**，不做「假装发出去了」的降级。
- 老账号：`email_verified_at = 0`，登录与邮箱登录都不受影响，只有找回密码会顺手标为已验证。

### 人机验证（PoW 档）

`GET /v1/captcha` 会给 `challenge` 和 `difficulty`（当前 20）。客户端从 0 开始递增计数器：

```
nonce = 计数器按大端序编成 8 字节，再转小写 hex        // 0000000000000000, 0000000000000001, ...
命中条件 = sha256(challenge + "|" + nonce) 的前 difficulty 位全为 0
```

20 bit 大约一百万次 sha256，普通机器 0.3~1 秒。用多线程可以更快，算法本身不用变。
服务端的参考实现在 `internal/captcha/captcha.go` 的 `Solve`。

挑战 5 分钟过期、只能用一次；过期或重放会返回 `captcha_expired`，重新取题即可。

配了 `XCL_TURNSTILE_SECRET` 时服务端优先要 Turnstile token；**只有 Cloudflare 没应答**
才允许降级到 PoW，「token 不对」不会放行。客户端目前只实现了 PoW，服务端一旦开了
Turnstile，注册会直接失败 —— 要么保持 PoW，要么先补客户端的 Turnstile 步骤。

### 连节点

TCP 连上 `节点:11010`，**先发一帧**：

```
magic  "XCL1"   4 字节
长度   令牌文本长度（大端 u16）
载荷   令牌（base64url 文本，130 字符 = 97 字节原始令牌）
```

- 通过 → 服务端回 1 个字节 `0x00`，之后就是 easytier 的裸 TCP 隧道
- 不通过 → **服务端直接关连接，一个字节都不回**

客户端本地要做一个 TCP 代理：easytier 连本地代理 → 代理连桥接、发帧、等 `0x00`、
再开始双向转发。注意 `--use-smoltcp` **连不了 127.0.0.1**（`code 10049`），
所以本地代理必须绑「能出网那块网卡的 IP」，不能绑回环。

### 用 XCL 账号当游戏账号

登录 XCL 账号后调 `POST /v1/auth/yggdrasil`（Bearer，不需要密码），返回
`{ accessToken, clientToken, availableProfiles, selectedProfile }`，和
`/mcapi/authserver/authenticate` 签出来的是同一张表里的令牌。启动器本地因此
不需要存密码：丢的只是「拿令牌的权利」，联机会话过期后重新登录即可再换。

## 数据与文件

数据目录由 `--dir` 指定（生产 `/var/lib/xcld`）：

| 路径 | 内容 |
|---|---|
| `xcl.db` | SQLite：users / sessions / ygg_tokens / email_codes / email_sends / textures / user_skins / user_capes / point_accounts / point_ledger / inventory / servers / player_stats / bridge_commands / rooms |
| `cooling.json` | 熔断冷却标记（写它之后进程退出，由 timer 负责拉起） |
| `room.key` | 房间 `net_secret` 的加密密钥，0600，与库分开存放 |
| `skins/` | 皮肤 / 披风原图，内容寻址 `<前两位>/<sha256>.png` |
| `covers/` | 房间封面，按房号命名 |

## 部署

### 一次性清单

- **机器**：Debian / Ubuntu，x86_64。1 vCPU / 1 GB 起就够（实测 2 GB 跑得富余，
  只有信令时 RSS 约 50 MB）。
- **依赖**：easytier core 必须先起来，并且**只监听 `127.0.0.1:11011`、只开 TCP**
  （`-l tcp://127.0.0.1:11011`）。11010 是 xcld 的地盘。
- **端口**：`11010/tcp` 对外，**云侧安全组和主机侧防火墙都要放行**，少一处就是连不上；
  HTTP 只监听回环，不对外。
- **两个对外入口**：账号接口走隧道 / CDN（橙云，HTTPS），桥接走**灰云域名**（DNS only）。

### 安装

```bash
./deploy/install.sh root@<服务器地址> [HTTP 端口，默认 8080]
```

脚本会交叉编译（纯 Go，无 CGO）、装到 `/opt/xcld`、建系统账号 `xcld`、
首次安装时生成密钥写到 `/etc/xcld/xcld.env`、装 systemd 服务并启动。

**端口别想当然用 8080** —— 面板、语音、反代都爱占它，撞上就换一个（比如 8081）。
端口是参数，脚本会同时改 unit 和自检地址；但 **`cloudflared` 的 ingress 不会自动改**，
换端口后要去面板同步，否则域名还打在旧端口上。

**外置登录的第二个口**（如 `mcauth` 指向 8082）靠 `--public-addr` / `XCL_PUBLIC_ADDR` 打开，
同时在 `XCL_YGG_BASE_URL` 填它的对外地址；不填就按请求头推。

**公钥要写进客户端**（`grep XCL_SIGN_PUBKEY /etc/xcld/xcld.env`）。

### 桥接地址为什么给域名，而不是 IP

桥接地址由服务端下发（`XCL_BRIDGE_ADVERTISE`），客户端拿到就一直用它。两种写法：

| 写法 | 换机器时 |
|---|---|
| 裸 IP `1.2.3.4:11010` | 客户端地址是**构建期注入**的，必须重新打包 + 强制升级；老客户端还会连到旧机器 |
| 灰云域名 `bridge.example.com:11010` | **只改一条 A 记录**，客户端一个字节都不用动 |

所以生产上用域名。三条硬要求：

1. **必须灰云（DNS only）**，橙云会把 11010 指向 CDN 边缘节点，永远连不上；
2. **不要给这个子域加 AAAA**。客户端解析只取第一条结果（`lookup_host` 的
   `next()`），有 IPv6 先返回就会试着连一个封着的端口；
3. TTL 别给太长，换机器时等待时间就是 TTL。

### 换机器 / 迁移

换机器**不是重装一遍**那么简单，有两样东西必须原样搬过去，其余都可重来：

```bash
# 1. 旧机上留一份密钥和数据库（数据库先停服务，或者用 sqlite3 .backup 保一致）
scp old:/etc/xcld/xcld.env    new:/tmp/xcld.env.import
scp old:/var/lib/xcld/xcl.db  new:/tmp/xcl.db.import

# 2. 在新机上装（脚本见到这两个文件就导入，不会重新生成密钥）
./deploy/install.sh root@<新服务器> 8081

# 3. 改桥接对外地址，重启
ssh root@<新服务器> 'sed -i "s#^XCL_BRIDGE_ADVERTISE=.*#XCL_BRIDGE_ADVERTISE=bridge.example.com:11010#" /etc/xcld/xcld.env && systemctl restart xcld'

# 4. DNS 换 A 记录（灰云），等生效
```

- **密钥必须搬**：客户端内置的是公钥，换了密钥等于所有人「令牌无效」。
- **数据库要搬**：`sessions` / `ygg_tokens` 是「封号 / 改密码能立刻作废」的唯一依据，
  丢了还能登录，但旧令牌就跟没有记录一样飘着。皮肤与封面目录（`skins/`、`covers/`）
  也要一起搬，否则库里有记录、图却 404。
- **旧机上仍需 `easytier core` 在 `127.0.0.1:11011`** 等着，否则桥接连上了没人接。
- 新机就位后**建议先双跑一段时间**再停旧机：老客户端本地存的还是旧 IP，
  要等它续期（令牌剩 7 天时）才会换成新地址。

### 验证（换机后逐条过一遍）

```bash
curl -fsS http://127.0.0.1:8081/v1/health          # 账号数、在线会话数
curl -fsS https://api.example.com/v1/captcha       # 隧道通了才有
nc -w 3 <新机> 11010 </dev/null                    # 带垃圾令牌应被零字节关闭
ss -lntup | grep 11010                             # 只有 xcld 在听，且没有 udp
```

再在客户端真开一次房：`peer list` 里应该看到共享节点、`cost=p2p`。

## 配置

命令行参数与环境变量一一对应；环境变量是参数的默认值（`--max-per-ip 128` 等价于
`XCL_MAX_PER_IP=128`）。

### 密钥与地址

| 变量 | 说明 |
|---|---|
| `XCL_SIGN_KEY` | 32 字节 seed 或 64 字节私钥的 hex，签发登录令牌与 MC 令牌 |
| `XCL_SIGN_PUBKEY` | 对应公钥。**只由 `keygen` 打印、给客户端内置**，服务端不读 |
| `XCL_POW_SEED` | 32 字节 hex，签人机验证挑战，同时当验证码哈希的盐 |
| `XCL_PUBLIC_ADDR` | 第二个 HTTP 监听地址（如 `127.0.0.1:8082`），给外置登录用；空表示不启 |
| `XCL_YGG_BASE_URL` | 外置登录的对外根地址（如 `https://mcauth.example.com`），空则按请求头推 |
| `XCL_BRIDGE_ADVERTISE` | 下发给客户端的桥接地址，形如 `bridge.example.com:11010`。**挂 CDN 时必填** |
| `XCL_INTERNAL_SECRET` | 服务器侧调内部接口的共享密钥；空 = 内部接口全部 404 |
| `XCL_BRIDGE_SECRET` | 官方服插件上报的全局密钥（第三方服用各自的 `secret_hash`） |
| `XCL_CORS_ORIGINS` | 允许跨域直连的来源，逗号分隔（官网直连时必填，不用 `*`） |

### 人机验证与邮件

| 变量 | 说明 |
|---|---|
| `XCL_TURNSTILE_SECRET` | 配了就用 Cloudflare Turnstile，留空则用 PoW |
| `XCL_TURNSTILE_SITEKEY` | 上面那个对应的 sitekey，下发给客户端 |
| `XCL_RESEND_KEY` | Resend 发信密钥；空则注册与找回直接 503 |
| `XCL_RESEND_FROM` | 发信人地址 |
| `XCL_SITE_NAME` | 邮件模板里的站点名 |

### 桥接风控

| 变量 / 参数 | 默认 | 说明 |
|---|---|---|
| `XCL_MAX_PER_IP` / `--max-per-ip` | 64 | 同一 IP 的桥接并发连接数 |
| `XCL_MAX_PER_DEVICE` / `--max-per-device` | 8 | 同一账号的桥接并发连接数 |
| `XCL_DEVICE_RATE` / `--device-rate` | 2000 | 同一账号在建连窗口内的次数上限 |
| `XCL_IP_RATE` / `--ip-rate` | 20000 | 同一 IP 在建连窗口内的次数上限 |
| `XCL_RATE_WINDOW` / `--rate-window` | `10m` | 建连速率窗口 |
| `XCL_BAD_TOKEN_LIMIT` / `--bad-token-limit` | 20 | 同一 IP 每分钟坏令牌次数，超过即临时拉黑 |
| `XCL_BAD_TOKEN_BAN` / `--bad-token-ban` | `10m` | 拉黑时长 |
| `XCL_TOKEN_CACHE` / `--token-cache` | `60s` | 令牌校验结果缓存，`0` 表示每次查库 |

### 注册 / 会话 / 熔断

| 变量 / 参数 | 默认 | 说明 |
|---|---|---|
| `XCL_REGISTER_PER_DAY` / `--register-per-day` | 300 | 全站每天注册上限（UTC+8 自然日，落库计数） |
| `XCL_MAX_SESSIONS` / `--max-sessions` | 3 | 单账号活跃登录态上限，超出顶掉最旧 |
| `XCL_ACCEPT_RATE` / `--accept-rate` | 500 | 每秒建连数上限，持续超过即熔断 |
| `XCL_MEM_LIMIT_MB` / `--mem-limit-mb` | 1536 | 进程内存上限，超过即停服 |
| `XCL_FD_RATIO` / `--fd-ratio` | 0.8 | 文件句柄使用比例上限，超过即停服 |
| `XCL_LIMIT_DISABLE` / `--limit-off` | false | 关掉频率限制与熔断（排障用，慎用）；**注册日上限不受影响** |

HTTP 侧还有几条写死在代码里，没有开关：每 IP 每小时注册 10 次、每分钟登录 10 次、
同一用户名每分钟登录 5 次。

其他参数：`--dir`（数据目录，默认 `./data`）、`--addr`（HTTP 监听，默认
`127.0.0.1:8080`）、`--bridge`（TCP 桥接，默认 `0.0.0.0:11010`，给 `""` 可关）、
`--upstream`（easytier core，默认 `127.0.0.1:11011`）、`--ttl`（登录态有效期，默认 `720h`）、
`--trust-forwarded`（信任 `CF-Connecting-IP` / `X-Forwarded-For`，**只在前置是可信反代时开**）。

## 风控（被刷的时候会发生什么）

分四层，各管各的，混在一起做的话被攻击时会先误杀真实玩家。

### 第一层：Cloudflare

账号接口挂在 CF 后面，HTTP 层的洪水、TLS 握手、DDoS 清洗都归它。源站只听回环，
外面进不来。**这一层我们不做任何事** —— 自己再写一套 HTTP 限流既挡不住洪水，
又会在 CF 误判时给玩家添堵。

### 第二层：桥接门卫（应用层）

`11010` 是裸 TCP，CF 包不了，只能自己守。检查顺序就是成本顺序，贵的排在便宜后面：

```
黑名单 → IP 速率 → IP 并发 → 校验令牌（可能查库）→ 账号速率 → 账号并发 → 转发
```

原则只有一条：**不通过就一个字节都不回**。不是 403、不是 RST、不是错误页，
就是静默关闭。对方连「这个端口后面是什么」都问不出来。

- 坏令牌刷够 20 次/分钟 → 该 IP 拉黑 10 分钟（否则扫描器可以无限重试，零成本）
- 令牌校验结果缓存 60 秒 → 封号最多延迟一分钟生效。这是**刻意的取舍**：
  不缓存的话，一次洪水就能把 SQLite 打满，那时候不是「封得快」，是全都连不上
- 熔断只拒绝新连接，**已经在玩的人不会被踢**

### 第三层：熔断（保命）

| 档位 | 触发条件 | 动作 |
|---|---|---|
| 只停联机 | 每秒建连数持续 10 秒超过 `XCL_ACCEPT_RATE` | 关掉 11010 监听，HTTP 继续（玩家还能登录、看到维护提示）；流量下来后每 30 秒试探恢复 |
| 整个停服 | 内存超限 / 句柄用到 80% | 写 `cooling.json` 后 `exit 75` |

整个停服时端口无人监听，内核直接回 RST，**用户态零开销** —— 这是面对洪水唯一
有效的动作。systemd 因为 `RestartPreventExitStatus=75` 不会把它拉起来（被攻击时
立刻重启等于白给，CPU 全花在冷启动上），改由 `xcld-recover.timer` 每 2 分钟检查
冷却时间，到点再启动。

冷却时间按连续触发次数翻倍：5 → 10 → 20 → 40 分钟封顶。稳定跑满 10 分钟自动清零。

### 第四层（可选）：内核

`deploy/nftables-xcl.conf` 在 Go 之前就把超速的新连接丢掉。应用层再快也要先建
半连接、走一次 `accept`；只有内核能做到「包还没进进程就被丢」。

```bash
nft -f deploy/nftables-xcl.conf     # 应用
nft delete table inet xcl_guard     # 撤销
```

**不自动安装**，因为它可能和你已有的防火墙规则冲突，需要人工确认。

### 挂 Cloudflare

**① 桥接不能走 CF。** 免费版只代理 HTTP/HTTPS，任意 TCP 端口要 Spectrum（付费）。
所以 DNS 要拆成两条：

```
api.example.com     A    <源站 IP>   橙云（Proxied）      → 反代到 :8081
mcauth.example.com  A    <源站 IP>   橙云（Proxied）      → 反代到 :8082
bridge.example.com  A    <源站 IP>   灰云（DNS only）     → 直连 :11010
```

然后 `XCL_BRIDGE_ADVERTISE=bridge.example.com:11010`。

**② 必须开 `--trust-forwarded`。** 走 CF 之后源站看到的来源 IP 全是 CF 的边缘节点，
不开这个参数，限流会把所有人当成同一个人 —— 一个人注册太快，全网都被拒。
开了之后从 `CF-Connecting-IP` 取真实 IP（只在前置确实是可信反代时才开，否则 IP 可伪造）。

## 运维

```bash
xcld user list                     # 账号列表（含封禁原因、最近登录）
xcld user ban <用户名> --reason 开挂
xcld user unban <用户名>
xcld user passwd <用户名>          # 不给 --password 就随机生成并打印
journalctl -u xcld -f
```

封号和改密码都会**同时作废该账号的全部登录态**（启动器会话 + MC 令牌），
不存在「封了还能玩到令牌过期」。

## 安全边界（老实说）

挡得住：知道节点 IP 就起 easytier 上来扫网的人、爆破房间密码的脚本、批量注册的机器人。

挡不住：
- 有心人注册一个真账号然后乱来 —— 但那是可追溯、可封的，这正是要做账号系统而不是
  「设备令牌」的原因；
- 抓包拿到令牌的人：令牌是 bearer 凭据，TCP 那一层没有 TLS。要根治得给桥接加 TLS，
  代价是客户端要多一套证书逻辑，目前判断不值得。

**为什么注册要邮箱**：找回密码必须有一条不依赖「当前还能登录」的通道，否则忘了密码
就是账号死亡、只能找管理员。代价是要配发信服务、处理退信与配额，所以给发信单独做了
四道限流（见上文），并且密钥缺失时明确拒绝注册，而不是假装发出去。

**为什么注册要人机验证**：没有它，一个脚本可以在几分钟内把用户名占满。
PoW 是默认档：客户端是 WebView2，Turnstile 有可能被判成异常环境，国内网络访问
`challenges.cloudflare.com` 也不一定通。要切 Turnstile 得先把客户端那一步补上。

## 开发

```bash
go test ./...
go run ./cmd/xcld keygen                 # 生成密钥
XCL_SIGN_KEY=... XCL_POW_SEED=... \
  go run ./cmd/xcld serve --dir ./data --addr 127.0.0.1:8080
```

本地调试时 `--bridge` 给空字符串可以只起 HTTP，不占 11010。

### 压测门卫

限流阈值没法在线上试 —— 一试就是全站玩家陪你。所以有一个本机敲门工具：

```bash
go run ./cmd/xcl-loadtest -addr 127.0.0.1:11010 -n 300 -conc 20
```

它验证三件事：正常量级能过、超限被**静默丢弃**（零字节）、坏令牌刷够次数后
整个 IP 被拉黑。默认塞垃圾令牌，用来测拒绝路径；换 `-token` 成真令牌可以测放行。

`limit` 和 `guard` 两个包是纯函数（时间靠参数注入），不依赖网络，跑 `go test ./...`
就能覆盖全部分支 —— 这是「短期测不了」的主要解法。

## 代码结构

```
cmd/xcld            入口：serve / keygen / user
internal/api        HTTP 路由与各业务处理器（账号、外观、素材、积分、房间、桥接上报、
                    外置登录、后台、内部接口）
internal/auth       令牌（Ed25519 定长 97 字节）、密码（argon2id）、输入校验
internal/bridge     TCP 门卫：首帧验令牌 → 转发 easytier core
internal/store      SQLite：建表、迁移、各表读写
internal/limit      通用滑动窗口限流（可按 key 分桶）
internal/guard      熔断采样与判定（纯函数）
internal/captcha    PoW 与 Turnstile
internal/mail       Resend 发信与模板
internal/texture    皮肤 / 披风存储与校验
internal/secure     房间密钥的本地加密
```
