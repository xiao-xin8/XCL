// 账号维度的游戏服统计读取：官网角色页与启动器账号页共用。
//
// 数据源是插件上报的 player_stats。插件按用户名反查账号，player_id 统一成
// 账号 uuid，所以这里天然是「一个账号一份」，不是官网以前那种按角色拆。
//
// 返回结构与官网 functions/lib/serverStats.ts 的 buildStatsByServer 对齐：
//   stats: { [serverId]: 单服stat, total: 多服合并 }
//   servers: [{ id, name }]
// 字段命名沿用官网那套（server_id 蛇形，其余驼峰；inventory 是数组），
// 这样官网的 PlayerStatsPanel 不用改渲染就能直接用。
package api

import (
	"encoding/json"
	"net/http"

	"github.com/xin-craft/xcl-server/internal/store"
)

// rawItems 把插件上报的 JSON 字符串还原成数组；坏数据当空数组，不让一张卡崩掉整个页面。
func rawItems(raw *string) []any {
	if raw == nil || *raw == "" {
		return []any{}
	}
	var items []any
	if err := json.Unmarshal([]byte(*raw), &items); err != nil || items == nil {
		return []any{}
	}
	return items
}

// statView 单服统计 → 前端对象（字段名与官网 serializeStat 一致）。
func statView(st store.PlayerStat) map[string]any {
	return map[string]any{
		"server_id":        st.ServerID,
		"name":             st.Name,
		"firstSeen":        st.FirstSeen,
		"lastSeen":         st.LastSeen,
		"firstPlayed":      st.FirstPlayed,
		"lastPlayed":       st.LastPlayed,
		"world":            st.World,
		"x":                st.X,
		"y":                st.Y,
		"z":                st.Z,
		"health":           st.Health,
		"maxHealth":        st.MaxHealth,
		"hunger":           st.Hunger,
		"saturation":       st.Saturation,
		"level":            st.Level,
		"gamemode":         st.Gamemode,
		"ip":               st.IP,
		"playtimeSeconds":  st.PlaytimeSeconds,
		"deaths":           st.Deaths,
		"playerKills":      st.PlayerKills,
		"mobKills":         st.MobKills,
		"jumps":            st.Jumps,
		"walkCm":           st.WalkCm,
		"sprintCm":         st.SprintCm,
		"flyCm":            st.FlyCm,
		"swimCm":           st.SwimCm,
		"inventory":        rawItems(st.Inventory),
		"enderChest":       rawItems(st.EnderChest),
	}
}

// mergeStatViews 多服合并：累计类求和，即时类取 last_seen 最新那台，
// firstPlayed 取最早、lastSeen 取最新。规则照抄官网 mergeStats。
func mergeStatViews(rows []store.PlayerStat) map[string]any {
	if len(rows) == 0 {
		return nil
	}
	latest := rows[0]
	for _, r := range rows[1:] {
		if r.LastSeen > latest.LastSeen {
			latest = r
		}
	}
	merged := statView(latest)
	// 背包 / 末影箱是「某一台服、某一个世界」的即时快照，不能跨服合并，
	// 也不能拿 last_seen 最新那台冒充合计。total 只保留可累加的统计字段，
	// 背包由前端按服务器分别展示。
	delete(merged, "inventory")
	delete(merged, "enderChest")

	var playtime, deaths, pk, mk, jumps, walk, sprint, fly, swim int64
	var first *int64
	maxSeen := latest.LastSeen
	for _, r := range rows {
		playtime += r.PlaytimeSeconds
		deaths += r.Deaths
		pk += r.PlayerKills
		mk += r.MobKills
		jumps += r.Jumps
		walk += r.WalkCm
		sprint += r.SprintCm
		fly += r.FlyCm
		swim += r.SwimCm
		if r.FirstPlayed != nil && (first == nil || *r.FirstPlayed < *first) {
			first = r.FirstPlayed
		}
		if r.LastSeen > maxSeen {
			maxSeen = r.LastSeen
		}
	}
	merged["playtimeSeconds"] = playtime
	merged["deaths"] = deaths
	merged["playerKills"] = pk
	merged["mobKills"] = mk
	merged["jumps"] = jumps
	merged["walkCm"] = walk
	merged["sprintCm"] = sprint
	merged["flyCm"] = fly
	merged["swimCm"] = swim
	merged["firstPlayed"] = first
	merged["lastSeen"] = maxSeen
	return merged
}

// buildAccountStats 组装成 { [serverId]: stat, total: merged }。
func buildAccountStats(rows []store.PlayerStat) map[string]any {
	out := make(map[string]any, len(rows)+1)
	for _, r := range rows {
		out[r.ServerID] = statView(r)
	}
	if total := mergeStatViews(rows); total != nil {
		out["total"] = total
	}
	return out
}

// handleAccountServerStats 处理 GET /v1/account/server-stats。
func (s *Server) handleAccountServerStats(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	rows, err := s.db.PlayerStatsByPlayerID(user.UUID)
	if err != nil {
		s.writeError(w, http.StatusInternalServerError, "server_error", "读取服务器数据失败")
		return
	}
	all, err := s.db.Servers()
	if err != nil {
		s.writeError(w, http.StatusInternalServerError, "server_error", "读取服务器列表失败")
		return
	}
	servers := make([]map[string]string, 0, len(all))
	for _, srv := range all {
		servers = append(servers, map[string]string{"id": srv.ServerID, "name": srv.Name})
	}
	s.writeJSON(w, http.StatusOK, map[string]any{
		"name":    user.Username,
		"servers": servers,
		"stats":   buildAccountStats(rows),
	})
}
