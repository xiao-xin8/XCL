package api

import (
	"net/http"
	"testing"
	"time"
)

// 签到：+5，当天第二次是 already，不会重复加分。
func TestCheckinFlow(t *testing.T) {
	h := newHarness(t)
	rec, body := h.register(t, "pointuser", "password123")
	if rec.Code != http.StatusOK {
		t.Fatalf("注册失败 %d", rec.Code)
	}
	token, _ := body["token"].(string)

	rec, out := h.do(t, http.MethodPost, "/v1/points/checkin", map[string]any{}, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("签到失败 %d：%s", rec.Code, rec.Body.String())
	}
	if out["ok"] != true || out["gained"] != float64(5) {
		t.Fatalf("首次签到应为 +5，实际 %v", out)
	}

	rec, out = h.do(t, http.MethodPost, "/v1/points/checkin", map[string]any{}, token)
	if rec.Code != http.StatusOK || out["already"] != true {
		t.Fatalf("当天重复签到应当 already，实际 %v", out)
	}

	rec, out = h.do(t, http.MethodGet, "/v1/points", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("读积分失败 %d", rec.Code)
	}
	if out["points"] != float64(5) || out["todayCheckedIn"] != true {
		t.Fatalf("余额应为 5 且今天已签，实际 %v", out)
	}
}

// 兑换：扣分 + 入背包是一个事务，余额不足时什么都不写。
func TestRedeemFlow(t *testing.T) {
	h := newHarness(t)
	rec, body := h.register(t, "buyer", "password123")
	if rec.Code != http.StatusOK {
		t.Fatalf("注册失败 %d", rec.Code)
	}
	token, _ := body["token"].(string)

	// 没钱先兑换：应当 400 且不产生背包记录
	rec, _ = h.do(t, http.MethodPost, "/v1/points/redeem", map[string]any{"item": "bread"}, token)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("积分不足应当 400，实际 %d", rec.Code)
	}
	rec, out := h.do(t, http.MethodGet, "/v1/points/vault", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("读背包失败 %d", rec.Code)
	}
	if items, _ := out["items"].([]any); len(items) != 0 {
		t.Fatalf("积分不足不该发货，实际 %d 件", len(items))
	}

	// 发 100 分再兑换面包（8 分）
	uid := h.userID(t, token)
	if err := h.db.AddPoints(uid, 100, "admin_grant", "测试发放", "", time.Now()); err != nil {
		t.Fatalf("发积分失败：%v", err)
	}
	rec, out = h.do(t, http.MethodPost, "/v1/points/redeem", map[string]any{"item": "bread"}, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("兑换失败 %d：%s", rec.Code, rec.Body.String())
	}
	if out["points"] != float64(92) {
		t.Fatalf("兑换后应剩 92，实际 %v", out["points"])
	}

	rec, out = h.do(t, http.MethodGet, "/v1/points/vault", nil, token)
	items, _ := out["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("背包应有 1 件，实际 %d", len(items))
	}
	first, _ := items[0].(map[string]any)
	if first["item"] != "bread" || first["item_type"] != "item" {
		t.Fatalf("背包条目不对：%v", first)
	}

	// 流水里应当有 -8
	rec, out = h.do(t, http.MethodGet, "/v1/points/ledger", nil, token)
	history, _ := out["history"].([]any)
	if len(history) < 2 {
		t.Fatalf("流水应有发放与兑换两条，实际 %d", len(history))
	}
}

// 目录是公开接口，不需要登录。
func TestCatalogIsPublic(t *testing.T) {
	h := newHarness(t)
	rec, out := h.do(t, http.MethodGet, "/v1/points/catalog", nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("目录应当公开，实际 %d", rec.Code)
	}
	items, _ := out["items"].([]any)
	if len(items) < 10 {
		t.Fatalf("目录条目太少：%d", len(items))
	}
}

// userID 从 /v1/auth/me 拿当前账号 id（避免测试里硬编码自增 id）。
func (h *harness) userID(t *testing.T, token string) int64 {
	t.Helper()
	rec, out := h.do(t, http.MethodGet, "/v1/auth/me", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("读 me 失败 %d", rec.Code)
	}
	id, _ := out["id"].(float64)
	if id == 0 {
		t.Fatalf("拿不到账号 id：%v", out)
	}
	return int64(id)
}
