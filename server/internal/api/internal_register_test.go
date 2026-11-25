package api

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"
)

// 官网要用的三个能力：邮箱登录、内部注册、内部改密。
func TestInternalRegisterAndEmailLogin(t *testing.T) {
	const secret = "s3cret"
	h := newHarnessWith(t, func(c *Config) { c.InternalSecret = secret })
	hdr := map[string]string{"X-XCL-Internal": secret}

	rec := h.doRaw(t, http.MethodPost, "/v1/internal/register", map[string]any{
		"username": "webuser", "email": "web@example.com", "password": "Web#12345",
	}, hdr)
	if rec.Code != http.StatusOK {
		t.Fatalf("内部注册应成功，实际 %d：%s", rec.Code, rec.Body.String())
	}

	// 重名 409
	rec = h.doRaw(t, http.MethodPost, "/v1/internal/register", map[string]any{
		"username": "webuser", "email": "other@example.com", "password": "Web#12345",
	}, hdr)
	if rec.Code != http.StatusConflict {
		t.Fatalf("重名应 409，实际 %d", rec.Code)
	}
	// 重邮箱 409
	rec = h.doRaw(t, http.MethodPost, "/v1/internal/register", map[string]any{
		"username": "webuser2", "email": "web@example.com", "password": "Web#12345",
	}, hdr)
	if rec.Code != http.StatusConflict {
		t.Fatalf("重邮箱应 409，实际 %d", rec.Code)
	}

	// 邮箱登录（官网老账号就是邮箱登录）
	rec, body := h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "web@example.com", "password": "Web#12345",
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("邮箱应能登录，实际 %d：%v", rec.Code, body)
	}
}

func TestInternalVerifyTokenForChat(t *testing.T) {
	const secret = "s3cret"
	h := newHarnessWith(t, func(c *Config) { c.InternalSecret = secret })

	hash, _ := auth.HashPassword("Chat#12345")
	user, err := h.db.CreateUser("chatuser", hash, time.Now())
	if err != nil {
		t.Fatalf("建账号：%v", err)
	}

	// 登录拿到 xcld 签的令牌
	_, body := h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "chatuser", "password": "Chat#12345",
	}, "")
	token, _ := body["token"].(string)
	if token == "" {
		t.Fatal("登录应返回令牌")
	}

	// 内部接口验令牌 → 返回 xcld 的 uuid（改名也不会变）
	rec, _ := h.do(t, http.MethodPost, "/v1/internal/verify-token", map[string]any{
		"token": token,
	}, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("没带密钥应 401，实际 %d", rec.Code)
	}

	res := h.doRaw(t, http.MethodPost, "/v1/internal/verify-token", map[string]any{
		"token": token,
	}, map[string]string{"X-XCL-Internal": secret})
	if res.Code != http.StatusOK {
		t.Fatalf("验令牌应 200，实际 %d：%s", res.Code, res.Body.String())
	}
	var verified struct {
		ID   string `json:"id"`
		Name string `json:"name"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &verified); err != nil {
		t.Fatalf("解析响应：%v", err)
	}
	if verified.ID != user.UUID || verified.Name != "chatuser" {
		t.Fatalf("应返回 xcld 身份，实际 %+v（期望 %s）", verified, user.UUID)
	}
}

func TestInternalPassword(t *testing.T) {
	const secret = "s3cret"
	h := newHarnessWith(t, func(c *Config) { c.InternalSecret = secret })
	hdr := map[string]string{"X-XCL-Internal": secret}

	if rec := h.doRaw(t, http.MethodPost, "/v1/internal/register", map[string]any{
		"username": "pwuser", "email": "pw@example.com", "password": "Old#12345",
	}, hdr); rec.Code != http.StatusOK {
		t.Fatalf("注册应成功，实际 %d", rec.Code)
	}

	// 旧密码错
	rec := h.doRaw(t, http.MethodPost, "/v1/internal/password", map[string]any{
		"account": "pw@example.com", "oldPassword": "nope", "newPassword": "New#12345",
	}, hdr)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("旧密码错应 403，实际 %d", rec.Code)
	}

	// 正常改密（用邮箱定位）
	rec = h.doRaw(t, http.MethodPost, "/v1/internal/password", map[string]any{
		"account": "pw@example.com", "oldPassword": "Old#12345", "newPassword": "New#12345",
	}, hdr)
	if rec.Code != http.StatusOK {
		t.Fatalf("改密应成功，实际 %d：%s", rec.Code, rec.Body.String())
	}

	// 新密码能登，旧密码不能
	if rec, _ := h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "pwuser", "password": "Old#12345",
	}, ""); rec.Code == http.StatusOK {
		t.Fatal("旧密码不应还能登录")
	}
	if rec, _ := h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "pwuser", "password": "New#12345",
	}, ""); rec.Code != http.StatusOK {
		t.Fatalf("新密码应能登录，实际 %d", rec.Code)
	}
}
