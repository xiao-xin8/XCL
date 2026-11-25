package api

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

// registerWith 用指定邮箱走一遍注册（验证码直接写库，不发真邮件）。
func registerWith(t *testing.T, h *harness, username, email, password string) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	h.seedEmailCode(t, email, "register", "246810")
	return h.do(t, http.MethodPost, "/v1/auth/register", map[string]any{
		"username":  username,
		"password":  password,
		"email":     email,
		"emailCode": "246810",
		"captcha":   h.captchaProof(t),
	}, "")
}

// 注册必须带邮箱和验证码：没有邮箱的账号找不回密码。
func TestRegisterRequiresEmail(t *testing.T) {
	h := newHarness(t)

	rec, out := h.do(t, http.MethodPost, "/v1/auth/register", map[string]any{
		"username": "noemail", "password": "password123",
		"captcha": h.captchaProof(t),
	}, "")
	if rec.Code != http.StatusBadRequest || out["code"] != "bad_email" {
		t.Fatalf("缺邮箱应当 400 bad_email，实际 %d %v", rec.Code, out["code"])
	}

	h.seedEmailCode(t, "noarchcode@example.com", "register", "246810")
	rec, out = h.do(t, http.MethodPost, "/v1/auth/register", map[string]any{
		"username": "nocode", "password": "password123",
		"email": "noarchcode@example.com",
		"captcha": h.captchaProof(t),
	}, "")
	if rec.Code != http.StatusBadRequest || out["code"] != "bad_code" {
		t.Fatalf("缺验证码应当 400 bad_code，实际 %d %v", rec.Code, out["code"])
	}
}

// 验证码必须是 6 位数字里对得上的那个：错的不能放过。
func TestRegisterRejectsWrongEmailCode(t *testing.T) {
	h := newHarness(t)
	email := "wrongcode@example.com"
	h.seedEmailCode(t, email, "register", "246810")

	rec, out := h.do(t, http.MethodPost, "/v1/auth/register", map[string]any{
		"username": "wrongcode", "password": "password123",
		"email": email, "emailCode": "000000",
		"captcha": h.captchaProof(t),
	}, "")
	if rec.Code != http.StatusBadRequest || out["code"] != "bad_code" {
		t.Fatalf("错码应当 400，实际 %d %v", rec.Code, out["code"])
	}
}

// 验证码只能用一次：注册成功后再拿同一份码注册第二个号必须失败。
func TestEmailCodeIsOneTime(t *testing.T) {
	h := newHarness(t)
	email := "onetime@example.com"
	h.seedEmailCode(t, email, "register", "135790")

	rec, _ := h.do(t, http.MethodPost, "/v1/auth/register", map[string]any{
		"username": "onetime", "password": "password123",
		"email": email, "emailCode": "135790",
		"captcha": h.captchaProof(t),
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("首次注册应当成功，实际 %d：%s", rec.Code, rec.Body.String())
	}

	rec, out := h.do(t, http.MethodPost, "/v1/auth/register", map[string]any{
		"username": "onetime2", "password": "password123",
		"email": email, "emailCode": "135790",
		"captcha": h.captchaProof(t),
	}, "")
	if rec.Code != http.StatusBadRequest || out["code"] != "bad_code" {
		t.Fatalf("同一份码不该还能用，实际 %d %v", rec.Code, out["code"])
	}
}

// 找回密码：邮箱 + 验证码就能换新密码，旧密码与旧登录态同时作废。
func TestPasswordResetFlow(t *testing.T) {
	h := newHarness(t)
	const email = "reset@example.com"
	const oldPassword = "oldpassword1"
	const newPassword = "newpassword2"

	rec, body := registerWith(t, h, "resetuser", email, oldPassword)
	if rec.Code != http.StatusOK {
		t.Fatalf("注册应当成功，实际 %d：%s", rec.Code, rec.Body.String())
	}
	oldToken, _ := body["token"].(string)
	if oldToken == "" {
		t.Fatal("注册应当返回令牌")
	}

	// 没验证码不给改
	rec, out := h.do(t, http.MethodPost, "/v1/auth/password/reset", map[string]any{
		"email": email, "code": "000000", "password": newPassword,
	}, "")
	if rec.Code != http.StatusBadRequest || out["code"] != "bad_code" {
		t.Fatalf("错码应当 400，实际 %d %v", rec.Code, out["code"])
	}

	h.seedEmailCode(t, email, "reset", "975310")
	rec, _ = h.do(t, http.MethodPost, "/v1/auth/password/reset", map[string]any{
		"email": email, "code": "975310", "password": newPassword,
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("重置应当成功，实际 %d：%s", rec.Code, rec.Body.String())
	}

	// 旧密码失效、新密码可用
	rec, _ = h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "resetuser", "password": oldPassword,
	}, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("旧密码应当失效，实际 %d", rec.Code)
	}
	rec, _ = h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "resetuser", "password": newPassword,
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("新密码应当能登录，实际 %d", rec.Code)
	}

	// 改密后旧令牌必须作废
	rec, _ = h.do(t, http.MethodGet, "/v1/auth/me", nil, oldToken)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("重置密码后旧登录态应当失效，实际 %d", rec.Code)
	}
}

// 连错 5 次就把这条码作废，逼着重新收信 —— 防六位数被逐个试。
func TestEmailCodeAttemptsLimit(t *testing.T) {
	h := newHarness(t)
	email := "attempts@example.com"
	h.seedEmailCode(t, email, "register", "112233")

	for i := 0; i < emailMaxAttempts; i++ {
		h.do(t, http.MethodPost, "/v1/auth/register", map[string]any{
			"username": "attempts", "password": "password123",
			"email": email, "emailCode": "999999",
			"captcha": h.captchaProof(t),
		}, "")
	}

	// 次数用完之后，连正确的码也不该放行
	rec, out := h.do(t, http.MethodPost, "/v1/auth/register", map[string]any{
		"username": "attempts", "password": "password123",
		"email": email, "emailCode": "112233",
		"captcha": h.captchaProof(t),
	}, "")
	if rec.Code != http.StatusBadRequest || out["code"] != "bad_code" {
		t.Fatalf("超限之后应当拒绝，实际 %d %v", rec.Code, out["code"])
	}
	if _, _, _, ok, _ := h.db.EmailCode(email, "register"); ok {
		t.Fatal("超限后验证码应当被删掉")
	}
}

// 没配发信密钥时，发信接口必须明确拒绝，而不是假装发出去了。
func TestEmailCodeWithoutMailerIsRejected(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) {
		c.ResendKey = ""
		c.ResendFrom = ""
	})
	rec, out := h.do(t, http.MethodPost, "/v1/auth/email/code", map[string]any{
		"email":   "someone@example.com",
		"purpose": "register",
		"captcha": h.captchaProof(t),
	}, "")
	if rec.Code != http.StatusServiceUnavailable || out["code"] != "mail_unavailable" {
		t.Fatalf("没配发信应当 503，实际 %d %v", rec.Code, out["code"])
	}
}

// 邮箱规范化：大小写与空格不影响比对。
func TestNormalizeEmail(t *testing.T) {
	if got := normalizeEmail("  Player@Example.COM "); got != "player@example.com" {
		t.Fatalf("规范化结果不对：%q", got)
	}
	if emailShape.MatchString("no-at-sign") || emailShape.MatchString("a@b") {
		t.Fatal("明显不是邮箱的字符串不该通过格式校验")
	}
}

// ---------- 官网代理用的内部接口 ----------

// 内部接口没带共享密钥时，等同于不存在 / 无权限。
func TestInternalEmailRequiresSecret(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.InternalSecret = "s3cret" })

	rec, _ := h.do(t, http.MethodPost, "/v1/internal/email/code", map[string]any{
		"email": "a@example.com", "purpose": "register",
	}, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("没带密钥应当 401，实际 %d", rec.Code)
	}

	// 没配密钥时接口整体 404（当作不存在）
	h2 := newHarness(t)
	rec, _ = h2.do(t, http.MethodPost, "/v1/internal/email/code", map[string]any{
		"email": "a@example.com",
	}, "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("没配密钥应当 404，实际 %d", rec.Code)
	}
}

// 官网代发：确实会调发信服务，且收件人是那个邮箱。
func TestInternalEmailCodeSends(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.InternalSecret = "s3cret" })

	rec := h.doRaw(t, http.MethodPost, "/v1/internal/email/code",
		map[string]any{"email": "Proxy@Example.com", "purpose": "register"},
		map[string]string{"X-XCL-Internal": "s3cret"})
	if rec.Code != http.StatusOK {
		t.Fatalf("代发应当成功，实际 %d：%s", rec.Code, rec.Body.String())
	}
	if h.mailer.count() != 1 {
		t.Fatalf("应当发了一封，实际 %d", h.mailer.count())
	}
	if got := h.mailer.lastTo(); got != "proxy@example.com" {
		t.Fatalf("收件人应为规范化后的邮箱，实际 %q", got)
	}
}

// 校验接口：对一次算过，同一份码第二次必须失败。
func TestInternalEmailVerify(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.InternalSecret = "s3cret" })
	email := "verify@example.com"
	h.seedEmailCode(t, email, "register", "445566")

	headers := map[string]string{"X-XCL-Internal": "s3cret"}
	rec := h.doRaw(t, http.MethodPost, "/v1/internal/email/verify",
		map[string]any{"email": email, "purpose": "register", "code": "445566"}, headers)
	if rec.Code != http.StatusOK {
		t.Fatalf("正确验证码应当通过，实际 %d：%s", rec.Code, rec.Body.String())
	}

	rec = h.doRaw(t, http.MethodPost, "/v1/internal/email/verify",
		map[string]any{"email": email, "purpose": "register", "code": "445566"}, headers)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("同一份码不该能验第二次，实际 %d", rec.Code)
	}
}

// 官网找回密码：内部接口一步搞定，旧密码与旧登录态同时作废。
func TestInternalPasswordReset(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.InternalSecret = "s3cret" })
	const email = "proxyreset@example.com"
	const oldPassword = "oldpassword1"
	const newPassword = "newpassword2"

	rec, body := registerWith(t, h, "proxyreset", email, oldPassword)
	if rec.Code != http.StatusOK {
		t.Fatalf("注册应当成功，实际 %d：%s", rec.Code, rec.Body.String())
	}
	oldToken, _ := body["token"].(string)
	h.seedEmailCode(t, email, "reset", "778899")

	rec = h.doRaw(t, http.MethodPost, "/v1/internal/password/reset",
		map[string]any{"email": email, "code": "778899", "password": newPassword},
		map[string]string{"X-XCL-Internal": "s3cret"})
	if rec.Code != http.StatusOK {
		t.Fatalf("重置应当成功，实际 %d：%s", rec.Code, rec.Body.String())
	}

	rec, _ = h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "proxyreset", "password": newPassword,
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("新密码应当能登录，实际 %d", rec.Code)
	}
	rec, _ = h.do(t, http.MethodGet, "/v1/auth/me", nil, oldToken)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("旧登录态应当失效，实际 %d", rec.Code)
	}
}
