// 内部接口：只给服务器侧（官网后端 / 业务后端）调用，不对玩家开放。
//
// 为什么改名走内部接口而不是客户端直连：改名要消耗「改名卡」，卡和积分都在
// 服务器侧的库里（D1 的 user_items），账号服务不该去读别人的库。所以分工是：
//
//	服务器侧：校验并销卡（自己的事务）→ 带共享密钥调这里 → 这里只负责改名
//
// 这样两边各自只碰自己的数据，失败时也不会出现「卡销了但名字没改」之外的
// 中间态 —— 那种情况由服务器侧重试一次即可（改名幂等：同名直接返回成功）。
package api

import (
	"crypto/ed25519"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"
	"github.com/xin-craft/xcl-server/internal/store"
)

type internalRenameRequest struct {
	// ProfileID 是角色 UUID（32 位无连字符）。优先用它定位账号。
	ProfileID string `json:"profileId"`
	// Username 是兜底定位方式（服务器侧可能只存了名字）。
	Username string `json:"username"`
	NewName  string `json:"newName"`
}

// handleInternalRename 处理 POST /v1/internal/rename。
func (s *Server) handleInternalRename(w http.ResponseWriter, r *http.Request) {
	if s.cfg.InternalSecret == "" {
		// 没配密钥就当作接口不存在，避免「忘记配置 = 谁都能改名」
		s.writeError(w, http.StatusNotFound, "not_found", "接口不可用")
		return
	}
	got := r.Header.Get("X-XCL-Internal")
	if subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.InternalSecret)) != 1 {
		s.log.Warn("内部改名接口鉴权失败", "ip", s.clientIP(r))
		s.writeError(w, http.StatusUnauthorized, "unauthorized", "无权限")
		return
	}

	var req internalRenameRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	newName := store.NormalizeUsername(req.NewName)
	if newName == "" {
		s.writeError(w, http.StatusBadRequest, "bad_request", "缺少新名字")
		return
	}
	// 角色名 = 玩家名，规则必须和 MC 一致
	if err := auth.ValidateUsername(newName); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_name", "名字要 3~16 位字母、数字或下划线")
		return
	}

	user, err := s.lookupAccount(req.ProfileID, req.Username)
	if err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "账号不存在")
		return
	}
	if user.Username == newName {
		// 幂等：服务器侧重试时不当作错误
		s.writeJSON(w, http.StatusOK, map[string]any{
			"ok": true, "id": user.UUID, "name": user.Username, "changed": false,
		})
		return
	}

	if err := s.db.RenameUser(user.ID, newName); err != nil {
		if err == store.ErrUsernameTaken {
			s.writeError(w, http.StatusConflict, "name_taken", "该名字已被占用")
			return
		}
		s.log.Error("改名失败", "user", user.ID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	// 名字变了，旧凭据一律作废：启动器的登录态、MC 外置登录的令牌全部清掉。
	// 不作废的话，玩家会用旧名字的令牌继续进服，服务端按名字对不上人。
	_ = s.db.RevokeUserSessions(user.ID)
	_, _ = s.db.RevokeUserYggTokens(user.ID)

	s.log.Info("账号改名", "user", user.ID, "from", user.Username, "to", newName, "uuid", user.UUID)
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "id": user.UUID, "name": newName, "changed": true,
	})
}

// lookupAccount 先用 UUID 找，找不到再用名字。两者都没有就是不存在。
func (s *Server) lookupAccount(profileID, username string) (store.User, error) {
	if id := auth.NormalizeUUID(profileID); len(id) == 32 {
		if u, err := s.db.UserByUUID(id); err == nil {
			return u, nil
		}
	}
	if name := strings.TrimSpace(username); name != "" {
		u, _, err := s.db.UserByName(store.NormalizeUsername(name))
		if err == nil {
			return u, nil
		}
	}
	return store.User{}, store.ErrNotFound
}

// requireInternal 校验共享密钥。返回 false 时已经写好响应。
func (s *Server) requireInternal(w http.ResponseWriter, r *http.Request) bool {
	if s.cfg.InternalSecret == "" {
		s.writeError(w, http.StatusNotFound, "not_found", "接口不可用")
		return false
	}
	got := r.Header.Get("X-XCL-Internal")
	if subtle.ConstantTimeCompare([]byte(got), []byte(s.cfg.InternalSecret)) != 1 {
		s.log.Warn("内部接口鉴权失败", "ip", s.clientIP(r), "path", r.URL.Path)
		s.writeError(w, http.StatusUnauthorized, "unauthorized", "无权限")
		return false
	}
	return true
}

type internalBanRequest struct {
	Account string `json:"account"`
	Banned  bool   `json:"banned"`
	Reason  string `json:"reason"`
	// Until 是封禁到期的 Unix 秒；0 表示永久。
	Until int64 `json:"until"`
}

// handleInternalBan 处理 POST /v1/internal/user/ban。
//
// 官网后台不再读 D1 的 banned_until 做判断，封禁状态以 xcld 为准。
// 封禁时一并作废登录态与 MC 令牌，否则封了人还挂着旧令牌照样进服。
func (s *Server) handleInternalBan(w http.ResponseWriter, r *http.Request) {
	if !s.requireInternal(w, r) {
		return
	}
	var req internalBanRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	user, err := s.lookupAccount("", req.Account)
	if err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "账号不存在")
		return
	}
	if err := s.db.SetBannedUntil(user.ID, req.Banned, req.Reason, req.Until); err != nil {
		s.log.Error("更新封禁失败", "user", user.ID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if req.Banned {
		_ = s.db.RevokeUserSessions(user.ID)
		_, _ = s.db.RevokeUserYggTokens(user.ID)
	}
	s.log.Info("内部接口更新封禁", "user", user.ID, "banned", req.Banned, "ip", s.clientIP(r))
	s.writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type internalRoleRequest struct {
	Account string `json:"account"`
	Role    string `json:"role"`
}

// handleInternalRole 处理 POST /v1/internal/user/role。
func (s *Server) handleInternalRole(w http.ResponseWriter, r *http.Request) {
	if !s.requireInternal(w, r) {
		return
	}
	var req internalRoleRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	user, err := s.lookupAccount("", req.Account)
	if err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "账号不存在")
		return
	}
	if err := s.db.SetRole(user.ID, req.Role); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_role", "角色只能是 user / admin / superadmin")
		return
	}
	s.log.Info("内部接口更新角色", "user", user.ID, "role", req.Role, "ip", s.clientIP(r))
	s.writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type internalRegisterRequest struct {
	Username string `json:"username"`
	Email    string `json:"email"`
	Password string `json:"password"`
}

// handleInternalVerifyToken 处理 POST /v1/internal/verify-token。
//
// 官网把前端传来的 token 交给我们验，我们只回「这个人是谁」，
// 不再让官网自己维护一份身份表。聊天等内部功能都能用它鉴权。
func (s *Server) handleInternalVerifyToken(w http.ResponseWriter, r *http.Request) {
	if !s.requireInternal(w, r) {
		return
	}
	var req struct {
		Token string `json:"token"`
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	raw, err := auth.DecodeToken(req.Token)
	if err != nil {
		s.writeError(w, http.StatusUnauthorized, "invalid_token", "令牌无效")
		return
	}
	tok, err := auth.ParseToken(s.cfg.SignKey.Public().(ed25519.PublicKey), raw, time.Now())
	if err != nil {
		s.writeError(w, http.StatusUnauthorized, "invalid_token", "令牌无效或已过期")
		return
	}
	sessionID := auth.SessionHex(tok.SessionID)
	state, err := s.db.CheckSession(sessionID, time.Now())
	if err != nil || state.Revoked || state.Expired || state.Banned {
		s.writeError(w, http.StatusUnauthorized, "invalid_token", "登录已失效")
		return
	}
	user, err := s.db.UserByID(tok.UserID)
	if err != nil {
		s.writeError(w, http.StatusUnauthorized, "invalid_token", "账号不存在")
		return
	}
	// 聊天用 uuid 做身份：改名不变，且和游戏里的身份一致
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "id": user.UUID, "name": user.Username,
	})
}

// handleInternalRegister 处理 POST /v1/internal/register。
//
// 官网的注册流程自带邮箱验证码（KV 里的一次性码），人机验证已经在那边做过了，
// 所以这里不再要求 PoW/Turnstile —— 两边都要求只会让前端多写一遍。
func (s *Server) handleInternalRegister(w http.ResponseWriter, r *http.Request) {
	if !s.requireInternal(w, r) {
		return
	}
	var req internalRegisterRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	name := store.NormalizeUsername(req.Username)
	email := strings.TrimSpace(req.Email)
	if err := auth.ValidateUsername(name); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_name", "角色名要 3~16 位字母、数字或下划线")
		return
	}
	if err := auth.ValidatePassword(req.Password); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_password", "密码要 8~128 个字符")
		return
	}
	if email != "" {
		if u, _, err := s.db.UserByEmail(email); err == nil && u.ID != 0 {
			s.writeError(w, http.StatusConflict, "email_taken", "该邮箱已被注册")
			return
		}
	}

	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		s.log.Error("生成密码哈希失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	// 官网那条路自己校验过邮箱验证码，所以直接记为已验证
	user, err := s.db.CreateUserWithEmail(name, email, hash, time.Now(), true)
	if errors.Is(err, store.ErrUsernameTaken) {
		s.writeError(w, http.StatusConflict, "name_taken", "该角色名已被占用")
		return
	}
	if err != nil {
		s.log.Error("内部注册失败", "name", name, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	s.log.Info("内部接口注册成功", "user", user.ID, "name", user.Username, "ip", s.clientIP(r))
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "id": user.ID, "uuid": user.UUID, "name": user.Username, "email": user.Email,
	})
}

type internalPasswordRequest struct {
	Account     string `json:"account"` // 用户名或邮箱
	OldPassword string `json:"oldPassword"`
	NewPassword string `json:"newPassword"`
}

// handleInternalPassword 处理 POST /v1/internal/password（官网改密用）。
//
// 官网拿不到我们的 bearer 令牌（它自己有一套 web_token），所以改密只能走这条
// 带共享密钥的通道；旧密码照样必须验，不然官网一旦被拿下就等于批量改密。
func (s *Server) handleInternalPassword(w http.ResponseWriter, r *http.Request) {
	if !s.requireInternal(w, r) {
		return
	}
	var req internalPasswordRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	if err := auth.ValidatePassword(req.NewPassword); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_password", "密码要 8~128 个字符")
		return
	}

	account := strings.TrimSpace(req.Account)
	user, hash, err := s.db.UserByName(store.NormalizeUsername(account))
	if errors.Is(err, store.ErrNotFound) && strings.Contains(account, "@") {
		user, hash, err = s.db.UserByEmail(account)
	}
	if err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "账号不存在")
		return
	}
	if err := auth.VerifyPassword(hash, req.OldPassword); err != nil {
		s.writeError(w, http.StatusForbidden, "bad_credentials", "原密码不对")
		return
	}

	newHash, err := auth.HashPassword(req.NewPassword)
	if err != nil {
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if err := s.db.SetPassword(user.ID, newHash); err != nil {
		s.log.Error("内部改密写库失败", "user", user.ID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	// 密码变了：所有设备重新登录，MC 令牌一并作废
	_ = s.db.RevokeUserSessions(user.ID)
	_, _ = s.db.RevokeUserYggTokens(user.ID)

	s.log.Info("内部接口改密", "user", user.ID, "ip", s.clientIP(r))
	s.writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
