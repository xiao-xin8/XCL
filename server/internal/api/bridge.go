// 游戏服插件对接：上报统计 + 下发指令队列。
//
// 协议与官网时期完全一致（请求体、响应体都不变），插件只需要把地址从
// `/api/bridge/ingest` 换成 `/v1/bridge/ingest`。这样改插件只是改配置。
//
// 关键点（照官网踩过的坑）：
//   - 插件上报的 UUID 是「按用户名推导的离线 UUID」，和账号的 uuid 不是一回事，
//     所以按用户名反查账号，统一用账号 uuid 作为 player_id。
//   - 指令只有在目标玩家「此刻在线」时才下发；离线的继续挂着，不丢。
package api

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"strings"
	"time"

	"github.com/xin-craft/xcl-server/internal/store"
)

// 指令最多重试次数，超过置 failed（与官网一致）。
const maxCommandAttempts int64 = 5

type bridgeIngestRequest struct {
	Secret         string           `json:"secret"`
	Server         string           `json:"server"`
	ReportedAt     int64            `json:"reportedAt"`
	Players        []map[string]any `json:"players"`
	CommandResults []struct {
		ID string `json:"id"`
		OK bool   `json:"ok"`
	} `json:"commandResults"`
}

// handleBridgeIngest 处理 POST /v1/bridge/ingest。
func (s *Server) handleBridgeIngest(w http.ResponseWriter, r *http.Request) {
	var req bridgeIngestRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8<<20))
	if err := dec.Decode(&req); err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "请求体不是合法 JSON")
		return
	}

	serverID := strings.TrimSpace(req.Server)
	if serverID == "" {
		serverID = "xinverse"
	}
	srv, err := s.db.ServerByID(serverID)
	if err != nil {
		s.writeError(w, http.StatusUnauthorized, "unauthorized", "服务器未注册："+serverID)
		return
	}
	if !srv.UseSiteAuth {
		s.writeError(w, http.StatusForbidden, "forbidden", "该服务器未使用本站鉴权，不允许同步数据")
		return
	}
	// 第三方服各自独立 secret（存哈希）；官方服空哈希表示用全局密钥
	if srv.SecretHash != "" {
		sum := sha256.Sum256([]byte(req.Secret))
		if subtle.ConstantTimeCompare([]byte(hex.EncodeToString(sum[:])), []byte(srv.SecretHash)) != 1 {
			s.writeError(w, http.StatusUnauthorized, "unauthorized", "服务器密钥不匹配")
			return
		}
	} else if s.cfg.BridgeSecret == "" || subtle.ConstantTimeCompare(
		[]byte(req.Secret), []byte(s.cfg.BridgeSecret)) != 1 {
		s.writeError(w, http.StatusUnauthorized, "unauthorized", "secret 不匹配")
		return
	}

	now := time.Now()
	reportedAt := req.ReportedAt / 1000 // 插件发的是毫秒
	if reportedAt <= 0 {
		reportedAt = now.Unix()
	}

	// ① 先处理上一轮指令的回执
	for _, res := range req.CommandResults {
		if res.ID == "" {
			continue
		}
		if err := s.db.AckCommand(res.ID, res.OK, maxCommandAttempts, now); err != nil {
			s.log.Warn("处理指令回执失败", "err", err, "id", res.ID)
		}
	}

	// ② 写统计
	written := 0
	online := make(map[string]bool, len(req.Players))
	for _, p := range req.Players {
		name := strField(p, "name")
		rawUUID := strField(p, "uuid")
		if name == "" || rawUUID == "" {
			continue
		}
		playerID := strings.ReplaceAll(strings.ToLower(rawUUID), "-", "")
		// 按用户名统一成账号 uuid；查不到（非本站角色）就沿用上报值
		if user, _, err := s.db.UserByName(name); err == nil {
			playerID = user.UUID
		}
		online[playerID] = true

		st := toPlayerStat(serverID, playerID, name, p, reportedAt, now)
		if err := s.db.UpsertPlayerStat(st); err != nil {
			s.log.Error("写玩家统计失败", "err", err, "player", name)
			continue
		}
		written++
	}

	// ③ 只给「此刻在线」的玩家下发指令
	commands := make([]map[string]any, 0)
	if len(online) > 0 {
		pending, err := s.db.PendingCommands(serverID)
		if err != nil {
			s.log.Error("查待发指令失败", "err", err)
		}
		for _, cmd := range pending {
			if !online[cmd.PlayerID] {
				continue
			}
			var payload any
			if cmd.Payload != nil && *cmd.Payload != "" {
				_ = json.Unmarshal([]byte(*cmd.Payload), &payload)
			}
			commands = append(commands, map[string]any{
				"id": cmd.ID, "action": cmd.Action, "playerId": cmd.PlayerID, "payload": payload,
			})
			if err := s.db.MarkCommandIssued(cmd.ID, now); err != nil {
				s.log.Warn("标记指令已发失败", "err", err, "id", cmd.ID)
			}
		}
	}

	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "written": written, "commands": commands,
	})
}

// ---------- 小工具：从 any 里安全取值 ----------

func strField(m map[string]any, key string) string {
	if v, ok := m[key].(string); ok {
		return strings.TrimSpace(v)
	}
	return ""
}

func numField(m map[string]any, key string) int64 {
	v, ok := m[key].(float64)
	if !ok || v < 0 {
		return 0
	}
	return int64(v)
}

func optNum(m map[string]any, key string) *float64 {
	if v, ok := m[key].(float64); ok {
		return &v
	}
	return nil
}

func optInt(m map[string]any, key string) *int64 {
	if v, ok := m[key].(float64); ok {
		n := int64(v)
		return &n
	}
	return nil
}

func optStr(m map[string]any, key string) *string {
	if v, ok := m[key].(string); ok && v != "" {
		return &v
	}
	return nil
}

// toPlayerStat 把插件上报的一行翻译成 store 结构。
func toPlayerStat(serverID, playerID, name string, p map[string]any, reportedAt int64, now time.Time) store.PlayerStat {
	st := store.PlayerStat{
		ServerID: serverID, PlayerID: playerID, Name: name,
		FirstSeen: reportedAt, LastSeen: reportedAt,
		FirstPlayed: optInt(p, "firstPlayed"), LastPlayed: optInt(p, "lastPlayed"),
		World: optStr(p, "world"),
		X:     optNum(p, "x"), Y: optNum(p, "y"), Z: optNum(p, "z"),
		Health: optNum(p, "health"), MaxHealth: optNum(p, "maxHealth"),
		Hunger: optNum(p, "hunger"), Saturation: optNum(p, "saturation"),
		Level: optInt(p, "level"), Gamemode: optStr(p, "gamemode"), IP: optStr(p, "ip"),
		PlaytimeSeconds: numField(p, "playtimeSeconds"),
		Deaths:          numField(p, "deaths"), PlayerKills: numField(p, "playerKills"),
		MobKills: numField(p, "mobKills"), Jumps: numField(p, "jumps"),
		WalkCm: numField(p, "walkCm"), SprintCm: numField(p, "sprintCm"),
		FlyCm: numField(p, "flyCm"), SwimCm: numField(p, "swimCm"),
		UpdatedAt: now.Unix(),
	}
	// 背包/末影箱：数组就序列化，字符串直接用
	if v, ok := p["inventory"]; ok {
		if s2, ok2 := v.(string); ok2 && s2 != "" {
			st.Inventory = &s2
		} else if arr, ok3 := v.([]any); ok3 {
			if raw, err := json.Marshal(arr); err == nil {
				str := string(raw)
				st.Inventory = &str
			}
		}
	}
	if v, ok := p["enderChest"]; ok {
		if s2, ok2 := v.(string); ok2 && s2 != "" {
			st.EnderChest = &s2
		} else if arr, ok3 := v.([]any); ok3 {
			if raw, err := json.Marshal(arr); err == nil {
				str := string(raw)
				st.EnderChest = &str
			}
		}
	}
	return st
}
