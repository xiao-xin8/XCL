package api

import (
	"net/http"
	"testing"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"
)

// 改密的三个不变量：旧密码必须对、改完自己还能用、别的会话全断。
func TestChangePassword(t *testing.T) {
	h := newHarness(t)
	hash, err := auth.HashPassword("Old#12345")
	if err != nil {
		t.Fatalf("生成密码哈希：%v", err)
	}
	if _, err := h.db.CreateUser("changepw", hash, time.Now()); err != nil {
		t.Fatalf("建账号：%v", err)
	}

	// 两个设备各登一次
	_, a := h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "changepw", "password": "Old#12345",
	}, "")
	tokenA, _ := a["token"].(string)
	_, b := h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "changepw", "password": "Old#12345",
	}, "")
	tokenB, _ := b["token"].(string)
	if tokenA == "" || tokenB == "" {
		t.Fatalf("两次登录都应成功：%v %v", a, b)
	}

	// 旧密码错 → 403
	rec, _ := h.do(t, http.MethodPost, "/v1/auth/password", map[string]any{
		"oldPassword": "wrong", "newPassword": "New#12345",
	}, tokenA)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("旧密码错应 403，实际 %d", rec.Code)
	}

	// 正常改密
	rec, _ = h.do(t, http.MethodPost, "/v1/auth/password", map[string]any{
		"oldPassword": "Old#12345", "newPassword": "New#12345",
	}, tokenA)
	if rec.Code != http.StatusOK {
		t.Fatalf("改密应成功，实际 %d：%s", rec.Code, rec.Body.String())
	}

	// 自己这台仍可用
	rec, _ = h.do(t, http.MethodGet, "/v1/auth/me", nil, tokenA)
	if rec.Code != http.StatusOK {
		t.Fatalf("改密的这台设备不该被踢，实际 %d", rec.Code)
	}
	// 另一台被踢
	rec, _ = h.do(t, http.MethodGet, "/v1/auth/me", nil, tokenB)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("其它会话应失效，实际 %d", rec.Code)
	}

	// 旧密码登不进、新密码能登
	rec, _ = h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "changepw", "password": "Old#12345",
	}, "")
	if rec.Code == http.StatusOK {
		t.Fatal("旧密码不应还能登录")
	}
	rec, _ = h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "changepw", "password": "New#12345",
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("新密码应能登录，实际 %d", rec.Code)
	}
}
