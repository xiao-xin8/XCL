package api

import (
	"encoding/json"
	"net/http"
	"testing"
)

// 上传 → 出现在「我的素材」→ 公开的也出现在公开列表。
func TestTextureUploadAndList(t *testing.T) {
	h := newHarness(t)
	rec, body := h.register(t, "texuser", "password123")
	if rec.Code != http.StatusOK {
		t.Fatalf("注册失败 %d：%s", rec.Code, rec.Body.String())
	}
	token, _ := body["token"].(string)

	rec = h.uploadMultipart(t, "/v1/account/textures", token,
		map[string]string{"type": "skin", "name": "我的皮肤", "public": "1"}, pngBytes(t, 64, 64))
	if rec.Code != http.StatusOK {
		t.Fatalf("上传失败 %d：%s", rec.Code, rec.Body.String())
	}
	var up struct {
		ID  string `json:"id"`
		URL string `json:"url"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &up)
	if len(up.ID) < 5 || up.ID[0] != 's' {
		t.Fatalf("素材 id 形状不对：%q", up.ID)
	}
	if up.URL == "" {
		t.Fatal("上传后应当返回图片地址")
	}

	// 同一份内容再传一次：幂等，不报错
	rec = h.uploadMultipart(t, "/v1/account/textures", token,
		map[string]string{"type": "skin", "public": "1"}, pngBytes(t, 64, 64))
	if rec.Code != http.StatusOK {
		t.Fatalf("重复上传应当幂等成功，实际 %d", rec.Code)
	}

	rec, out := h.do(t, http.MethodGet, "/v1/account/textures", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("列表失败 %d", rec.Code)
	}
	list, _ := out["textures"].([]any)
	if len(list) != 1 {
		t.Fatalf("我的素材应为 1 条，实际 %d", len(list))
	}

	rec, out = h.do(t, http.MethodGet, "/v1/account/textures?scope=public&type=skin", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("公开列表失败 %d", rec.Code)
	}
	if list, _ := out["textures"].([]any); len(list) != 1 {
		t.Fatalf("公开素材应为 1 条，实际 %d", len(list))
	}
}

// 装备素材：外观接口应当开始下发皮肤地址。
func TestEquipTexture(t *testing.T) {
	h := newHarness(t)
	rec, body := h.register(t, "equipuser", "password123")
	if rec.Code != http.StatusOK {
		t.Fatalf("注册失败 %d", rec.Code)
	}
	token, _ := body["token"].(string)

	rec = h.uploadMultipart(t, "/v1/account/textures", token,
		map[string]string{"type": "skin", "public": "0"}, pngBytes(t, 64, 64))
	if rec.Code != http.StatusOK {
		t.Fatalf("上传失败 %d：%s", rec.Code, rec.Body.String())
	}
	var up struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &up)

	rec, _ = h.do(t, http.MethodPost, "/v1/account/textures/equip",
		map[string]any{"id": up.ID, "model": "slim"}, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("装备失败 %d：%s", rec.Code, rec.Body.String())
	}

	rec, out := h.do(t, http.MethodGet, "/v1/account/appearance", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("读外观失败 %d", rec.Code)
	}
	if out["skinUrl"] == "" || out["skinUrl"] == nil {
		t.Fatal("装备后应当有皮肤地址")
	}
	if out["model"] != "slim" {
		t.Fatalf("模型应为 slim，实际 %v", out["model"])
	}
}

// 别人的私有素材不能穿。
func TestEquipRejectsOthersPrivate(t *testing.T) {
	h := newHarness(t)
	recA, bodyA := h.register(t, "ownera", "password123")
	if recA.Code != http.StatusOK {
		t.Fatalf("注册 A 失败 %d", recA.Code)
	}
	tokenA, _ := bodyA["token"].(string)
	recB, bodyB := h.register(t, "ownerb", "password123")
	if recB.Code != http.StatusOK {
		t.Fatalf("注册 B 失败 %d", recB.Code)
	}
	tokenB, _ := bodyB["token"].(string)

	rec := h.uploadMultipart(t, "/v1/account/textures", tokenA,
		map[string]string{"type": "skin", "public": "0"}, pngBytes(t, 64, 64))
	if rec.Code != http.StatusOK {
		t.Fatalf("上传失败 %d", rec.Code)
	}
	var up struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &up)

	rec, _ = h.do(t, http.MethodPost, "/v1/account/textures/equip", map[string]any{"id": up.ID}, tokenB)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("穿别人的私有素材应当 403，实际 %d", rec.Code)
	}
}

// 已购：加了就有、重复加不重复、非法 id 被拒。
func TestOwnedSkins(t *testing.T) {
	h := newHarness(t)
	rec, body := h.register(t, "ownedsr", "password123")
	if rec.Code != http.StatusOK {
		t.Fatalf("注册失败 %d", rec.Code)
	}
	token, _ := body["token"].(string)

	rec, out := h.do(t, http.MethodPost, "/v1/account/skins/own", map[string]any{"id": "steve"}, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("加已购失败 %d：%s", rec.Code, rec.Body.String())
	}
	rec, out = h.do(t, http.MethodPost, "/v1/account/skins/own", map[string]any{"id": "steve"}, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("重复加应当幂等，实际 %d", rec.Code)
	}
	if list, _ := out["skins"].([]any); len(list) != 1 {
		t.Fatalf("已购应当只有 1 条，实际 %d", len(list))
	}

	rec, _ = h.do(t, http.MethodPost, "/v1/account/skins/own", map[string]any{"id": "../evil"}, token)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("非法 id 应当 400，实际 %d", rec.Code)
	}

	// 站点里真的有带点的素材名（「初音未来Miku 公式服ver.」），
	// 以前被 ContainsAny(".", "/", "\") 一并拦掉，现在只挡路径分隔符和 ".."。
	rec, out = h.do(t, http.MethodPost, "/v1/account/skins/own",
		map[string]any{"id": "初音未来Miku 公式服ver."}, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("带点的素材名应当能加，实际 %d：%s", rec.Code, rec.Body.String())
	}
	if list, _ := out["skins"].([]any); len(list) != 2 {
		t.Fatalf("应当有 2 条已购，实际 %d", len(list))
	}
	rec, _ = h.do(t, http.MethodPost, "/v1/account/skins/own", map[string]any{"id": ".."}, token)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf(`".." 应当 400，实际 %d`, rec.Code)
	}
}
