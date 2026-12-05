package api

import (
	"net/http"
	"testing"
)

// 排行榜：公开可读、按数值倒序、只吐名字与数值。
func TestLeaderboardPublicAndSorted(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.BridgeSecret = "s" })
	setupServer(t, h, "rank-srv")

	payload := map[string]any{
		"secret": "s", "server": "rank-srv",
		"players": []map[string]any{
			{"name": "slow", "uuid": "11111111-1111-1111-1111-111111111111",
				"playtimeSeconds": 600, "playerKills": 1, "walkCm": 100, "sprintCm": 0},
			{"name": "fast", "uuid": "22222222-2222-2222-2222-222222222222",
				"playtimeSeconds": 7200, "playerKills": 9, "walkCm": 5000, "sprintCm": 5000},
			{"name": "nobody", "uuid": "33333333-3333-3333-3333-333333333333",
				"playtimeSeconds": 0, "playerKills": 0, "walkCm": 0, "sprintCm": 0},
		},
	}
	if rec, _ := h.do(t, http.MethodPost, "/v1/bridge/ingest", payload, ""); rec.Code != http.StatusOK {
		t.Fatalf("上报失败 %d", rec.Code)
	}

	// 不带 token，公开接口应当直接返回
	rec, out := h.do(t, http.MethodGet, "/v1/servers/rank-srv/leaderboard?type=playtime", nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("读榜单失败 %d：%s", rec.Code, rec.Body.String())
	}
	entries, ok := out["entries"].([]any)
	if !ok {
		t.Fatalf("entries 结构不对：%T", out["entries"])
	}
	if len(entries) != 2 {
		t.Fatalf("数值为 0 的玩家不该上榜，期望 2 行，实际 %d", len(entries))
	}
	first := entries[0].(map[string]any)
	if first["name"] != "fast" {
		t.Fatalf("榜首应为 fast，实际 %v", first["name"])
	}
	// 脱敏：只允许 rank / name / value 三个字段
	for k := range first {
		if k != "rank" && k != "name" && k != "value" {
			t.Fatalf("榜单泄漏了字段 %q", k)
		}
	}

	// 移动榜：走路 + 疾跑
	rec, out = h.do(t, http.MethodGet, "/v1/servers/rank-srv/leaderboard?type=distance", nil, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("读移动榜失败 %d", rec.Code)
	}
	entries = out["entries"].([]any)
	if v := entries[0].(map[string]any)["value"]; v != float64(10000) {
		t.Fatalf("移动榜应为 walk+sprint=10000，实际 %v", v)
	}
}

// 未注册的服务器 → 404；非法榜单类型 → 400。
func TestLeaderboardRejectsBadInput(t *testing.T) {
	h := newHarness(t)

	if rec, _ := h.do(t, http.MethodGet, "/v1/servers/nope/leaderboard", nil, ""); rec.Code != http.StatusNotFound {
		t.Fatalf("未注册服务器应 404，实际 %d", rec.Code)
	}

	setupServer(t, h, "ok-srv")
	if rec, _ := h.do(t, http.MethodGet, "/v1/servers/ok-srv/leaderboard?type=ip", nil, ""); rec.Code != http.StatusBadRequest {
		t.Fatalf("非法类型应 400，实际 %d", rec.Code)
	}
}
