package api

import (
	"net/http"
	"testing"
	"time"

	"github.com/xin-craft/xcl-server/internal/store"
)

// setupServer 注册一台用全局密钥的服务器。
func setupServer(t *testing.T, h *harness, id string) {
	t.Helper()
	if err := h.db.SaveServer(store.Server{
		ServerID: id, Name: id, CreatedAt: time.Now().Unix(), UseSiteAuth: true,
	}); err != nil {
		t.Fatalf("注册服务器失败：%v", err)
	}
}

// 插件上报：密钥对了就写入统计，并把 player_id 统一成账号 uuid。
func TestBridgeIngestWritesStats(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.BridgeSecret = "bridge-secret" })
	setupServer(t, h, "xinverse")

	// 先建一个账号，让上报里的名字能对上
	rec, body := h.register(t, "mcplayer", "password123")
	if rec.Code != http.StatusOK {
		t.Fatalf("注册失败 %d", rec.Code)
	}
	_ = body

	payload := map[string]any{
		"secret": "bridge-secret",
		"server": "xinverse",
		"players": []map[string]any{{
			"name": "mcplayer", "uuid": "00000000-0000-0000-0000-000000000001",
			"playtimeSeconds": 3600, "deaths": 2, "world": "world",
		}},
	}
	rec, out := h.do(t, http.MethodPost, "/v1/bridge/ingest", payload, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("上报失败 %d：%s", rec.Code, rec.Body.String())
	}
	if out["written"] != float64(1) {
		t.Fatalf("应当写入 1 条，实际 %v", out["written"])
	}

	st, err := h.db.PlayerStatByName("xinverse", "mcplayer")
	if err != nil {
		t.Fatalf("读统计失败：%v", err)
	}
	if st.PlaytimeSeconds != 3600 {
		t.Fatalf("时长应为 3600，实际 %d", st.PlaytimeSeconds)
	}
	// player_id 应当是账号 uuid（不是上报的离线 uuid）
	if st.PlayerID == "00000000000000000000000000000001" {
		t.Fatal("应当按名字统一成账号 uuid")
	}
}

// 密钥不对直接拒。
func TestBridgeIngestRejectsBadSecret(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.BridgeSecret = "right" })
	setupServer(t, h, "xinverse")

	rec, _ := h.do(t, http.MethodPost, "/v1/bridge/ingest", map[string]any{
		"secret": "wrong", "server": "xinverse", "players": []any{},
	}, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("密钥不对应当 401，实际 %d", rec.Code)
	}
}

// 指令只在目标玩家在线时下发；回执成功后置 done。
func TestBridgeCommandQueue(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.BridgeSecret = "bridge-secret" })
	setupServer(t, h, "xinverse")

	rec, body := h.register(t, "queueuser", "password123")
	if rec.Code != http.StatusOK {
		t.Fatalf("注册失败 %d", rec.Code)
	}
	token, _ := body["token"].(string)
	uid := h.userID(t, token)

	playerUUID := h.playerUUID(t, token)

	// 入队一条发货指令（模拟仓库发送）
	cmdID, err := h.db.EnqueueCommand(nil, playerUUID, "grant_item",
		strPtr(`{"item":"bread","amount":32}`), time.Now())
	if err != nil {
		t.Fatalf("入队失败：%v", err)
	}
	_ = uid

	// 玩家在线 → 指令随上报下发
	rec, out := h.do(t, http.MethodPost, "/v1/bridge/ingest", map[string]any{
		"secret": "bridge-secret", "server": "xinverse",
		"players": []map[string]any{{"name": "queueuser", "uuid": playerUUID}},
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("上报失败 %d：%s", rec.Code, rec.Body.String())
	}
	cmds, _ := out["commands"].([]any)
	if len(cmds) != 1 {
		t.Fatalf("应当下发 1 条指令，实际 %d", len(cmds))
	}
	first, _ := cmds[0].(map[string]any)
	if first["id"] != cmdID {
		t.Fatalf("下发的指令 id 不对：%v", first)
	}
	if c, err := h.db.CommandByID(cmdID); err != nil || c.Status != "issued" {
		t.Fatalf("下发后状态应为 issued，实际 %v %v", c.Status, err)
	}

	// 插件回执成功 → done
	rec, _ = h.do(t, http.MethodPost, "/v1/bridge/ingest", map[string]any{
		"secret": "bridge-secret", "server": "xinverse",
		"commandResults": []map[string]any{{"id": cmdID, "ok": true}},
		"players":        []any{},
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("回执上报失败 %d", rec.Code)
	}
	if c, err := h.db.CommandByID(cmdID); err != nil || c.Status != "done" {
		t.Fatalf("回执后状态应为 done，实际 %v %v", c.Status, err)
	}
}

// 任务中心：上报了在线时长就能结算出时长奖励，且不会重复发。
func TestTasksPlaytimeReward(t *testing.T) {
	h := newHarnessWith(t, func(c *Config) { c.BridgeSecret = "bridge-secret" })
	setupServer(t, h, "xinverse")

	rec, body := h.register(t, "taskuser", "password123")
	if rec.Code != http.StatusOK {
		t.Fatalf("注册失败 %d", rec.Code)
	}
	token, _ := body["token"].(string)
	playerUUID := h.playerUUID(t, token)

	// 上报 1 小时时长（= 2 个 30 分钟块 → +6）
	rec, _ = h.do(t, http.MethodPost, "/v1/bridge/ingest", map[string]any{
		"secret": "bridge-secret", "server": "xinverse",
		"players": []map[string]any{{"name": "taskuser", "uuid": playerUUID, "playtimeSeconds": 3600}},
	}, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("上报失败 %d", rec.Code)
	}

	rec, out := h.do(t, http.MethodGet, "/v1/points/tasks", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("任务中心失败 %d：%s", rec.Code, rec.Body.String())
	}
	tasks, _ := out["tasks"].(map[string]any)
	playtime, _ := tasks["playtime"].(map[string]any)
	if playtime["gainedNow"] != float64(6) {
		t.Fatalf("应当结算 6 分，实际 %v", playtime["gainedNow"])
	}
	// 6（时长）+ 5（当天在线，因为刚上报过）= 11
	if out["points"] != float64(11) {
		t.Fatalf("余额应为 11，实际 %v", out["points"])
	}
	online, _ := tasks["online"].(map[string]any)
	if online["done"] != true {
		t.Fatalf("在线奖励应当已结算，实际 %v", online)
	}

	// 再进一次：水位已抬高，不再发
	rec, out = h.do(t, http.MethodGet, "/v1/points/tasks", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("任务中心失败 %d", rec.Code)
	}
	tasks, _ = out["tasks"].(map[string]any)
	playtime, _ = tasks["playtime"].(map[string]any)
	if playtime["gainedNow"] != float64(0) {
		t.Fatalf("不该重复发，实际 %v", playtime["gainedNow"])
	}
}

func strPtr(v string) *string { return &v }

// playerUUID 从 /v1/auth/me 拿账号 uuid（角色 id）。
func (h *harness) playerUUID(t *testing.T, token string) string {
	t.Helper()
	rec, out := h.do(t, http.MethodGet, "/v1/auth/me", nil, token)
	if rec.Code != http.StatusOK {
		t.Fatalf("读 me 失败 %d", rec.Code)
	}
	uuid, _ := out["uuid"].(string)
	if uuid == "" {
		t.Fatalf("拿不到 uuid：%v", out)
	}
	return uuid
}
