package api

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"
	"github.com/xin-craft/xcl-server/internal/store"
)

// newHarnessWith 起一个带自定义配置的 server（内部接口、CORS 都要配）。
func newHarnessWith(t *testing.T, mutate func(*Config)) *harness {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("生成密钥：%v", err)
	}
	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		t.Fatalf("生成 seed：%v", err)
	}
	dir := t.TempDir()
	db, err := store.Open(dir + "/xcl.db")
	if err != nil {
		t.Fatalf("打开数据库：%v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	fake := &fakeMailer{}
	cfg := Config{
		SignKey:               priv,
		PowSeed:               seed,
		StateDir:              dir,
		RegisterPerHour:       100,
		LoginPerMinute:        100,
		LoginPerUserPerMinute: 100,
		// 注册要求邮箱验证；发信打到本地假服务，绝不真发
		ResendKey:      "test-key",
		ResendFrom:     "XCL <no-reply@example.com>",
		ResendEndpoint: mailEndpoint(t, fake),
	}
	if mutate != nil {
		mutate(&cfg)
	}
	srv := New(cfg, db)
	return &harness{handler: srv.Handler(), db: db, priv: priv, srv: srv, mailer: fake}
}

// doRaw 带自定义请求头（内部接口要密钥、CORS 要 Origin）。
func (h *harness) doRaw(t *testing.T, method, path string, body any, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var reader *bytes.Reader
	if body == nil {
		reader = bytes.NewReader(nil)
	} else {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("序列化：%v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, reader)
	req.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	return rec
}

func TestInternalRenameDisabledWithoutSecret(t *testing.T) {
	h := newHarnessWith(t, nil)
	rec := h.doRaw(t, http.MethodPost, "/v1/internal/rename",
		map[string]any{"username": "xiaoxin", "newName": "xiaoxin2"}, nil)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("没配密钥时应 404（接口等于不存在），实际 %d", rec.Code)
	}
}

func TestInternalRenameRejectsBadSecret(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.InternalSecret = "s3cret" })
	rec := h.doRaw(t, http.MethodPost, "/v1/internal/rename",
		map[string]any{"username": "xiaoxin", "newName": "xiaoxin2"},
		map[string]string{"X-XCL-Internal": "wrong"})
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("密钥不对应 401，实际 %d", rec.Code)
	}
}

func TestInternalRenameFlow(t *testing.T) {
	const secret = "s3cret"
	h := newHarnessWith(t, func(c *Config) { c.InternalSecret = secret })

	hash, err := auth.HashPassword("Rename#123")
	if err != nil {
		t.Fatalf("生成密码哈希：%v", err)
	}
	user, err := h.db.CreateUser("oldname", hash, time.Now())
	if err != nil {
		t.Fatalf("建账号：%v", err)
	}
	// 先拿一张 MC 令牌，改名后它必须失效
	rec, body := h.do(t, http.MethodPost, "/mcapi/authserver/authenticate", map[string]any{
		"username": "oldname", "password": "Rename#123",
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("改名前应能登录，实际 %d", rec.Code)
	}
	token, _ := body["accessToken"].(string)

	// 1. 正常改名
	rec = h.doRaw(t, http.MethodPost, "/v1/internal/rename",
		map[string]any{"profileId": user.UUID, "newName": "newname"},
		map[string]string{"X-XCL-Internal": secret})
	if rec.Code != http.StatusOK {
		t.Fatalf("改名应成功，实际 %d：%s", rec.Code, rec.Body.String())
	}

	// 2. 改名后旧 MC 令牌立即失效（否则玩家会用旧名字的令牌继续进服）
	rec, _ = h.do(t, http.MethodPost, "/mcapi/authserver/validate", map[string]any{"accessToken": token}, "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("改名后旧令牌应失效，实际 %d", rec.Code)
	}

	// 3. 幂等：同名再调一次返回 changed=false，不报错
	rec = h.doRaw(t, http.MethodPost, "/v1/internal/rename",
		map[string]any{"username": "newname", "newName": "newname"},
		map[string]string{"X-XCL-Internal": secret})
	if rec.Code != http.StatusOK {
		t.Fatalf("同名应幂等成功，实际 %d", rec.Code)
	}

	// 4. 撞名返回 409
	hash2, _ := auth.HashPassword("Other#123")
	if _, err := h.db.CreateUser("taken", hash2, time.Now()); err != nil {
		t.Fatalf("建第二个账号：%v", err)
	}
	rec = h.doRaw(t, http.MethodPost, "/v1/internal/rename",
		map[string]any{"username": "newname", "newName": "taken"},
		map[string]string{"X-XCL-Internal": secret})
	if rec.Code != http.StatusConflict {
		t.Fatalf("撞名应 409，实际 %d", rec.Code)
	}

	// 5. 非法名字（MC 规则）返回 400
	rec = h.doRaw(t, http.MethodPost, "/v1/internal/rename",
		map[string]any{"username": "newname", "newName": "bad-name"},
		map[string]string{"X-XCL-Internal": secret})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("非法名字应 400，实际 %d", rec.Code)
	}
}

func TestCORSAllowlist(t *testing.T) {
	const origin = "https://site.example.com"
	h := newHarnessWith(t, func(c *Config) { c.CORSOrigins = []string{origin} })

	// 允许的来源：带上允许头，且允许带凭据
	rec := h.doRaw(t, http.MethodGet, "/v1/health", nil, map[string]string{"Origin": origin})
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != origin {
		t.Fatalf("白名单来源应回 ACAO，实际 %q", got)
	}
	if got := rec.Header().Get("Access-Control-Allow-Credentials"); got != "true" {
		t.Fatalf("应允许带凭据，实际 %q", got)
	}

	// 预检必须由中间件直接 204，不能落到业务上变 405
	rec = h.doRaw(t, http.MethodOptions, "/v1/auth/login", nil, map[string]string{
		"Origin":                        origin,
		"Access-Control-Request-Method": "POST",
	})
	if rec.Code != http.StatusNoContent {
		t.Fatalf("预检应 204，实际 %d", rec.Code)
	}

	// 不在白名单：不给允许头
	rec = h.doRaw(t, http.MethodGet, "/v1/health", nil, map[string]string{"Origin": "https://evil.example.com"})
	if got := rec.Header().Get("Access-Control-Allow-Origin"); got != "" {
		t.Fatalf("非白名单来源不应拿到 ACAO，实际 %q", got)
	}
}
