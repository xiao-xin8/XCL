package api

import (
	"net/http"
	"testing"
)

// 未登录读统计应当 401。
func TestServerStatsRequiresAuth(t *testing.T) {
	h := newHarness(t)
	rec, _ := h.do(t, http.MethodGet, "/v1/account/server-stats", nil, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("未登录应 401，实际 %d", rec.Code)
	}
}

// 插件上报两台服的数据，账号本人一次读回：单服各自一份 + total 合并。
func TestServerStatsMergesAcrossServers(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.BridgeSecret = "s" })
	setupServer(t, h, "alpha")
	setupServer(t, h, "beta")

	rec, body := h.register(t, "statplayer", "password123")
	if rec.Code != http.StatusOK {
		t.Fatalf("注册失败 %d", rec.Code)
	}
	token := body["token"].(string)

	for _, srv := range []string{"alpha", "beta"} {
		payload := map[string]any{
			"secret": "s", "server": srv,
			"players": []map[string]any{{
				"name": "statplayer", "uuid": "00000000-0000-0000-0000-0000000000" + map[string]string{"alpha": "01", "beta": "02"}[srv],
				"playtimeSeconds": 1800, "deaths": 1, "playerKills": 3,
				"inventory": []map[string]any{{"slot": 0, "type": map[string]string{"alpha": "diamond_sword", "beta": "iron_pickaxe"}[srv], "amount": 1}},
			}},
		}
		rec, _ := h.do(t, http.MethodPost, "/v1/bridge/ingest", payload, "")
		if rec.Code != http.StatusOK {
			t.Fatalf("上报 %s 失败 %d", srv, rec.Code)
		}
	}

	rec, out := h.do(t, http.MethodGet, "/v1/account/server-stats", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("读统计失败 %d：%s", rec.Code, rec.Body.String())
	}
	stats, ok := out["stats"].(map[string]any)
	if !ok {
		t.Fatalf("stats 结构不对：%T", out["stats"])
	}
	if _, ok := stats["alpha"]; !ok {
		t.Fatal("缺少 alpha 服统计")
	}
	if _, ok := stats["beta"]; !ok {
		t.Fatal("缺少 beta 服统计")
	}
	total, ok := stats["total"].(map[string]any)
	if !ok {
		t.Fatalf("缺少 total 合并：%v", stats)
	}
	if total["playtimeSeconds"] != float64(3600) {
		t.Fatalf("总时长应为 3600，实际 %v", total["playtimeSeconds"])
	}
	if total["playerKills"] != float64(6) {
		t.Fatalf("总击杀应为 6，实际 %v", total["playerKills"])
	}
	if total["deaths"] != float64(2) {
		t.Fatalf("总死亡应为 2，实际 %v", total["deaths"])
	}
	if total["name"] != "statplayer" {
		t.Fatalf("total.name 应为 statplayer，实际 %v", total["name"])
	}
	// 背包只属于单台服；total 不能挑一台的背包冒充合计。
	if _, ok := total["inventory"]; ok {
		t.Fatalf("total 不应带 inventory：%v", total["inventory"])
	}
	if _, ok := total["enderChest"]; ok {
		t.Fatalf("total 不应带 enderChest：%v", total["enderChest"])
	}
	for srv, wantType := range map[string]string{"alpha": "diamond_sword", "beta": "iron_pickaxe"} {
		one := stats[srv].(map[string]any)
		inv, ok := one["inventory"].([]any)
		if !ok || len(inv) == 0 {
			t.Fatalf("%s 单服应保留背包，实际 %v", srv, one["inventory"])
		}
		if got := inv[0].(map[string]any)["type"]; got != wantType {
			t.Fatalf("%s 背包物品应为 %s，实际 %v", srv, wantType, got)
		}
	}
	servers, ok := out["servers"].([]any)
	if !ok || len(servers) != 2 {
		t.Fatalf("servers 应有 2 台，实际 %v", out["servers"])
	}
}
