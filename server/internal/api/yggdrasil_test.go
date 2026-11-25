package api

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"image"
	"image/png"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"
	"github.com/xin-craft/xcl-server/internal/store"
	"github.com/xin-craft/xcl-server/internal/texture"
)

// 走一遍真实链路：登录拿令牌 → 查角色 → join → 服务端 hasJoined → 刷新令牌。
// 这条链路就是 MC 客户端进服的完整握手，少一步玩家就进不去。
func TestYggdrasilLoginFlow(t *testing.T) {
	h := newHarness(t)
	const name = "xiaoxin"
	const password = "Test#123456"

	hash, err := auth.HashPassword(password)
	if err != nil {
		t.Fatalf("生成密码哈希：%v", err)
	}
	if _, err := h.db.CreateUser(name, hash, time.Now()); err != nil {
		t.Fatalf("建账号：%v", err)
	}

	// 1. authenticate
	rec, body := h.do(t, http.MethodPost, "/mcapi/authserver/authenticate", map[string]any{
		"username":    name,
		"password":    password,
		"clientToken": "client-abc",
		"agent":       map[string]any{"name": "Minecraft", "version": 1},
		"requestUser": true,
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("authenticate 应 200，实际 %d：%v", rec.Code, body)
	}
	token, _ := body["accessToken"].(string)
	if token == "" {
		t.Fatalf("没拿到 accessToken：%v", body)
	}
	sel, _ := body["selectedProfile"].(map[string]any)
	wantUUID := auth.OfflineUUID(name)
	if sel == nil || sel["id"] != wantUUID {
		t.Fatalf("角色 UUID 应为离线规则算出的 %s，实际 %v", wantUUID, sel)
	}
	if sel["name"] != name {
		t.Fatalf("角色名应为 %s，实际 %v", name, sel["name"])
	}

	// 2. 查角色
	rec, body = h.do(t, http.MethodGet, "/mcapi/sessionserver/session/minecraft/profile/"+wantUUID, nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("profile 应 200，实际 %d", rec.Code)
	}
	if body["name"] != name {
		t.Fatalf("profile 名字不对：%v", body)
	}

	// 3. validate
	rec, _ = h.do(t, http.MethodPost, "/mcapi/authserver/validate", map[string]any{"accessToken": token}, "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("validate 应 204，实际 %d", rec.Code)
	}

	// 4. join + hasJoined：服务端凭 username + serverId 认领玩家
	const serverID = "srv-xyz"
	rec, _ = h.do(t, http.MethodPost, "/mcapi/sessionserver/session/minecraft/join", map[string]any{
		"accessToken":     token,
		"selectedProfile": wantUUID,
		"serverId":        serverID,
	}, "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("join 应 204，实际 %d", rec.Code)
	}
	rec, body = h.do(t, http.MethodGet,
		fmt.Sprintf("/mcapi/sessionserver/session/minecraft/hasJoined?username=%s&serverId=%s", name, serverID), nil, "")
	if rec.Code != http.StatusOK || body["id"] != wantUUID {
		t.Fatalf("hasJoined 应返回该角色，实际 %d %v", rec.Code, body)
	}

	// 5. 握手是一次性的：同一 serverId 不能再用
	rec, _ = h.do(t, http.MethodGet,
		fmt.Sprintf("/mcapi/sessionserver/session/minecraft/hasJoined?username=%s&serverId=%s", name, serverID), nil, "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("hasJoined 第二次应 204（一次性），实际 %d", rec.Code)
	}

	// 6. refresh 后旧令牌必须失效
	rec, body = h.do(t, http.MethodPost, "/mcapi/authserver/refresh", map[string]any{
		"accessToken": token,
		"clientToken": "client-abc",
		"requestUser": true,
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("refresh 应 200，实际 %d：%v", rec.Code, body)
	}
	newToken, _ := body["accessToken"].(string)
	if newToken == "" || newToken == token {
		t.Fatalf("refresh 应换一张新令牌")
	}
	// requestUser=true 时也要回 user 对象，和 authenticate 保持一致
	if u, _ := body["user"].(map[string]any); u == nil || u["id"] == "" {
		t.Fatalf("refresh 带 requestUser 时应返回 user：%v", body)
	}
	rec, _ = h.do(t, http.MethodPost, "/mcapi/authserver/validate", map[string]any{"accessToken": token}, "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("旧令牌应失效（403），实际 %d", rec.Code)
	}
	rec, _ = h.do(t, http.MethodPost, "/mcapi/authserver/validate", map[string]any{"accessToken": newToken}, "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("新令牌应有效（204），实际 %d", rec.Code)
	}
}

func TestYggdrasilRejectsBadPassword(t *testing.T) {
	h := newHarness(t)
	hash, _ := auth.HashPassword("Right#123")
	if _, err := h.db.CreateUser("WASD", hash, time.Now()); err != nil {
		t.Fatalf("建账号：%v", err)
	}

	rec, body := h.do(t, http.MethodPost, "/mcapi/authserver/authenticate", map[string]any{
		"username": "WASD",
		"password": "wrong-password",
	}, "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("错密码应 403，实际 %d", rec.Code)
	}
	if body["error"] != "ForbiddenOperationException" {
		t.Fatalf("错误类型应符合 Yggdrasil 约定，实际 %v", body["error"])
	}

	// 不存在的账号要和密码错长得一模一样，别泄露「这个号注册过没有」
	rec2, body2 := h.do(t, http.MethodPost, "/mcapi/authserver/authenticate", map[string]any{
		"username": "nobody",
		"password": "wrong-password",
	}, "")
	if rec2.Code != rec.Code || body2["errorMessage"] != body["errorMessage"] {
		t.Fatalf("不存在账号与错密码的响应应一致：%d/%v vs %d/%v",
			rec.Code, body, rec2.Code, body2)
	}
}

func TestYggTextureServing(t *testing.T) {
	dir := t.TempDir()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("生成密钥：%v", err)
	}
	seed := make([]byte, 32)
	if _, err := rand.Read(seed); err != nil {
		t.Fatalf("生成 seed：%v", err)
	}
	db, err := store.Open(dir + "/xcl.db")
	if err != nil {
		t.Fatalf("打开数据库：%v", err)
	}
	t.Cleanup(func() { _ = db.Close() })

	srv := New(Config{SignKey: priv, PowSeed: seed, StateDir: dir}, db)
	h := &harness{handler: srv.Handler(), db: db, priv: priv}

	// 造一张 64×64 的皮肤塞进内容寻址目录
	img := image.NewRGBA(image.Rect(0, 0, 64, 64))
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("编码 PNG：%v", err)
	}
	hash, err := texture.Save(filepath.Join(dir, "skins"), buf.Bytes())
	if err != nil {
		t.Fatalf("保存皮肤：%v", err)
	}

	rec, _ := h.do(t, http.MethodGet, "/mcapi/textures/"+hash[:2]+"/"+hash+".png", nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("皮肤应可下载，实际 %d", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); ct != "image/png" {
		t.Fatalf("Content-Type 应为 image/png，实际 %q", ct)
	}
	if cc := rec.Header().Get("Cache-Control"); !strings.Contains(cc, "immutable") {
		t.Fatalf("内容寻址的资源应给长缓存，实际 %q", cc)
	}

	// 前缀和 hash 对不上：不能顺着目录爬出去
	rec, _ = h.do(t, http.MethodGet, "/mcapi/textures/zz/"+hash+".png", nil, "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("前缀不符应 404，实际 %d", rec.Code)
	}
	rec, _ = h.do(t, http.MethodGet, "/mcapi/textures/"+hash[:2]+"/"+strings.Repeat("a", 64)+".png", nil, "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("不存在的图应 404，实际 %d", rec.Code)
	}
}

// 改名的核心不变量：名字变了，UUID 不变。
// 服务器侧按 UUID 存玩家数据，UUID 一变领地/经济就认不出人了。
func TestYggRenameKeepsUUID(t *testing.T) {
	h := newHarness(t)
	const name = "old_name"
	const password = "Rename#123"

	hash, err := auth.HashPassword(password)
	if err != nil {
		t.Fatalf("生成密码哈希：%v", err)
	}
	user, err := h.db.CreateUser(name, hash, time.Now())
	if err != nil {
		t.Fatalf("建账号：%v", err)
	}
	oldUUID := user.UUID
	if oldUUID == "" {
		t.Fatal("建号时必须落下 UUID")
	}

	if err := h.db.RenameUser(user.ID, "new_name"); err != nil {
		t.Fatalf("改名：%v", err)
	}

	// 1. 用旧 UUID 查角色，应返回新名字
	rec, body := h.do(t, http.MethodGet, "/mcapi/sessionserver/session/minecraft/profile/"+oldUUID, nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("按旧 UUID 应能查到角色，实际 %d", rec.Code)
	}
	if body["name"] != "new_name" {
		t.Fatalf("名字应已更新，实际 %v", body["name"])
	}
	if body["id"] != oldUUID {
		t.Fatalf("UUID 不能变，实际 %v", body["id"])
	}

	// 2. 用新名字重新登录，selectedProfile 仍是同一个 UUID
	rec, body = h.do(t, http.MethodPost, "/mcapi/authserver/authenticate", map[string]any{
		"username":    "new_name",
		"password":    password,
		"clientToken": "c1",
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("新名字应能登录，实际 %d：%v", rec.Code, body)
	}
	sel, _ := body["selectedProfile"].(map[string]any)
	if sel == nil || sel["id"] != oldUUID || sel["name"] != "new_name" {
		t.Fatalf("登录后角色应为 new_name/%s，实际 %v", oldUUID, sel)
	}

	// 3. 旧名字不能再登录
	rec, _ = h.do(t, http.MethodPost, "/mcapi/authserver/authenticate", map[string]any{
		"username": name,
		"password": password,
	}, "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("旧名字应登不进去，实际 %d", rec.Code)
	}
}

func TestYggMeta(t *testing.T) {
	h := newHarness(t)
	rec, body := h.do(t, http.MethodGet, "/mcapi/", nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("根路径应 200（authlib-injector 发现入口），实际 %d", rec.Code)
	}
	if rec.Header().Get("x-authlib-injector-api-location") == "" {
		t.Fatal("缺少 x-authlib-injector-api-location 响应头")
	}
	meta, _ := body["meta"].(map[string]any)
	if meta == nil || meta["implementationName"] != "xcld" {
		t.Fatalf("meta 不对：%v", body)
	}
	if _, ok := meta["links"].(map[string]any); !ok {
		t.Fatalf("meta 缺少 links（客户端用它给「注册」按钮找地址）：%v", meta)
	}
	if doms, _ := body["skinDomains"].([]any); len(doms) == 0 {
		t.Fatalf("skinDomains 不能为空，否则客户端拒绝加载我们的皮肤：%v", body)
	}
	// 皮肤签名公钥：没有它客户端一律不画皮肤，而且不会报错
	pub, _ := body["signaturePublickey"].(string)
	if !strings.Contains(pub, "BEGIN PUBLIC KEY") {
		t.Fatalf("signaturePublickey 应是 PEM 公钥，实际 %q", pub)
	}
	if list, _ := body["signaturePublickeys"].([]any); len(list) != 1 {
		t.Fatalf("signaturePublickeys 应有一把，实际 %v", body["signaturePublickeys"])
	}
}

func TestYggPublicKeys(t *testing.T) {
	h := newHarness(t)
	rec, body := h.do(t, http.MethodGet, "/mcapi/minecraftservices/publickeys", nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("publickeys 应 200，实际 %d", rec.Code)
	}
	keys, _ := body["profilePropertyKeys"].([]any)
	if len(keys) != 1 {
		t.Fatalf("profilePropertyKeys 应有一把：%v", body)
	}
	first, _ := keys[0].(map[string]any)
	if !strings.Contains(fmt.Sprint(first["publicKey"]), "BEGIN PUBLIC KEY") {
		t.Fatalf("公钥格式不对：%v", first)
	}
	if _, ok := body["playerCertificateKeys"]; !ok {
		t.Fatalf("playerCertificateKeys 字段必须存在（可为空数组）：%v", body)
	}
}

// 已登录的 XCL 会话可以直接换一张 MC 令牌：客户端把 XCL 账号当游戏账号用时
// 不该再问一次密码，也不该在本地留一份密码。
func TestIssueYggFromSession(t *testing.T) {
	h := newHarness(t)
	hash, err := auth.HashPassword("password123")
	if err != nil {
		t.Fatalf("生成密码哈希：%v", err)
	}
	user, err := h.db.CreateUser("xiaoxin", hash, time.Now())
	if err != nil {
		t.Fatalf("建账号：%v", err)
	}

	rec, login := h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "xiaoxin", "password": "password123",
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("登录应当成功，实际 %d：%s", rec.Code, rec.Body.String())
	}
	session, _ := login["token"].(string)

	rec, body := h.do(t, http.MethodPost, "/v1/auth/yggdrasil", map[string]any{}, session)
	if rec.Code != http.StatusOK {
		t.Fatalf("换令牌应当成功，实际 %d：%s", rec.Code, rec.Body.String())
	}
	access, _ := body["accessToken"].(string)
	if access == "" {
		t.Fatal("accessToken 不能为空")
	}
	profile, _ := body["selectedProfile"].(map[string]any)
	if profile["id"] != user.UUID {
		t.Fatalf("角色 UUID 应当和账号一致：%v", profile)
	}
	if profile["name"] != "xiaoxin" {
		t.Fatalf("角色名应当和账号一致：%v", profile)
	}

	// 签出来的必须是真的 MC 令牌，能过 Yggdrasil 校验
	rec, _ = h.do(t, http.MethodPost, "/mcapi/authserver/validate", map[string]any{
		"accessToken": access,
	}, "")
	if rec.Code != http.StatusNoContent {
		t.Fatalf("新令牌应当有效，实际 %d", rec.Code)
	}

	// 没会话就没有令牌
	rec, _ = h.do(t, http.MethodPost, "/v1/auth/yggdrasil", map[string]any{}, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("未登录应当 401，实际 %d", rec.Code)
	}
}
