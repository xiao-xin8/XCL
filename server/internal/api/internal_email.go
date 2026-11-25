// 内部接口里的邮箱相关部分。
//
// 官网（Cloudflare Pages）不再自己发信：验证码统一由 xcld 生成、发送、校验，
// 模板也只有一份。官网只负责「这个请求是不是人发起的」（它自己的 Turnstile），
// 然后把活交给这里。
//
// 三个接口的分工：
//
//	/v1/internal/email/code   发码（官网已做过人机验证，这里不再要求）
//	/v1/internal/email/verify 校验并消费一条码（官网建号/改密前先过这一关）
//	/v1/internal/password/reset 验码 + 改密（一步到位，官网不用自己动密码）
package api

import (
	"crypto/subtle"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"
	"github.com/xin-craft/xcl-server/internal/mail"
	"github.com/xin-craft/xcl-server/internal/store"
)

// secureEqual 常量时间比较，别让「前缀对了就多花一点时间」这种差别存在。
func secureEqual(a, b string) bool {
	return subtle.ConstantTimeCompare([]byte(a), []byte(b)) == 1
}

// internalAllowed 统一校验共享密钥。没配密钥时接口等于不存在。
func (s *Server) internalAllowed(w http.ResponseWriter, r *http.Request) bool {
	if s.cfg.InternalSecret == "" {
		s.writeError(w, http.StatusNotFound, "not_found", "接口不可用")
		return false
	}
	if !secureEqual(r.Header.Get("X-XCL-Internal"), s.cfg.InternalSecret) {
		s.log.Warn("内部接口鉴权失败", "path", r.URL.Path, "ip", s.clientIP(r))
		s.writeError(w, http.StatusUnauthorized, "unauthorized", "无权限")
		return false
	}
	return true
}

type internalEmailCodeRequest struct {
	Email   string `json:"email"`
	Purpose string `json:"purpose"`
}

// handleInternalEmailCode 处理 POST /v1/internal/email/code。
func (s *Server) handleInternalEmailCode(w http.ResponseWriter, r *http.Request) {
	if !s.internalAllowed(w, r) {
		return
	}
	if !s.mail.Enabled() {
		s.writeError(w, http.StatusServiceUnavailable, "mail_unavailable", "邮箱验证暂不可用")
		return
	}
	var req internalEmailCodeRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	email := normalizeEmail(req.Email)
	if !emailShape.MatchString(email) || len(email) > 254 {
		s.writeError(w, http.StatusBadRequest, "bad_email", "邮箱格式不对")
		return
	}
	purpose := strings.TrimSpace(req.Purpose)
	if purpose != string(mail.PurposeRegister) && purpose != string(mail.PurposeReset) {
		purpose = string(mail.PurposeRegister)
	}

	ip := s.clientIP(r)
	now := time.Now()
	if !s.issueEmailCode(w, email, purpose, ip, now) {
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"message": emailSentMessage})
}

type internalEmailVerifyRequest struct {
	Email   string `json:"email"`
	Purpose string `json:"purpose"`
	Code    string `json:"code"`
}

// handleInternalEmailVerify 处理 POST /v1/internal/email/verify。
//
// 只校验并作废，不改任何账号状态 —— 官网拿着「通过了」再去调别的接口。
func (s *Server) handleInternalEmailVerify(w http.ResponseWriter, r *http.Request) {
	if !s.internalAllowed(w, r) {
		return
	}
	var req internalEmailVerifyRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	email := normalizeEmail(req.Email)
	purpose := strings.TrimSpace(req.Purpose)
	if purpose != string(mail.PurposeRegister) && purpose != string(mail.PurposeReset) {
		purpose = string(mail.PurposeRegister)
	}
	if !emailShape.MatchString(email) {
		s.writeError(w, http.StatusBadRequest, "bad_email", "邮箱格式不对")
		return
	}
	if codeErr, message := s.consumeEmailCode(email, purpose, req.Code, time.Now()); codeErr != "" {
		status := http.StatusBadRequest
		if codeErr == "server_error" {
			status = http.StatusInternalServerError
		}
		s.writeError(w, status, codeErr, message)
		return
	}
	// 验过即作废：同一份码不能再拿去建第二个号
	_ = s.db.DeleteEmailCode(email, purpose)
	s.writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

type internalPasswordResetRequest struct {
	Email    string `json:"email"`
	Code     string `json:"code"`
	Password string `json:"password"`
}

// handleInternalPasswordReset 处理 POST /v1/internal/password/reset。
//
// 和公开的 `/v1/auth/password/reset` 做同一件事，区别只在于不需要过公网限流
// （官网已经限过了），方便它直接代理。
func (s *Server) handleInternalPasswordReset(w http.ResponseWriter, r *http.Request) {
	if !s.internalAllowed(w, r) {
		return
	}
	var req internalPasswordResetRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10)).Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}
	email := normalizeEmail(req.Email)
	if !emailShape.MatchString(email) {
		s.writeError(w, http.StatusBadRequest, "bad_email", "邮箱格式不对")
		return
	}
	if err := auth.ValidatePassword(req.Password); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}
	now := time.Now()
	if codeErr, message := s.consumeEmailCode(email, string(mail.PurposeReset), req.Code, now); codeErr != "" {
		status := http.StatusBadRequest
		if codeErr == "server_error" {
			status = http.StatusInternalServerError
		}
		s.writeError(w, status, codeErr, message)
		return
	}

	user, _, err := s.db.UserByEmail(email)
	if errors.Is(err, store.ErrNotFound) {
		s.writeError(w, http.StatusNotFound, "not_found", "该邮箱尚未注册")
		return
	}
	if err != nil {
		s.log.Error("重置密码查账号失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	hash, err := auth.HashPassword(req.Password)
	if err != nil {
		s.log.Error("密码哈希失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if err := s.db.SetPassword(user.ID, hash); err != nil {
		s.log.Error("重置密码失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	_ = s.db.MarkEmailVerified(user.ID, now)
	_ = s.db.RevokeUserSessions(user.ID)
	_, _ = s.db.RevokeUserYggTokens(user.ID)

	s.log.Info("通过邮箱重置密码（官网代理）", "user", user.Username, "id", user.ID)
	s.writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}
