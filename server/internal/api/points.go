// 积分、签到、兑换、背包（从官网 D1 搬过来，规则与数值保持一致）。
//
//	GET  /v1/points            账户总览（余额、连签、今日公开素材计数）
//	POST /v1/points/checkin    每日签到
//	GET  /v1/points/ledger     最近流水
//	GET  /v1/points/catalog    兑换目录
//	POST /v1/points/redeem     兑换（扣分 + 入背包，一个事务）
//	GET  /v1/points/vault      我的背包
package api

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"time"
)

// ---------- 数值规则（改经济体系只改这里，与官网保持一致） ----------

const (
	checkinBasePoints     int64 = 5  // 每日签到
	streakCycle           int64 = 7  // 连签周期
	streakBonusPoints     int64 = 20 // 连签满 7 天额外奖励
	publicTexturePoints   int64 = 3  // 公开素材每个加分
	publicTextureDailyMax       = 3  // 公开素材每天最多计分次数
	renameCardCost        int64 = 60 // 改名卡价格（与官网目录一致）
)

// catalogItem 是兑换目录的一项。
type catalogItem struct {
	Key     string         `json:"key"`
	Type    string         `json:"type"` // tool | item
	Name    string         `json:"name"`
	Desc    string         `json:"desc"`
	Cost    int64          `json:"cost"`
	Icon    string         `json:"icon,omitempty"`
	Payload map[string]any `json:"payload,omitempty"`
}

// catalog 兑换目录：键、价格、图标与官网 catalog.ts 逐项对齐。
var catalog = []catalogItem{
	{Key: "rename_card", Type: "tool", Name: "改名卡", Desc: "修改你的游戏名", Cost: renameCardCost, Icon: "item/name_tag"},
	{Key: "bread", Type: "item", Name: "面包 ×32", Desc: "32 个面包", Cost: 8, Icon: "item/bread", Payload: map[string]any{"item": "bread", "count": 32}},
	{Key: "cooked_beef", Type: "item", Name: "牛排 ×16", Desc: "16 块牛排", Cost: 12, Icon: "item/cooked_beef", Payload: map[string]any{"item": "cooked_beef", "count": 16}},
	{Key: "iron_ingot", Type: "item", Name: "铁锭 ×10", Desc: "10 个铁锭", Cost: 15, Icon: "item/iron_ingot", Payload: map[string]any{"item": "iron_ingot", "count": 10}},
	{Key: "gold_ingot", Type: "item", Name: "金锭 ×5", Desc: "5 个金锭", Cost: 20, Icon: "item/gold_ingot", Payload: map[string]any{"item": "gold_ingot", "count": 5}},
	{Key: "emerald", Type: "item", Name: "绿宝石 ×5", Desc: "5 颗绿宝石", Cost: 25, Icon: "item/emerald", Payload: map[string]any{"item": "emerald", "count": 5}},
	{Key: "golden_apple", Type: "item", Name: "金苹果 ×2", Desc: "2 个金苹果", Cost: 28, Icon: "item/golden_apple", Payload: map[string]any{"item": "golden_apple", "count": 2}},
	{Key: "diamond", Type: "item", Name: "钻石 ×5", Desc: "5 颗钻石", Cost: 35, Icon: "item/diamond", Payload: map[string]any{"item": "diamond", "count": 5}},
	{Key: "ancient_debris", Type: "item", Name: "远古残骸 ×2", Desc: "2 个远古残骸", Cost: 40, Icon: "block/ancient_debris_side", Payload: map[string]any{"item": "ancient_debris", "count": 2}},
	{Key: "shulker_box", Type: "item", Name: "潜影盒 ×1", Desc: "1 个潜影盒", Cost: 45, Icon: "block/shulker_box", Payload: map[string]any{"item": "shulker_box", "count": 1}},
	{Key: "netherite_ingot", Type: "item", Name: "下界合金锭 ×1", Desc: "1 个下界合金锭", Cost: 55, Icon: "item/netherite_ingot", Payload: map[string]any{"item": "netherite_ingot", "count": 1}},
	{Key: "totem_of_undying", Type: "item", Name: "不死图腾 ×1", Desc: "1 个不死图腾", Cost: 60, Icon: "item/totem_of_undying", Payload: map[string]any{"item": "totem_of_undying", "count": 1}},
	{Key: "elytra", Type: "item", Name: "鞘翅 ×1", Desc: "1 个鞘翅", Cost: 90, Icon: "item/elytra", Payload: map[string]any{"item": "elytra", "count": 1}},
}

func findCatalogItem(key string) (catalogItem, bool) {
	for _, c := range catalog {
		if c.Key == key {
			return c, true
		}
	}
	return catalogItem{}, false
}

// dayCN 返回北京时间的日期键（所有「每日一次」都用它）。
func dayCN(t time.Time) string {
	return t.UTC().Add(8 * time.Hour).Format("2006-01-02")
}

// handlePoints 处理 GET /v1/points。
func (s *Server) handlePoints(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	acct, err := s.db.Points(user.ID)
	if err != nil {
		s.log.Error("读积分失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	now := time.Now()
	today := dayCN(now)
	texCount, _ := s.db.LedgerCount(user.ID, "public_texture", today)
	cards, _ := s.db.CountUnusedItems(user.ID, "rename_card")

	s.writeJSON(w, http.StatusOK, map[string]any{
		"points":             acct.Points,
		"totalEarned":        acct.TotalEarned,
		"checkinCount":       acct.CheckinCount,
		"streakDays":         acct.StreakDays,
		"todayCheckedIn":     acct.LastCheckinDay == today,
		"publicTextureToday": texCount,
		"publicTextureMax":   publicTextureDailyMax,
		"renameCards":        cards,
	})
}

// handleCheckin 处理 POST /v1/points/checkin。
func (s *Server) handleCheckin(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	now := time.Now()
	today := dayCN(now)
	yesterday := dayCN(now.Add(-24 * time.Hour))

	already, gained, streak, err := s.db.Checkin(user.ID, today, yesterday,
		checkinBasePoints, streakBonusPoints, streakCycle, now)
	if err != nil {
		s.log.Error("签到失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	acct, _ := s.db.Points(user.ID)
	if already {
		s.writeJSON(w, http.StatusOK, map[string]any{
			"ok": false, "already": true, "points": acct.Points,
		})
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok": true, "gained": gained, "streak": streak,
		"bonus":        streak > 0 && streak%streakCycle == 0,
		"points":       acct.Points,
		"checkinCount": acct.CheckinCount,
		"streakDays":   acct.StreakDays,
	})
}

// handleLedger 处理 GET /v1/points/ledger。
func (s *Server) handleLedger(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	list, err := s.db.Ledger(user.ID, 20)
	if err != nil {
		s.log.Error("查流水失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	out := make([]map[string]any, 0, len(list))
	for _, e := range list {
		out = append(out, map[string]any{
			"amount": e.Amount, "type": e.Type, "note": e.Note,
			"created_at": e.CreatedAt * 1000,
		})
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"history": out})
}

// handleCatalog 处理 GET /v1/points/catalog（公开，不需要登录）。
func (s *Server) handleCatalog(w http.ResponseWriter, r *http.Request) {
	s.writeJSON(w, http.StatusOK, map[string]any{"items": catalog})
}

// handleRedeem 处理 POST /v1/points/redeem {item}。
func (s *Server) handleRedeem(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	var req struct {
		Item string `json:"item"`
	}
	if !s.decode(w, r, &req) {
		return
	}
	it, found := findCatalogItem(req.Item)
	if !found {
		s.writeError(w, http.StatusBadRequest, "bad_request", "未知兑换项")
		return
	}
	payload := ""
	if len(it.Payload) > 0 {
		if raw, err := json.Marshal(it.Payload); err == nil {
			payload = string(raw)
		}
	}
	okSpend, err := s.db.Redeem(user.ID, it.Cost, newItemID(), it.Key, it.Type,
		payload, "redeem", "兑换"+it.Name, time.Now())
	if err != nil {
		s.log.Error("兑换失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if !okSpend {
		s.writeError(w, http.StatusBadRequest, "insufficient", "积分不足")
		return
	}
	acct, _ := s.db.Points(user.ID)
	s.writeJSON(w, http.StatusOK, map[string]any{"message": "兑换成功", "points": acct.Points})
}

// handleVault 处理 GET /v1/points/vault。
func (s *Server) handleVault(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	items, err := s.db.Items(user.ID)
	if err != nil {
		s.log.Error("查背包失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	out := make([]map[string]any, 0, len(items))
	for _, it := range items {
		cat, _ := findCatalogItem(it.Item)
		out = append(out, map[string]any{
			"id": it.ID, "item": it.Item, "item_type": it.ItemType,
			"name": cat.Name, "desc": cat.Desc, "icon": cat.Icon,
			"payload":    it.Payload,
			"ref_id":     it.RefID,
			"ref_status": it.RefStatus,
			"server_id":  it.ServerID,
			"used_at":    it.UsedAt,
			"created_at": it.CreatedAt * 1000,
		})
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"items": out})
}

// grantPublicTexturePoints 公开素材上传奖励：+3/个，每天最多 3 次。
//
// 失败只记日志：素材已经存好了，不能因为奖励没发出去就告诉界面上传失败。
func (s *Server) grantPublicTexturePoints(userID int64, kind, name string, now time.Time) int64 {
	today := dayCN(now)
	n, err := s.db.LedgerCount(userID, "public_texture", today)
	if err != nil {
		s.log.Warn("统计公开素材奖励失败", "err", err)
		return 0
	}
	if n >= publicTextureDailyMax {
		return 0
	}
	note := "公开皮肤：" + name
	if kind == "cape" {
		note = "公开披风：" + name
	}
	if err := s.db.AddPoints(userID, publicTexturePoints, "public_texture", note, today, now); err != nil {
		s.log.Warn("发公开素材奖励失败", "err", err)
		return 0
	}
	return publicTexturePoints
}

// newItemID 生成背包条目的 id（16 字节随机 hex）。
func newItemID() string {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return "item-" + time.Now().Format("20060102150405.000000")
	}
	return hex.EncodeToString(buf)
}

// ---------- 任务中心 ----------

const (
	onlineDailyPoints     int64 = 5
	playtimeChunkSec      int64 = 1800
	playtimePointsPerChunk int64 = 3
)

// handleTasks 处理 GET /v1/points/tasks：进页面时顺带结算两类被动奖励。
//
//	online   当天有角色在线 → +5（每天一次，靠流水唯一索引兜底）
//	playtime 累计时长每满 30 分钟 → +3（水位只增，永不重复发）
func (s *Server) handleTasks(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	now := time.Now()
	today := dayCN(now)
	dayStart := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.FixedZone("CST", 8*3600))

	acct, err := s.db.Points(user.ID)
	if err != nil {
		s.log.Error("读积分失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	// --- 每日在线 ---
	onlineDone := false
	if n, err := s.db.LedgerCount(user.ID, "online", today); err == nil && n > 0 {
		onlineDone = true
	} else if isOnline, err := s.db.PlayerOnlineSince(user.UUID, dayStart); err == nil && isOnline {
		if err := s.db.AddPoints(user.ID, onlineDailyPoints, "online", "每日在线奖励", today, now); err == nil {
			onlineDone = true
		}
	}

	// --- 在线时长成就 ---
	playtimeGained := int64(0)
	totalSec, err := s.db.SumPlaytime([]string{user.UUID})
	if err == nil && totalSec > 0 {
		newAwarded := (totalSec / playtimeChunkSec) * playtimeChunkSec
		if newAwarded > acct.PlaytimeAwardedSec {
			chunks := (newAwarded - acct.PlaytimeAwardedSec) / playtimeChunkSec
			playtimeGained = chunks * playtimePointsPerChunk
			if err := s.db.AddPoints(user.ID, playtimeGained, "playtime",
				"在线时长奖励（累计 "+itoa(totalSec/60)+" 分钟）", "", now); err != nil {
				s.log.Warn("发时长奖励失败", "err", err)
				playtimeGained = 0
			} else if err := s.db.SetPlaytimeAwarded(user.ID, newAwarded); err != nil {
				s.log.Warn("更新时长水位失败", "err", err)
			}
		}
	}

	acct, _ = s.db.Points(user.ID)
	texToday, _ := s.db.LedgerCount(user.ID, "public_texture", today)
	cards, _ := s.db.CountUnusedItems(user.ID, "rename_card")
	history, _ := s.db.Ledger(user.ID, 20)

	h := make([]map[string]any, 0, len(history))
	for _, e := range history {
		h = append(h, map[string]any{
			"amount": e.Amount, "type": e.Type, "note": e.Note, "created_at": e.CreatedAt * 1000,
		})
	}

	s.writeJSON(w, http.StatusOK, map[string]any{
		"points":              acct.Points,
		"totalEarned":         acct.TotalEarned,
		"checkinCount":        acct.CheckinCount,
		"streakDays":          acct.StreakDays,
		"alreadyCheckinToday": acct.LastCheckinDay == today,
		"tasks": map[string]any{
			"checkin": map[string]any{
				"done": acct.LastCheckinDay == today, "streak": acct.StreakDays,
				"cycle": streakCycle, "basePoints": checkinBasePoints,
				"bonusPoints": streakBonusPoints,
				"progress":    acct.StreakDays % streakCycle,
			},
			"publicTexture": map[string]any{
				"count": texToday, "max": publicTextureDailyMax, "pointsEach": publicTexturePoints,
			},
			"online": map[string]any{"done": onlineDone, "points": onlineDailyPoints},
			"playtime": map[string]any{
				"totalSec": totalSec, "awardedSec": acct.PlaytimeAwardedSec,
				"pointsPerChunk": playtimePointsPerChunk, "chunkSec": playtimeChunkSec,
				"gainedNow": playtimeGained,
			},
		},
		"renameCards":    cards,
		"renameCardCost": renameCardCost,
		"history":        h,
	})
}

// itoa 只在拼提示文案用，避免为此引入 strconv 的命名冲突。
func itoa(n int64) string {
	if n == 0 {
		return "0"
	}
	neg := n < 0
	if neg {
		n = -n
	}
	var buf [20]byte
	i := len(buf)
	for n > 0 {
		i--
		buf[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		buf[i] = '-'
	}
	return string(buf[i:])
}
