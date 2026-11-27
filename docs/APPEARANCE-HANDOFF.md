# 外观管理（皮肤 / 披风）实现说明

> 状态快照：2026-11-25。只讲「账号页 → 外观管理」这一块的实现现状与踩坑；
> 改这里之前先按本文的约束来，不要另起一套。账号系统的整体边界见 `ACCOUNT-DESIGN.md`。

---

## 一、当前状态

外观管理页（`AppearanceSection`）主体已完成，近几轮在打磨交互与性能。

**验证状态**：前端 `tsc --noEmit` 通过、后端 `cargo check -p xcl-desktop` 通过、Go 服务端已编译部署上线。

功能清单：
- 左侧独立 3D 预览卡 + 右侧「皮肤 / 披风」双 Tab +「我的 / 商店」双层内容。
- 皮肤、披风**各自独立选中**（预览跨 Tab 保持），点「应用」才真正换上。
- 支持：上传（原图直传，不压缩）、复位（卸下回默认）、站点静态素材（预设 + 我添加的）。
- 商店里可**添加**（`POST /v1/account/{skins|capes}/own`）：只是把这个 id 记进自己的库，
  之后出现在「我的」里，不是「穿上」。已加入的卡片置灰、不可选。
- 缩略图：单例 3D 渲染 + 内存缓存 + 按需渲染（IntersectionObserver）+ 磁盘缓存。

---

## 二、数据流与接口

### 前端一次并行拉 6 个命令（`AppearanceSection.reload`）

| 命令 | 作用 |
|------|------|
| `connect_account_textures {kind, scope:"mine"}` | 我上传的皮肤/披风 |
| `connect_account_textures {kind, scope:"public"}` | 公开素材（商店用） |
| `connect_account_owned {kind}` | 我添加的预设 id 列表 |

外加前端 `loadPresets(kind)` 拉站点 `skins/{presets|capes}/index.json`（静态素材清单）。

### 「我添加的」id 分流（关键，别改错）

`user_skins` / `user_capes` 表里混着**两种 id**：

1. 站点预设名（`8a87d06f39a53482`、`Cute`、`胡桃`…）→ 图片走
   `mc.xiaoxinhub.com/skins/presets/{id}.png`（皮肤）/ `skins/capes/{id}.png`（披风）；
2. 素材库 id（`s_xxx` / `c_xxx`，即 `textures` 表里的 type 前缀 + hash）→ 图片走
   xcld `/mcapi/textures/{hash前2}/{hash}.png`。

分流逻辑在 `ownedItems()`：先查「素材库 id→url」map，命中用 xcld url，否则拼预设 url。
**与官网 `texUrl()` 一致，不要简化成「全部拼预设路径」。**

### 站点根

写死在 `apps/desktop/src/lib/presets.ts` 的 `SITE_BASE = "https://mc.xiaoxinhub.com"`，
注释标明「以后换环境收口到 bake 配置」。

---

## 三、Rust / Go 端改动记录

### Rust（`crates/xcl-service/src/connect_account.rs` + Tauri 命令）
本轮新增/改动：
- `apply_texture_url(state, url, kind, model)`：按 URL 设置（站点静态素材没有素材 id）。
- `remove_texture(state, kind)`：卸下（复位），走 `/v1/account/skin` 的 `remove=1`。
- `upload_avatar_bytes` / `upload_texture_bytes`：字节版上传（前端 canvas 压缩头像后传）。
- 修过的编译错误：`multipart_body(_, Some(&data))` → `Some(data.as_slice())`（Option 内不做 deref coercion）。

### 缩略图磁盘缓存（`crates/xcl-service/src/thumb_cache.rs`）

- `get_many / put_many`：批量读 `url → dataURL`、批量写 `dataURL → PNG`；文件名带
  `kind`/`size`/`版本号`，参数一改旧文件自然失效。
- 单张 < 1 MB、只认 PNG 魔数；写盘先 `.part` 再 rename，半张图不会被当成命中。
- 目录 `PathLayout::skin_thumb_dir()` = `<cache>/skin/thumb`。
- Tauri 命令 `thumb_cache_get` / `thumb_cache_put`（`spawn_blocking`，别占 async 线程）。

### Go（`server/internal/`，已部署到 AWS 悉尼）
本轮关键修复：
- **`TexturesByUser` 之前不按 kind 过滤**，导致「我的披风」混入皮肤。已改成
  `TexturesByUser(userID, kind)`，SQL 加 `AND type = ?`。
- 静态纹理 `handleYggTexture` 加 `Access-Control-Allow-Origin: *`（皮肤图直连跨域）。

---

## 四、交互细节（容易踩坑）

1. **皮肤 / 披风是独立维度**：`selectedSkin` / `selectedCape` 分开存，切换 Tab 不清空。
   「退出预览」的叉**两个维度一起清** —— 曾经只清当前 Tab，于是在皮肤 Tab 点它等于
   什么都没发生（清的是本来就没选的那一边），看着就是「按钮没反应」。
2. **预览角色身体永远要有**：`previewSkin` 兜底 `steveUrl`（`public/skins/steve.png`），
   否则披风 Tab 下 skinview3d 没皮肤会人物消失。
3. **披风缩略图**：`getCapeThumb` = 默认 Steve 皮肤 + `loadCape` + 转背面，
   **不能把披风图当皮肤 load**（踩过，会糊成一团）。
4. **缓存同步命中**：`getSkinThumbSync` / `getCapeThumbSync` 给缩略图挂载首帧用，
   命中秒出，消除切 Tab 的「转圈闪一下」。
5. **入场动画**：卡片掉落用 `playEnter`，`playedKey` ref（`view:kind`）去重，避免首载重复播。
6. **淡入动画**：曾给缩略图单独淡入，会和 `playEnter` 的 `clearAnimations` 打架导致闪烁，
   **已移除**。当前只有卡片「掉入」动画，无单独淡入。
7. **悬停提示**：全用 MUI `<Tooltip>`（主题色变量），不用浏览器原生 `title=`。
   主题色在 `theme.ts` 的 `MuiTooltip.styleOverrides` 统一设（`brand.main` 底 + `brand.contrast` 字）。
8. **工具条随视图变**：「我的」= 商店入口 / 上传 / 复位 / 应用；「商店」= 返回 / 添加。
   添加只对当前 Tab 的选中项生效，加完清掉选中并就地插进「我的」（不重拉列表）。
   Tab 条外层容器宽 `min(100%, 720px)`、内部 `flex: 1` 占满，窗口窄了跟着缩；
   多出来的空白由弹性块吃掉，右侧按钮始终贴边。右侧按钮用 `ResizeObserver` 量工具条宽度自适应 ——
   够宽（我的 ≥560 / 商店 ≥430）显示「图标 + 文字」，窄了只剩图标（悬停给提示）。
9. **切预览不许干等**：点选后立刻 `loadSources([url])`；源图没到之前预览保持上一件，
   上面盖一层淡底 + `<Loading />`（`pointerEvents: none`，不能挡住「退出预览」的叉）。
10. **披风和皮肤分开加载**（`SkinViewer3D`）：`loadCape` 在 effect 里**先同步落定**，
   再异步 `loadSkin`。以前挂在 `loadSkin().then` 里，皮肤那张图一旦失败整条链就断，
   披风永远摘不掉 —— 症状是「点了退出预览，披风还挂在身上」。

---

## 五、性能

- 缩略图 `SIZE = 192`、pixelRatio 默认（match-device）——**清晰度不能降**（口径已定）。
- 缩略图单例 viewer + 串行队列 + `toBlob` 异步编码（不卡主线程）。
- **慢的从来不是渲染，是取图**：一张 192px 小人十几毫秒，但每张都去远端拉一次，
  实测单张 TTFB 1~3.7 秒（站点 `Cache-Control: max-age=300` 只有 5 分钟）。
  所以 `lib/skinThumb.ts` 把两件事拆开：
  1. **取图交给后端批量做**（`texture_sources_get`，并发 8 + 磁盘缓存，见下条）；
  2. **渲染仍串行**（只有一个 WebGL 上下文），但轮到它时图已在内存解码好，只剩「画 + 编码」。
- ⚠️ **只有 http(s) 能走后端取图**：内置 Steve（`/skins/steve.png`）和 `data:` 是前端的本地
  资源，塞给 Rust 它只会当相对路径去 GET，必然失败 —— 披风缩略图曾经因此**整片退化成原图
  平铺**（因为披风缩略图必须先加载内置 Steve 打底）。判据统一走 `skinSource.isRemoteUrl()`。
- **源图也走缓存**（`texture_source.rs` + `lib/skinSource.ts`）：预览和缩略图都不再由
  WebView 直接出网。`texture_sources_get` 批量取图，命中 `<cache>/skin/blob/{sha1}.png`
  （和账号皮肤共用一套）直接读盘，缺的并发 8 拉回来，回 dataURL；前端优先拿 dataURL 喂
  viewer，切换是即时的。选中项还没取到时不把远端 URL 塞给 viewer（那又要等 1~3 秒），
  保持上一件 + 预览卡盖一层 `<Loading />`，别让人以为点坏了。
- **成品落磁盘**：`<cache>/skin/thumb/{kind}-{size}-v1-{sha1(url)}.png`，前端批量读
  （`thumb_cache_get` / `thumb_cache_put`）。打开外观页时先 `preloadThumbs` 再 `setState`，
  命中就挂载首帧同步出图，**连源图都不下载**。落盘不单独压图片。
- 缓存目录挂在 `skin_cache_dir()` 下，所以设置页「皮肤」缓存的体积统计与清理自动带上；
  清完还要调 `forgetThumbCache()` 丢内存那份，否则盘删了界面还是旧图。
- 主预览：pixelRatio match-device + `WalkingAnimation` + autoRotate（**不阉割**）。
- `Multiple instances of Three.js` warning 仍在（skinview3d 的 three 0.156 vs 直引 three 0.187 双版本），
  **已定不动版本、只加限制**，暂未根治。

---

## 六、WebGL / 缓存已知坑

1. 皮肤图现在由后端取（`texture_sources_get`），前端拿 dataURL，**已经不依赖跨域头**了。
   注意只有 http(s) 能走后端，本地资源要自己用 `<img>` 解（见§五那条警告）。
2. 报 CORS「No 'Access-Control-Allow-Origin'」→ 先清浏览器缓存（旧响应 `immutable` 缓存一年）。
3. framebuffer 0 尺寸报错：`SkinViewer3D` ResizeObserver 已加 `>0` 判断；缩略图 viewer 有 `webglcontextlost` 重建。
4. 缩略图渲染失败**不留原图**：披风原图是 64×32 的展开贴图，铺上去就是两片碎布，
   比空着更像故障。现在显示空槽 + 淡色 `BrokenImageOutlined`。

---

## 七、待办 / 未做

- 「公开上传」入口：商店会展示**所有人**上传的公开素材（`scope=public`），但客户端上传固定
  `public: false`，所以商店里目前只有站点预设。要真看到公开素材得先给上传加个开关
  （服务端公开素材还给积分：+3/个，每天 3 次）。
- three 双实例根治（版本统一）：暂缓。
- 微软账号 client_id：仍搁置（`bake.toml [msa] clientId` 暂缺）。
- 导出整合包、模组翻译、「实例」页签、崩溃诊断规则库：均为「不做/暂缓」。

---

## 八、交接提醒

- 改 Rust → 跑 `cargo check`（`cargo tauri dev` 跑着时别编译，会碰 target）。
- 改 Go → 交叉编译 + OpsAPI 部署（`/opt/xcld/xcld`，备份 `xcld.prev-*`，`systemctl restart xcld`）。
- 改前端 → 跑 `tsc --noEmit`。
- 皮肤/披风相关表：`textures`（素材库）、`user_skins` / `user_capes`（已购/已添加），
  数据在服务器 `/var/lib/xcld/xcl.db`。
- 相关文件：前端 `components/account/AppearanceSection.tsx`、`lib/skinThumb.ts`、`lib/presets.ts`、
  `components/SkinViewer3D.tsx`、`components/AccountTab.tsx`；Rust `connect_account.rs`、
  `thumb_cache.rs`、`xcl-core/src/path.rs`；Go `server/internal/api/library.go`、`server/internal/store/store.go`。
