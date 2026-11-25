// Yggdrasil（Minecraft 外置登录）这一层。
//
// 为什么写在 api 包里而不是单独开一个服务：它和启动器登录共用同一批账号、
// 同一套 argon2 校验、同一批限流器。拆成两个进程就得两边各查一次库、各维护一套
// 封禁状态，还会出现「这边封了那边还能登」的窗口。一个进程、一个库，最省事。
//
// 协议来源：wiki.vg 的 Mojang API / Yggdrasil 协议，以及 authlib-injector 的
// 扩展文档。行为上照成熟实现核对过（element-skin 的 Go 实现），没有自创语义。
package api

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"
	"github.com/xin-craft/xcl-server/internal/store"
	"github.com/xin-craft/xcl-server/internal/texture"
)

// yggPath 是 MC 外置登录的 URL 前缀：https://account.example.com/mcapi/...
// 不放根路径：根路径留给以后可能的站点入口，认证接口单独一层才不会跟别的路由打架。
const yggPath = "/mcapi"

// 默认令牌有效期。Mojang 官方是 24 小时，我们给 7 天：MC 客户端在启动时才刷新，
// 太短会让「隔两天开一次游戏」的人频繁要重登。
const yggTokenTTLDefault = 7 * 24 * time.Hour

// join 握手记录的存活时间。服务端在客户端 join 之后立刻调 hasJoined，
// 正常情况下间隔不到 1 秒；10 秒足够容错，又不会留在内存里发霉。
const yggJoinTTL = 10 * time.Second

// ---------- 协议结构 ----------

type yggAgent struct {
	Name    string `json:"name"`
	Version int    `json:"version"`
}

type yggAuthenticateRequest struct {
	Username    string   `json:"username"`
	Password    string   `json:"password"`
	ClientToken string   `json:"clientToken"`
	Agent       yggAgent `json:"agent"`
	RequestUser bool     `json:"requestUser"`
}

type yggRefreshRequest struct {
	AccessToken string `json:"accessToken"`
	ClientToken string `json:"clientToken"`
	// requestUser=true 时客户端还想要一份 user 对象（含 id 与 properties）。
	RequestUser bool `json:"requestUser"`
	Selected    struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	} `json:"selectedProfile"`
}

type yggSignoutRequest struct {
	Username string `json:"username"`
	Password string `json:"password"`
}

type yggJoinRequest struct {
	AccessToken     string `json:"accessToken"`
	SelectedProfile string `json:"selectedProfile"`
	ServerID        string `json:"serverId"`
}

type yggProfileView struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

type yggUserView struct {
	ID         string `json:"id"`
	Properties []any  `json:"properties"`
}

type yggAuthResponse struct {
	AccessToken       string           `json:"accessToken"`
	ClientToken       string           `json:"clientToken"`
	AvailableProfiles []yggProfileView `json:"availableProfiles"`
	SelectedProfile   yggProfileView   `json:"selectedProfile"`
	User              *yggUserView     `json:"user,omitempty"`
}

// yggError 按 Yggdrasil 约定回报错误：error 是固定的异常名，errorMessage 给人看。
//
// 客户端会按 error 分支（比如 ForbiddenOperationException 会弹「账号或密码错误」），
// 所以这个字符串不能自己编。
func (s *Server) yggError(w http.ResponseWriter, status int, kind, msg string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{
		"error":        kind,
		"errorMessage": msg,
	})
}

func (s *Server) yggJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

// yggProfileOf 把账号映射成角色。
//
// 单角色模型：角色名 = 账号名，UUID 取库里存的那个（创建时按 offline 规则算定）。
// 改名只改名字，UUID 不动 —— 服务器侧按 UUID 存的玩家数据才不会失联。
func yggProfileOf(u store.User) yggProfileView {
	return yggProfileView{ID: u.UUID, Name: u.Username}
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

func newToken() (string, error) {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}

// ---------- 端点 ----------

// handleYggAuthenticate 对应 POST /authserver/authenticate。
func (s *Server) handleYggAuthenticate(w http.ResponseWriter, r *http.Request) {
	ip := s.clientIP(r)
	now := time.Now()
	if !s.loginLimiter.Allow(ip, now) {
		s.yggError(w, http.StatusTooManyRequests, "ForbiddenOperationException", "请求太频繁")
		return
	}

	var req yggAuthenticateRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		s.yggError(w, http.StatusBadRequest, "IllegalArgumentException", "请求体不是合法 JSON")
		return
	}
	if req.Username == "" || req.Password == "" {
		s.yggError(w, http.StatusBadRequest, "IllegalArgumentException", "缺少用户名或密码")
		return
	}
	// 用户名当限流 key，先卡长度，避免超长串在限流表里占内存
	if len(req.Username) > maxUsernameInput || len(req.Password) > maxPasswordInput {
		s.yggError(w, http.StatusBadRequest, "IllegalArgumentException", "用户名或密码格式不对")
		return
	}

	username := store.NormalizeUsername(req.Username)
	if !s.userLimiter.Allow(strings.ToLower(username), now) {
		s.yggError(w, http.StatusTooManyRequests, "ForbiddenOperationException", "请求太频繁")
		return
	}

	user, hash, err := s.db.UserByName(username)
	if errors.Is(err, store.ErrNotFound) {
		// 和 HTTP 侧一样：不区分「没这个号」和「密码错」
		s.yggError(w, http.StatusForbidden, "ForbiddenOperationException", "账号或密码错误")
		return
	}
	if err != nil {
		s.log.Error("Yggdrasil 查账号失败", "err", err)
		s.yggError(w, http.StatusInternalServerError, "InternalServerError", "服务暂时不可用")
		return
	}
	if err := auth.VerifyPassword(hash, req.Password); err != nil {
		if errors.Is(err, auth.ErrBadHashFormat) {
			s.log.Error("库里的密码哈希坏了", "user", user.ID, "err", err)
			s.yggError(w, http.StatusInternalServerError, "InternalServerError", "服务暂时不可用")
			return
		}
		s.log.Info("Yggdrasil 登录失败", "user", user.Username, "ip", ip)
		s.yggError(w, http.StatusForbidden, "ForbiddenOperationException", "账号或密码错误")
		return
	}
	if user.Banned {
		s.yggError(w, http.StatusForbidden, "ForbiddenOperationException", bannedMessage(user.BannedReason))
		return
	}

	// 迁移来的 bcrypt 哈希在这里顺手升级成 argon2id
	s.upgradePasswordHash(user, hash, req.Password)

	token, err := newToken()
	if err != nil {
		s.log.Error("生成 Yggdrasil 令牌失败", "err", err)
		s.yggError(w, http.StatusInternalServerError, "InternalServerError", "服务暂时不可用")
		return
	}
	clientToken := req.ClientToken
	if clientToken == "" {
		clientToken = user.Username + "-client"
	}
	if err := s.db.CreateYggToken(hashToken(token), user.ID, clientToken, now, s.yggTTL); err != nil {
		s.log.Error("写 Yggdrasil 令牌失败", "err", err)
		s.yggError(w, http.StatusInternalServerError, "InternalServerError", "服务暂时不可用")
		return
	}
	_ = s.db.TouchLogin(user.ID, now)

	profile := yggProfileOf(user)
	resp := yggAuthResponse{
		AccessToken:       token,
		ClientToken:       clientToken,
		AvailableProfiles: []yggProfileView{profile},
		SelectedProfile:   profile,
	}
	if req.RequestUser {
		resp.User = &yggUserView{ID: auth.FormatUUID(profile.ID), Properties: []any{}}
	}
	s.yggJSON(w, http.StatusOK, resp)
}

// handleYggRefresh 对应 POST /authserver/refresh：换一张新令牌，旧的作废。
func (s *Server) handleYggRefresh(w http.ResponseWriter, r *http.Request) {
	var req yggRefreshRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		s.yggError(w, http.StatusBadRequest, "IllegalArgumentException", "请求体不是合法 JSON")
		return
	}
	if req.AccessToken == "" {
		s.yggError(w, http.StatusBadRequest, "IllegalArgumentException", "缺少 accessToken")
		return
	}

	now := time.Now()
	uid, ok, err := s.db.YggTokenUser(hashToken(req.AccessToken), now)
	if err != nil {
		s.log.Error("查 Yggdrasil 令牌失败", "err", err)
		s.yggError(w, http.StatusInternalServerError, "InternalServerError", "服务暂时不可用")
		return
	}
	if !ok {
		s.yggError(w, http.StatusForbidden, "ForbiddenOperationException", "令牌无效或已过期")
		return
	}
	user, err := s.db.UserByID(uid)
	if err != nil || user.Banned {
		s.yggError(w, http.StatusForbidden, "ForbiddenOperationException", "账号不可用")
		return
	}

	token, err := newToken()
	if err != nil {
		s.yggError(w, http.StatusInternalServerError, "InternalServerError", "服务暂时不可用")
		return
	}
	// 先落新令牌再作废旧的：反过来的话，中间失败一次玩家就被踢下线了。
	if err := s.db.CreateYggToken(hashToken(token), uid, req.ClientToken, now, s.yggTTL); err != nil {
		s.log.Error("写 Yggdrasil 令牌失败", "err", err)
		s.yggError(w, http.StatusInternalServerError, "InternalServerError", "服务暂时不可用")
		return
	}
	_ = s.db.RevokeYggToken(hashToken(req.AccessToken))

	profile := yggProfileOf(user)
	resp := yggAuthResponse{
		AccessToken:       token,
		ClientToken:       req.ClientToken,
		AvailableProfiles: []yggProfileView{profile},
		SelectedProfile:   profile,
	}
	if req.RequestUser {
		resp.User = &yggUserView{ID: auth.FormatUUID(profile.ID), Properties: []any{}}
	}
	s.yggJSON(w, http.StatusOK, resp)
}

// handleIssueYgg 用已登录的会话直接签一张 Yggdrasil 令牌（`POST /v1/auth/yggdrasil`）。
//
// 客户端把 XCL 账号当 Minecraft 账号用时，不需要再问一次密码：会话有效就
// 证明是这个人，直接签发。这样客户端不必为了启动游戏在本地留一份密码。
func (s *Server) handleIssueYgg(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	// 请求体可以整个缺席 —— 唯一的字段是可选的 clientToken
	var req struct {
		ClientToken string `json:"clientToken"`
	}
	_ = json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req)

	clientToken := strings.TrimSpace(req.ClientToken)
	if clientToken == "" {
		clientToken = user.Username + "-client"
	}

	token, err := newToken()
	if err != nil {
		s.log.Error("生成 Yggdrasil 令牌失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "internal", "服务暂时不可用")
		return
	}
	if err := s.db.CreateYggToken(hashToken(token), user.ID, clientToken, time.Now(), s.yggTTL); err != nil {
		s.log.Error("写 Yggdrasil 令牌失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "internal", "服务暂时不可用")
		return
	}

	profile := yggProfileOf(user)
	s.yggJSON(w, http.StatusOK, yggAuthResponse{
		AccessToken:       token,
		ClientToken:       clientToken,
		AvailableProfiles: []yggProfileView{profile},
		SelectedProfile:   profile,
	})
}

// handleYggValidate 对应 POST /authserver/validate：有效 204，无效 403。
func (s *Server) handleYggValidate(w http.ResponseWriter, r *http.Request) {
	var req yggRefreshRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		s.yggError(w, http.StatusBadRequest, "IllegalArgumentException", "请求体不是合法 JSON")
		return
	}
	_, ok, err := s.db.YggTokenUser(hashToken(req.AccessToken), time.Now())
	if err != nil {
		s.yggError(w, http.StatusInternalServerError, "InternalServerError", "服务暂时不可用")
		return
	}
	if !ok {
		s.yggError(w, http.StatusForbidden, "ForbiddenOperationException", "令牌无效或已过期")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleYggInvalidate 对应 POST /authserver/invalidate：无条件 204。
func (s *Server) handleYggInvalidate(w http.ResponseWriter, r *http.Request) {
	var req yggRefreshRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err == nil && req.AccessToken != "" {
		_ = s.db.RevokeYggToken(hashToken(req.AccessToken))
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleYggSignout 对应 POST /authserver/signout：凭账号密码作废该账号全部令牌。
func (s *Server) handleYggSignout(w http.ResponseWriter, r *http.Request) {
	var req yggSignoutRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		s.yggError(w, http.StatusBadRequest, "IllegalArgumentException", "请求体不是合法 JSON")
		return
	}
	user, hash, err := s.db.UserByName(store.NormalizeUsername(req.Username))
	if err != nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if auth.VerifyPassword(hash, req.Password) != nil {
		s.yggError(w, http.StatusForbidden, "ForbiddenOperationException", "账号或密码错误")
		return
	}
	_, _ = s.db.RevokeUserYggTokens(user.ID)
	w.WriteHeader(http.StatusNoContent)
}

// handleYggProfile 对应 GET /sessionserver/session/minecraft/profile/{uuid}。
//
// `?unsigned=false` 表示「要签名版」：第一步还没做皮肤，所以 properties 恒为空，
// 但参数要认，否则以后接上皮肤时会被「客户端带了这个参数我们当没看见」坑一次。
//
// 目前没有 profiles 表，只能「按名字算 UUID」反查；账号只有几十上百个时这点开销
// 可以忽略，等做多角色时换成 profiles 表按键查。
func (s *Server) handleYggProfile(w http.ResponseWriter, r *http.Request) {
	_ = r.URL.Query().Get("unsigned") // 预留：签名版与未签名版的区别只在 textures 属性上
	raw := auth.NormalizeUUID(r.PathValue("uuid"))
	if len(raw) != 32 {
		s.yggError(w, http.StatusBadRequest, "IllegalArgumentException", "UUID 格式不对")
		return
	}
	user, err := s.db.UserByUUID(raw)
	if err != nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	if user.Banned {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	// 皮肤/披风以「签名的 textures 属性」下发。客户端会拿 meta 里的公钥验签，
	// 验不过就当没有 —— 所以这里要么给出成对的 value+signature，要么干脆不给。
	props := []any{}
	if a, err := s.db.Appearance(user.ID); err == nil {
		t := texture.Textures{SkinModel: a.TextureModel}
		if a.SkinHash != "" {
			t.SkinURL = s.textureURL(r, a.SkinHash)
		}
		if a.CapeHash != "" {
			t.CapeURL = s.textureURL(r, a.CapeHash)
		}
		value, sig, err := texture.Build(raw, user.Username, t, s.signKey, time.Now())
		if err != nil {
			s.log.Error("签名 textures 失败", "user", user.ID, "err", err)
		} else if value != "" {
			props = append(props, map[string]string{
				"name": "textures", "value": value, "signature": sig,
			})
		}
	} else if !errors.Is(err, store.ErrNotFound) {
		s.log.Warn("读外观失败", "user", user.ID, "err", err)
	}

	s.yggJSON(w, http.StatusOK, map[string]any{
		"id":         raw,
		"name":       user.Username,
		"properties": props,
	})
}

// join 握手存在内存里：它是「刚 join 完，服务端马上来问」的一次性凭证，
// 生命周期以秒计，落库反而多一次写。代价是重启进程会丢掉正在握手的连接，
// 玩家重连一次即可 —— 可以接受。
type yggJoinKey struct {
	name     string
	serverID string
}

type yggJoinRecord struct {
	profile  yggProfileView
	expireAt time.Time
}

var (
	yggJoinMu sync.Mutex
	yggJoins  = map[yggJoinKey]yggJoinRecord{}
)

// handleYggJoin 对应 POST /sessionserver/session/minecraft/join。
func (s *Server) handleYggJoin(w http.ResponseWriter, r *http.Request) {
	var req yggJoinRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		s.yggError(w, http.StatusBadRequest, "IllegalArgumentException", "请求体不是合法 JSON")
		return
	}
	now := time.Now()
	uid, ok, err := s.db.YggTokenUser(hashToken(req.AccessToken), now)
	if err != nil {
		s.yggError(w, http.StatusInternalServerError, "InternalServerError", "服务暂时不可用")
		return
	}
	if !ok {
		s.yggError(w, http.StatusForbidden, "ForbiddenOperationException", "令牌无效或已过期")
		return
	}
	user, err := s.db.UserByID(uid)
	if err != nil || user.Banned {
		s.yggError(w, http.StatusForbidden, "ForbiddenOperationException", "账号不可用")
		return
	}
	profile := yggProfileOf(user)
	// selectedProfile 必须和令牌所属的账号对得上，防止拿 A 的令牌替 B 进服
	if req.SelectedProfile != "" && auth.NormalizeUUID(req.SelectedProfile) != profile.ID {
		s.yggError(w, http.StatusForbidden, "ForbiddenOperationException", "角色与令牌不匹配")
		return
	}

	yggJoinMu.Lock()
	// 顺手清理过期项，避免长期运行后 map 只增不减
	for k, v := range yggJoins {
		if v.expireAt.Before(now) {
			delete(yggJoins, k)
		}
	}
	yggJoins[yggJoinKey{name: user.Username, serverID: req.ServerID}] = yggJoinRecord{
		profile:  profile,
		expireAt: now.Add(yggJoinTTL),
	}
	yggJoinMu.Unlock()

	w.WriteHeader(http.StatusNoContent)
}

// handleYggHasJoined 对应 GET /sessionserver/session/minecraft/hasJoined。
// 服务端凭 username + serverId 来「认领」刚 join 的玩家；命中一次即消费。
//
// `ip` 参数只有「转发到外部 fallback 服」时才用得上，我们自己认证不看它，
// 但必须接受（客户端会带），否则某些服务端会认为响应不合法。
func (s *Server) handleYggHasJoined(w http.ResponseWriter, r *http.Request) {
	_ = r.URL.Query().Get("ip") // 预留：将来接 fallback 时才用
	name := r.URL.Query().Get("username")
	serverID := r.URL.Query().Get("serverId")
	if name == "" || serverID == "" {
		w.WriteHeader(http.StatusNoContent)
		return
	}

	now := time.Now()
	key := yggJoinKey{name: name, serverID: serverID}
	yggJoinMu.Lock()
	rec, ok := yggJoins[key]
	if ok {
		delete(yggJoins, key)
	}
	yggJoinMu.Unlock()

	if !ok || rec.expireAt.Before(now) {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	s.yggJSON(w, http.StatusOK, map[string]any{
		"id":         rec.profile.ID,
		"name":       rec.profile.Name,
		"properties": []any{},
	})
}

// handleYggMeta 是 authlib-injector 的「根路径」约定：
// 客户端/服务端靠它发现 API 地址、皮肤域名与签名公钥。
//
// 字段名必须和协议一致（signaturePublickey 单数、signaturePublickeys 复数两种都要给），
// 少一个客户端就可能在验皮时直接放弃。
func (s *Server) handleYggMeta(w http.ResponseWriter, r *http.Request) {
	base := s.yggBaseURL(r)
	host := hostOf(base)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("x-authlib-injector-api-location", base)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"meta": map[string]any{
			"serverName":            "XCL",
			"implementationName":    "xcld",
			"implementationVersion": "1",
			"links": map[string]any{
				"homepage": base + "/",
				"register": base + "/",
			},
			"feature.non_email_login":    true,
			"feature.enable_profile_key": false,
		},
		"skinDomains":         []string{host},
		"signaturePublickey":  s.signPEM,
		"signaturePublickeys": []string{s.signPEM},
	})
}

// handleYggPublicKeys 对应 GET /minecraftservices/publickeys。
//
// 新版 authlib-injector 用它做密钥轮换（meta 里只带一把的时候仍会来这里确认）。
// 我们只有一把签名密钥，playerCertificateKeys 留空。
func (s *Server) handleYggPublicKeys(w http.ResponseWriter, r *http.Request) {
	s.yggJSON(w, http.StatusOK, map[string]any{
		"playerCertificateKeys": []any{},
		"profilePropertyKeys": []map[string]string{
			{"publicKey": s.signPEM},
		},
	})
}

// hostOf 从 URL 里取出不带 scheme 与路径的主机名。
func hostOf(raw string) string {
	h := raw
	if i := strings.Index(h, "://"); i >= 0 {
		h = h[i+3:]
	}
	if i := strings.Index(h, "/"); i >= 0 {
		h = h[:i]
	}
	return h
}

// handleYggTexture 供客户端下载皮肤/披风原图。
//
// 路径是内容寻址的（/textures/<hash 前两位>/<hash>.png），所以可以给很长的
// immutable 缓存：内容变了 URL 就变了，不存在「改了图但客户端还用旧的」。
func (s *Server) handleYggTexture(w http.ResponseWriter, r *http.Request) {
	prefix := r.PathValue("prefix")
	name := r.PathValue("name")
	if !strings.HasSuffix(name, ".png") {
		http.NotFound(w, r)
		return
	}
	hash := strings.TrimSuffix(name, ".png")
	if len(hash) < 2 || hash[:2] != prefix {
		http.NotFound(w, r)
		return
	}
	path, ok := texture.Path(s.skinDir, hash)
	if !ok {
		http.NotFound(w, r)
		return
	}
	if _, err := os.Stat(path); err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", sniffImageType(path))
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	// 静态贴图允许任意来源读取：启动器（Tauri）要直接用 URL 做 3D 渲染，
	// 没有这个头跨域取图会被 canvas/WebGL 拒掉。图不带凭据，`*` 是安全的。
	w.Header().Set("Access-Control-Allow-Origin", "*")
	http.ServeFile(w, r, path)
}

// sniffImageType 读文件头判断图片类型，返回正确的 Content-Type。
// 皮肤是 PNG，头像是 PNG/JPEG/WebP 都可能有（内容寻址下后缀都是 .png，
// 但实际字节可能是其它格式），按魔数返回才能让浏览器正确解码。
func sniffImageType(path string) string {
	f, err := os.Open(path)
	if err != nil {
		return "image/png"
	}
	defer f.Close()
	head := make([]byte, 12)
	n, _ := io.ReadFull(f, head)
	head = head[:n]
	if n >= 4 && head[0] == 0x89 && head[1] == 0x50 && head[2] == 0x4E && head[3] == 0x47 {
		return "image/png"
	}
	if n >= 3 && head[0] == 0xFF && head[1] == 0xD8 && head[2] == 0xFF {
		return "image/jpeg"
	}
	if n >= 12 && head[0] == 'R' && head[1] == 'I' && head[2] == 'F' && head[3] == 'F' &&
		head[8] == 'W' && head[9] == 'E' && head[10] == 'B' && head[11] == 'P' {
		return "image/webp"
	}
	return "image/png"
}

// textureURL 拼出客户端可访问的图片地址。域名取自 yggBaseURL（隧道外面的地址），
// 不能用容器内的 127.0.0.1，否则客户端拿到一个它访问不到的 URL。
func (s *Server) textureURL(r *http.Request, hash string) string {
	return s.yggBaseURL(r) + "/textures/" + hash[:2] + "/" + hash + ".png"
}

// yggBaseURL 拼出对外的 API 根地址。统一带 /mcapi 一层，
// 不占用根路径，也避免和启动器自己的 /v1/* 接口混在一起。
func (s *Server) yggBaseURL(r *http.Request) string {
	if s.yggBase != "" {
		return strings.TrimRight(s.yggBase, "/") + yggPath
	}
	scheme := "http"
	if r.TLS != nil || strings.EqualFold(r.Header.Get("X-Forwarded-Proto"), "https") {
		scheme = "https"
	}
	return scheme + "://" + r.Host + yggPath
}
