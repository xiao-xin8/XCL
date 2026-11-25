package api

import (
	"bytes"
	"crypto"
	"crypto/rsa"
	"crypto/sha1"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"image"
	"image/png"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"
)

// pngBytes 生成一张纯色 PNG，测试里当皮肤/头像用。
func pngBytes(t *testing.T, w, h int) []byte {
	t.Helper()
	var buf bytes.Buffer
	if err := png.Encode(&buf, image.NewRGBA(image.Rect(0, 0, w, h))); err != nil {
		t.Fatalf("编码 PNG：%v", err)
	}
	return buf.Bytes()
}

// uploadMultipart 发一个 multipart 请求（皮肤/头像接口用）。
func (h *harness) uploadMultipart(t *testing.T, path, token string, fields map[string]string, file []byte) *httptest.ResponseRecorder {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)
	for k, v := range fields {
		_ = mw.WriteField(k, v)
	}
	if file != nil {
		fw, err := mw.CreateFormFile("file", "x.png")
		if err != nil {
			t.Fatalf("构造表单：%v", err)
		}
		_, _ = fw.Write(file)
	}
	_ = mw.Close()

	req := httptest.NewRequest(http.MethodPost, path, &body)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	return rec
}

// 这条测的是「传了皮肤 → 游戏客户端拿到的 profile 里真的有可验签的 textures」。
// 缺任何一环（hash 没落库、URL 拼错、签名不对），游戏里就是默认皮肤且不报错。
func TestSkinUploadAppearsInProfile(t *testing.T) {
	h := newHarness(t)
	hash, err := auth.HashPassword("Skin#12345")
	if err != nil {
		t.Fatalf("生成密码：%v", err)
	}
	user, err := h.db.CreateUser("skintest", hash, time.Now())
	if err != nil {
		t.Fatalf("建账号：%v", err)
	}

	_, loginBody := h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "skintest", "password": "Skin#12345",
	}, "")
	token, _ := loginBody["token"].(string)
	if token == "" {
		t.Fatal("登录没拿到令牌")
	}

	// 1. 上传 64×64 皮肤
	rec := h.uploadMultipart(t, "/v1/account/skin", token,
		map[string]string{"type": "skin", "model": "slim"}, pngBytes(t, 64, 64))
	if rec.Code != http.StatusOK {
		t.Fatalf("上传皮肤应成功，实际 %d：%s", rec.Code, rec.Body.String())
	}

	// 2. profile 里必须有 textures 属性
	rec, body := h.do(t, http.MethodGet, "/mcapi/sessionserver/session/minecraft/profile/"+user.UUID, nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("查 profile 应 200，实际 %d", rec.Code)
	}
	props, _ := body["properties"].([]any)
	if len(props) != 1 {
		t.Fatalf("应有 1 个属性（textures），实际 %v", body["properties"])
	}
	p, _ := props[0].(map[string]any)
	value, _ := p["value"].(string)
	sig, _ := p["signature"].(string)
	if value == "" || sig == "" {
		t.Fatalf("textures 必须成对给出 value 与 signature：%v", p)
	}

	// 3. 用 meta 里公布的公钥验签（客户端就是这么做的）
	_, meta := h.do(t, http.MethodGet, "/mcapi/", nil, "")
	pubPEM, _ := meta["signaturePublickey"].(string)
	if err := verifyTexturesProperty(pubPEM, value, sig); err != nil {
		t.Fatalf("签名验不过，客户端会当没有皮肤：%v", err)
	}

	// 4. 解出的 JSON 里要有 SKIN 与 slim 模型
	raw, err := base64.StdEncoding.DecodeString(value)
	if err != nil {
		t.Fatalf("value 不是 base64：%v", err)
	}
	var payload struct {
		ProfileID   string `json:"profileId"`
		ProfileName string `json:"profileName"`
		Textures    struct {
			Skin struct {
				URL      string `json:"url"`
				Metadata struct {
					Model string `json:"model"`
				} `json:"metadata"`
			} `json:"SKIN"`
		} `json:"textures"`
	}
	if err := json.Unmarshal(raw, &payload); err != nil {
		t.Fatalf("value 不是 JSON：%v", err)
	}
	if payload.ProfileID != user.UUID || payload.ProfileName != "skintest" {
		t.Fatalf("属性里的角色信息不对：%+v", payload)
	}
	if payload.Textures.Skin.URL == "" {
		t.Fatalf("缺少 SKIN.url：%s", string(raw))
	}
	// slim 模型必须写进 metadata.model，否则游戏里手臂按 classic 画，贴图错位（不报错）
	if got := payload.Textures.Skin.Metadata.Model; got != "slim" {
		t.Fatalf("上传时选的 slim 没写进 metadata.model：%s", string(raw))
	}

	// 5. 卸下后属性应消失
	rec = h.uploadMultipart(t, "/v1/account/skin", token,
		map[string]string{"type": "skin", "remove": "1"}, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("卸下皮肤应成功，实际 %d", rec.Code)
	}
	_, body = h.do(t, http.MethodGet, "/mcapi/sessionserver/session/minecraft/profile/"+user.UUID, nil, "")
	if props, _ := body["properties"].([]any); len(props) != 0 {
		t.Fatalf("卸下后不应再有属性，实际 %v", props)
	}
}

func TestSkinRejectsBadSize(t *testing.T) {
	h := newHarness(t)
	hash, _ := auth.HashPassword("Skin#12345")
	if _, err := h.db.CreateUser("badskin", hash, time.Now()); err != nil {
		t.Fatalf("建账号：%v", err)
	}
	_, loginBody := h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "badskin", "password": "Skin#12345",
	}, "")
	token, _ := loginBody["token"].(string)

	rec := h.uploadMultipart(t, "/v1/account/skin", token,
		map[string]string{"type": "skin"}, pngBytes(t, 100, 100))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("非规范尺寸应 400，实际 %d", rec.Code)
	}

	// 披风给了方形也应被拒
	rec = h.uploadMultipart(t, "/v1/account/skin", token,
		map[string]string{"type": "cape"}, pngBytes(t, 64, 64))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("披风尺寸不对应 400，实际 %d", rec.Code)
	}
}

func TestAppearanceEndpoint(t *testing.T) {
	h := newHarness(t)
	hash, _ := auth.HashPassword("Skin#12345")
	if _, err := h.db.CreateUser("appear", hash, time.Now()); err != nil {
		t.Fatalf("建账号：%v", err)
	}
	_, loginBody := h.do(t, http.MethodPost, "/v1/auth/login", map[string]any{
		"username": "appear", "password": "Skin#12345",
	}, "")
	token, _ := loginBody["token"].(string)

	rec := h.uploadMultipart(t, "/v1/account/avatar", token, nil, pngBytes(t, 64, 64))
	if rec.Code != http.StatusOK {
		t.Fatalf("上传头像应成功，实际 %d：%s", rec.Code, rec.Body.String())
	}

	rec, body := h.do(t, http.MethodGet, "/v1/account/appearance", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("查外观应 200，实际 %d", rec.Code)
	}
	if body["avatarUrl"] == "" {
		t.Fatalf("头像上传后应有 avatarUrl：%v", body)
	}
}

// verifyTexturesProperty 用 PEM 公钥验证 textures 属性的签名，模拟客户端行为。
func verifyTexturesProperty(pubPEM, value, signature string) error {
	block, _ := pem.Decode([]byte(pubPEM))
	if block == nil {
		return errNoBlock
	}
	pubAny, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return err
	}
	pub, ok := pubAny.(*rsa.PublicKey)
	if !ok {
		return errNoBlock
	}
	sig, err := base64.StdEncoding.DecodeString(signature)
	if err != nil {
		return err
	}
	digest := sha1.Sum([]byte(value))
	return rsa.VerifyPKCS1v15(pub, crypto.SHA1, digest[:], sig)
}

var errNoBlock = &pemError{}

type pemError struct{}

func (*pemError) Error() string { return "公钥格式不对" }
