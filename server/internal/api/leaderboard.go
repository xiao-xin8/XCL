// 服务器排行榜（从官网 /api/servers/leaderboard 搬过来）。
//
//	GET /v1/servers/{serverId}/leaderboard?type=playtime|kills|distance&limit=10
//
// 公开接口，不需要登录：榜单只吐「玩家名 + 数值」，与官网时期的脱敏口径一致，
// 绝不返回 uuid / IP / 坐标 / 背包。
//
// 数据源是插件上报的 player_stats —— 插件现在直接打本服务的 /v1/bridge/ingest，
// 所以这里拿到的是最新数据，不再依赖官网的 D1。
package api

import (
	"net/http"
	"strconv"
	"strings"
)

// 榜单类型 → 取值列。只能是这张表里的固定片段，绝不接受用户输入拼 SQL。
var leaderboardColumns = map[string]string{
	"playtime": "playtime_seconds",
	"kills":    "player_kills",
	// 走路 + 疾跑；飞行 / 跳跃 / 游泳不计入，避免高空飞行刷榜
	"distance": "(walk_cm + sprint_cm)",
}

// handleLeaderboard 处理 GET /v1/servers/{serverId}/leaderboard。
func (s *Server) handleLeaderboard(w http.ResponseWriter, r *http.Request) {
	serverID := strings.TrimSpace(r.PathValue("serverId"))
	if serverID == "" {
		s.writeError(w, http.StatusBadRequest, "bad_request", "缺少 serverId")
		return
	}

	boardType := strings.TrimSpace(r.URL.Query().Get("type"))
	if boardType == "" {
		boardType = "playtime"
	}
	column, ok := leaderboardColumns[boardType]
	if !ok {
		s.writeError(w, http.StatusBadRequest, "bad_request", "不支持的榜单类型")
		return
	}

	limit := 10
	if raw := r.URL.Query().Get("limit"); raw != "" {
		if n, err := strconv.Atoi(raw); err == nil {
			limit = n
		}
	}
	if limit < 1 {
		limit = 1
	}
	if limit > 50 {
		limit = 50
	}

	// 服务器必须已注册：不然拿一个随便编的 id 也能探到空榜，容易误解成「没数据」
	if _, err := s.db.ServerByID(serverID); err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "服务器不存在")
		return
	}

	rows, err := s.db.Leaderboard(serverID, column, limit)
	if err != nil {
		s.log.Error("查排行榜失败", "err", err, "server", serverID, "type", boardType)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	// 结构对齐官网旧接口：{ serverId, type, entries:[{rank,name,value}] }，前端零改动
	entries := make([]map[string]any, 0, len(rows))
	for i, e := range rows {
		entries = append(entries, map[string]any{
			"rank":  i + 1,
			"name":  e.Name,
			"value": e.Value,
		})
	}

	s.writeJSON(w, http.StatusOK, map[string]any{
		"serverId": serverID,
		"type":     boardType,
		"entries":  entries,
	})
}
