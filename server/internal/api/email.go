// 邮箱验证码：注册与找回密码共用同一套。
//
// 一条码的生命周期：发信 → 存哈希（10 分钟）→ 校验（最多 5 次）→ 用掉即删。
// 明文码只在内存里过一次，不落盘也不进日志。
//
// 防刷靠四道：人机验证（PoW）、单邮箱冷却、单 IP 每小时、全站每小时/每天配额。
// 配额是保护发信额度用的 —— 邮件服务被刷爆会封账号，比接口被刷更疼。
package api

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"
	"github.com/xin-craft/xcl-server/internal/mail"
	"github.com/xin-craft/xcl-server/internal/store"
)

const (
	// 验证码有效期：10 分钟。够收到邮件再回来输入，也不至于留太久。
	emailCodeTTL = 10 * time.Minute
	// 同一邮箱两次发信的最小间隔。
	emailSendCooldown = 60 * time.Second
	// 同一邮箱 24 小时内的发信上限。
	emailPerEmailPerDay = 3
	// 同一 IP 每小时的发信上限。
	emailPerIPPerHour = 5
	// 全站发信配额。超了直接拒 —— 宁可误伤，也别让发信服务把账号封了。
	emailGlobalPerHour = 20
	emailGlobalPerDay  = 80
	// 一条验证码允许输错的次数，超了就作废，必须重新发。
	emailMaxAttempts = 5
)

var emailShape = regexp.MustCompile(`^[^\s@]+@[^\s@]+\.[^\s@]+$`)

// normalizeEmail 统一小写并去空白：登录、注册、找回都按同一个写法比对。
func normalizeEmail(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}

// 发信接口统一回这一句，不区分「邮箱已注册 / 未注册」。
const emailSentMessage = "验证码已发送，请查收邮箱，10 分钟内有效"

type emailCodeRequest struct {
	Email   string       `json:"email"`
	Purpose string       `json:"purpose"`
	Captcha captchaProof `json:"captcha"`
}

// handleEmailCode 对应 POST /v1/auth/email/code。
func (s *Server) handleEmailCode(w http.ResponseWriter, r *http.Request) {
	s.sendEmailCode(w, r, "")
}

// handlePasswordForgot 对应 POST /v1/auth/password/forgot：语义等同「发一张重置码」。
func (s *Server) handlePasswordForgot(w http.ResponseWriter, r *http.Request) {
	s.sendEmailCode(w, r, "reset")
}

// sendEmailCode 是发信的唯一实现。forcedPurpose 非空时忽略请求体里的用途。
func (s *Server) sendEmailCode(w http.ResponseWriter, r *http.Request, forcedPurpose string) {
	if !s.mail.Enabled() {
		s.writeError(w, http.StatusServiceUnavailable, "mail_unavailable",
			"邮箱验证暂不可用，请联系管理员")
		return
	}

	var req emailCodeRequest
	if !s.decode(w, r, &req) {
		return
	}
	email := normalizeEmail(req.Email)
	purpose := forcedPurpose
	if purpose == "" {
		purpose = strings.TrimSpace(req.Purpose)
	}
	if purpose != string(mail.PurposeRegister) && purpose != string(mail.PurposeReset) {
		purpose = string(mail.PurposeRegister)
	}
	if !emailShape.MatchString(email) || len(email) > 254 {
		s.writeError(w, http.StatusBadRequest, "bad_email", "邮箱格式不对")
		return
	}

	ip := s.clientIP(r)
	now := time.Now()

	// 人机验证放在限流之前：算不出题的人不该有机会往限流表里写东西。
	if !s.verifyCaptcha(w, req.Captcha, ip) {
		return
	}

	if !s.issueEmailCode(w, email, purpose, ip, now) {
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"message": emailSentMessage})
}

// issueEmailCode 生成并发送一封验证码；返回 false 表示已经写好错误响应。
//
// 公开接口（玩家自己点）和内部接口（官网后台代发）共用这一段：
// 配额、发不发、发信失败的处理都必须一模一样，否则两边的行为会漂。
func (s *Server) issueEmailCode(w http.ResponseWriter, email, purpose, ip string, now time.Time) bool {
	if reason := s.emailQuotaReason(email, ip, now); reason != "" {
		s.writeError(w, http.StatusTooManyRequests, "rate_limited", reason)
		return false
	}

	// 邮箱存在性只影响「发不发」，不影响返回什么文案 —— 否则就成了账号枚举器。
	// register：已注册不发；reset：没注册不发。
	var exists bool
	if _, _, err := s.db.UserByEmail(email); err == nil {
		exists = true
	} else if !errors.Is(err, store.ErrNotFound) {
		s.log.Error("查邮箱失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return false
	}
	if (purpose == string(mail.PurposeRegister) && exists) ||
		(purpose == string(mail.PurposeReset) && !exists) {
		return true
	}

	code, err := newEmailCode()
	if err != nil {
		s.log.Error("生成邮箱验证码失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return false
	}
	if err := s.db.SaveEmailCode(email, purpose, s.hashEmailCode(email, purpose, code),
		now.Add(emailCodeTTL), now); err != nil {
		s.log.Error("存验证码失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return false
	}
	if err := s.db.LogEmailSend(email, ip, purpose, now); err != nil {
		// 流水写不进去只影响限流精度，不该拦着拿码
		s.log.Warn("记发信流水失败", "err", err)
	}

	mailID, err := s.mail.SendCode(email, code, mail.Purpose(purpose))
	if err != nil {
		// 发不出去就把码删掉：留着会让「邮箱没收到但码存在」的状态持续十分钟
		_ = s.db.DeleteEmailCode(email, purpose)
		s.log.Error("发送验证码邮件失败", "err", err, "purpose", purpose)
		s.writeError(w, http.StatusBadGateway, "mail_failed", "验证码发送失败，请稍后重试")
		return false
	}
	// 记下 Resend 的邮件 id：玩家说「没收到」时，拿它去 Resend 后台就能查到投递状态
	s.log.Info("验证码邮件已发出", "email", email, "purpose", purpose, "resend_id", mailID)

	_ = s.db.PruneEmailSends(now.Add(-48 * time.Hour))
	return true
}

// emailQuotaReason 检查三道配额，返回空串表示放行。
func (s *Server) emailQuotaReason(email, ip string, now time.Time) string {
	if n, err := s.db.CountEmailSends(email, now.Add(-emailSendCooldown)); err == nil && n > 0 {
		return "刚刚已经发过一封了，一分钟后再试"
	}
	if n, err := s.db.CountEmailSends(email, now.Add(-24*time.Hour)); err == nil && n >= emailPerEmailPerDay {
		return "这个邮箱今天收到的验证码太多了，明天再试"
	}
	if ip != "" {
		if n, err := s.db.CountEmailSendsByIP(ip, now.Add(-time.Hour)); err == nil && n >= emailPerIPPerHour {
			return "请求太频繁，请稍后再试"
		}
	}
	if n, err := s.db.CountEmailSendsAll(now.Add(-time.Hour)); err == nil && n >= emailGlobalPerHour {
		return "验证码发送太频繁，请稍后再试"
	}
	if n, err := s.db.CountEmailSendsAll(now.Add(-24 * time.Hour)); err == nil && n >= emailGlobalPerDay {
		return "今天的验证码发送量已经用完了，明天再试"
	}
	return ""
}

// newEmailCode 生成 6 位数字验证码。
func newEmailCode() (string, error) {
	buf := make([]byte, 6)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	out := make([]byte, 6)
	for i, b := range buf {
		out[i] = '0' + b%10
	}
	return string(out), nil
}

// hashEmailCode 用发题密钥当盐：库被拖走也反推不出六位数。
func (s *Server) hashEmailCode(email, purpose, code string) string {
	m := hmac.New(sha256.New, s.cfg.PowSeed)
	m.Write([]byte("xcl-email-code"))
	m.Write([]byte{0})
	m.Write([]byte(email))
	m.Write([]byte{0})
	m.Write([]byte(purpose))
	m.Write([]byte{0})
	m.Write([]byte(code))
	return hex.EncodeToString(m.Sum(nil))
}

// consumeEmailCode 校验并作废一条验证码。
//
// 返回 `(errorCode, 给界面看的话)`；errorCode 为空表示通过。失败也要让调用方
// 能直接写回响应，所以文案在这里定，不分散到两个接口里。
func (s *Server) consumeEmailCode(email, purpose, code string, now time.Time) (string, string) {
	code = strings.TrimSpace(code)
	if code == "" {
		return "bad_code", "请填写邮箱验证码"
	}
	hash, expiresAt, attempts, ok, err := s.db.EmailCode(email, purpose)
	if err != nil {
		s.log.Error("读验证码失败", "err", err)
		return "server_error", "服务暂时不可用"
	}
	if !ok || expiresAt <= now.Unix() {
		return "bad_code", "验证码已过期，请重新获取"
	}
	if attempts >= emailMaxAttempts {
		_ = s.db.DeleteEmailCode(email, purpose)
		return "bad_code", "验证码输错次数太多，请重新获取"
	}
	if !hmac.Equal([]byte(hash), []byte(s.hashEmailCode(email, purpose, code))) {
		_ = s.db.BumpEmailCodeAttempts(email, purpose)
		return "bad_code", "验证码不对，请检查邮件"
	}
	return "", ""
}

type passwordResetRequest struct {
	Email    string `json:"email"`
	Code     string `json:"code"`
	Password string `json:"password"`
}

// handlePasswordReset 对应 POST /v1/auth/password/reset。
//
// 走邮箱验证码，不需要旧密码 —— 这正是「找回密码」和「改密码」的区别。
// 重置成功会作废该账号的全部登录态：密码都换了，旧令牌不该还能用。
func (s *Server) handlePasswordReset(w http.ResponseWriter, r *http.Request) {
	var req passwordResetRequest
	if !s.decode(w, r, &req) {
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

	ip := s.clientIP(r)
	now := time.Now()
	if !s.loginLimiter.Allow(ip, now) {
		s.writeError(w, http.StatusTooManyRequests, "rate_limited", "尝试太频繁，请稍后再试")
		return
	}

	codeErr, message := s.consumeEmailCode(email, string(mail.PurposeReset), req.Code, now)
	if codeErr != "" {
		status := http.StatusBadRequest
		if codeErr == "server_error" {
			status = http.StatusInternalServerError
		}
		s.writeError(w, status, codeErr, message)
		return
	}

	user, _, err := s.db.UserByEmail(email)
	if errors.Is(err, store.ErrNotFound) {
		// 已经过了验证码那一关，这里只会是「验证码发出后账号被删」
		s.writeError(w, http.StatusNotFound, "not_found", "账号不存在")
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
	_ = s.db.DeleteEmailCode(email, string(mail.PurposeReset))
	_ = s.db.MarkEmailVerified(user.ID, now)
	_ = s.db.RevokeUserSessions(user.ID)
	_, _ = s.db.RevokeUserYggTokens(user.ID)

	s.log.Info("通过邮箱重置密码", "user", user.Username, "id", user.ID, "ip", ip)
	s.writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// verifyRegisterEmail 供注册接口用：校验邮箱 + 验证码。
//
// 成功时不删码，等账号真的建出来再删 —— 否则重名失败一次，
// 还得重新收一封邮件。
func (s *Server) verifyRegisterEmail(w http.ResponseWriter, email, code string, now time.Time) bool {
	if !s.mail.Enabled() {
		s.writeError(w, http.StatusServiceUnavailable, "mail_unavailable",
			"邮箱验证暂不可用，请联系管理员")
		return false
	}
	if !emailShape.MatchString(email) || len(email) > 254 {
		s.writeError(w, http.StatusBadRequest, "bad_email", "邮箱格式不对")
		return false
	}
	if codeErr, message := s.consumeEmailCode(email, string(mail.PurposeRegister), code, now); codeErr != "" {
		status := http.StatusBadRequest
		if codeErr == "server_error" {
			status = http.StatusInternalServerError
		}
		s.writeError(w, status, codeErr, message)
		return false
	}
	// 邮箱被抢了（并发注册）：直接拒，别建出两个同邮箱账号
	if _, _, err := s.db.UserByEmail(email); err == nil {
		s.writeError(w, http.StatusConflict, "email_taken", "这个邮箱已经注册过了")
		return false
	} else if !errors.Is(err, store.ErrNotFound) {
		s.log.Error("注册查邮箱失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return false
	}
	return true
}
