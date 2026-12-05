// 积分账户、流水、道具背包（从官网 D1 搬过来）。
//
// 规则和官网时期完全一致，数值也照抄：
//
//	签到 +5，连签第 7 天额外 +20
//	公开素材 +3/个，每天最多 3 个
//	每日在线 +5（有角色当天在线）
//	在线时长每满 30 分钟 +3（水位只增不回退）
//
// 所有「每日一次」的判定都用北京时间日期键（day），和官网一致。
package store

import (
	"database/sql"
	"errors"
	"fmt"
	"time"
)

// 流水保留天数：90 天。所有幂等判定只看当天，清理旧记录不影响任何规则。
const pointLedgerKeepDays = 90

// PointAccount 是一行积分账户（没有记录时返回零值）。
type PointAccount struct {
	UserID             int64
	Points             int64
	TotalEarned        int64
	LastCheckinDay     string
	CheckinCount       int64
	StreakDays         int64
	PlaytimeAwardedSec int64
}

// LedgerEntry 是一条流水。
type LedgerEntry struct {
	ID        int64
	Amount    int64
	Type      string
	Note      string
	Day       string
	CreatedAt int64
}

// InventoryItem 是背包里的一件东西（改名卡 / 游戏物品）。
type InventoryItem struct {
	ID        string
	Item      string
	ItemType  string
	Payload   string
	RefID     string
	ServerID  string
	UsedAt    int64
	CreatedAt int64
	// RefStatus 是发货指令的状态：pending / issued / done / failed。
	// 没有关联指令（改名卡、迁移前的老物品）时为空串。
	RefStatus string
}

// Points 读账户；没有记录时返回零值而不是错误。
func (s *Store) Points(userID int64) (PointAccount, error) {
	var a PointAccount
	var lastCheckin sql.NullString
	err := s.db.QueryRow(
		`SELECT user_id, points, total_earned, last_checkin_day, checkin_count, streak_days,
		        playtime_awarded_sec
		   FROM point_accounts WHERE user_id = ?`, userID,
	).Scan(&a.UserID, &a.Points, &a.TotalEarned, &lastCheckin, &a.CheckinCount,
		&a.StreakDays, &a.PlaytimeAwardedSec)
	if errors.Is(err, sql.ErrNoRows) {
		return PointAccount{UserID: userID}, nil
	}
	if err != nil {
		return PointAccount{}, fmt.Errorf("读积分账户：%w", err)
	}
	a.LastCheckinDay = lastCheckin.String
	return a, nil
}

// trimLedger 删掉 90 天前的流水（在同一个事务里顺手做，不额外往返）。
func trimLedger(tx *sql.Tx, userID int64, now time.Time) error {
	_, err := tx.Exec(`DELETE FROM point_ledger WHERE user_id = ? AND created_at < ?`,
		userID, now.Add(-pointLedgerKeepDays*24*time.Hour).Unix())
	return err
}

func insertLedger(tx *sql.Tx, userID, amount int64, typ, note, day string, now time.Time) error {
	var dayVal any
	if day != "" {
		dayVal = day
	}
	var noteVal any
	if note != "" {
		noteVal = note
	}
	_, err := tx.Exec(
		`INSERT INTO point_ledger (user_id, amount, type, note, day, created_at)
		 VALUES (?, ?, ?, ?, ?, ?)`,
		userID, amount, typ, noteVal, dayVal, now.Unix(),
	)
	return err
}

// AddPoints 加积分并记流水（amount 必须 > 0，非正数直接忽略）。
func (s *Store) AddPoints(userID, amount int64, typ, note, day string, now time.Time) error {
	if amount <= 0 {
		return nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return fmt.Errorf("开事务：%w", err)
	}
	defer tx.Rollback()

	if _, err := tx.Exec(
		`INSERT INTO point_accounts (user_id, points, total_earned, updated_at)
		 VALUES (?, ?, ?, ?)
		 ON CONFLICT(user_id) DO UPDATE SET
		   points = points + excluded.points,
		   total_earned = total_earned + excluded.total_earned,
		   updated_at = excluded.updated_at`,
		userID, amount, amount, now.Unix(),
	); err != nil {
		return fmt.Errorf("加积分：%w", err)
	}
	if err := insertLedger(tx, userID, amount, typ, note, day, now); err != nil {
		return fmt.Errorf("记流水：%w", err)
	}
	if err := trimLedger(tx, userID, now); err != nil {
		return fmt.Errorf("清理流水：%w", err)
	}
	return tx.Commit()
}

// SpendPoints 扣积分并记负流水；余额不足返回 false（不写流水）。
//
// 原子性靠 `WHERE points >= ?`：并发扣款时只有一个能改到行。
func (s *Store) SpendPoints(userID, amount int64, typ, note string, now time.Time) (bool, error) {
	if amount <= 0 {
		return false, nil
	}
	tx, err := s.db.Begin()
	if err != nil {
		return false, fmt.Errorf("开事务：%w", err)
	}
	defer tx.Rollback()

	res, err := tx.Exec(
		`UPDATE point_accounts SET points = points - ?, updated_at = ?
		  WHERE user_id = ? AND points >= ?`,
		amount, now.Unix(), userID, amount,
	)
	if err != nil {
		return false, fmt.Errorf("扣积分：%w", err)
	}
	n, _ := res.RowsAffected()
	if n == 0 {
		return false, nil
	}
	if err := insertLedger(tx, userID, -amount, typ, note, "", now); err != nil {
		return false, fmt.Errorf("记流水：%w", err)
	}
	if err := trimLedger(tx, userID, now); err != nil {
		return false, fmt.Errorf("清理流水：%w", err)
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

// Checkin 执行签到。already=true 表示今天已经签过。
//
// 连签：昨天签过 → streak+1，否则重置为 1；每满 cycle 天额外奖励 bonus。
// 幂等靠 `WHERE last_checkin_day <> ?`，并发下只有一条能改到行。
func (s *Store) Checkin(userID int64, today, yesterday string, base, bonus, cycle int64, now time.Time) (already bool, gained, streak int64, err error) {
	tx, err := s.db.Begin()
	if err != nil {
		return false, 0, 0, fmt.Errorf("开事务：%w", err)
	}
	defer tx.Rollback()

	var lastCheckin sql.NullString
	var streakDays int64
	readErr := tx.QueryRow(
		`SELECT last_checkin_day, streak_days FROM point_accounts WHERE user_id = ?`, userID,
	).Scan(&lastCheckin, &streakDays)
	if readErr != nil && !errors.Is(readErr, sql.ErrNoRows) {
		return false, 0, 0, fmt.Errorf("读签到状态：%w", readErr)
	}
	if lastCheckin.String == today {
		return true, 0, streakDays, nil
	}

	streak = 1
	if lastCheckin.String == yesterday {
		streak = streakDays + 1
	}
	gained = base
	if cycle > 0 && streak%cycle == 0 {
		gained += bonus
	}

	res, err := tx.Exec(
		`INSERT INTO point_accounts (user_id, points, total_earned, last_checkin_day,
		                             checkin_count, streak_days, updated_at)
		 VALUES (?, ?, ?, ?, 1, ?, ?)
		 ON CONFLICT(user_id) DO UPDATE SET
		   points = points + excluded.points,
		   total_earned = total_earned + excluded.total_earned,
		   last_checkin_day = excluded.last_checkin_day,
		   checkin_count = checkin_count + 1,
		   streak_days = excluded.streak_days,
		   updated_at = excluded.updated_at
		 WHERE point_accounts.last_checkin_day IS NULL
		    OR point_accounts.last_checkin_day <> excluded.last_checkin_day`,
		userID, gained, gained, today, streak, now.Unix(),
	)
	if err != nil {
		return false, 0, 0, fmt.Errorf("写签到：%w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		// 并发：另一次请求刚签完
		return true, 0, streakDays, nil
	}
	// 流水分两条：基础与连签奖励分开记，账才对得上
	if err := insertLedger(tx, userID, base, "checkin", "每日签到", today, now); err != nil {
		return false, 0, 0, fmt.Errorf("记签到流水：%w", err)
	}
	if gained > base {
		if err := insertLedger(tx, userID, gained-base, "streak_bonus",
			fmt.Sprintf("连签 %d 天奖励", streak), today, now); err != nil {
			return false, 0, 0, fmt.Errorf("记连签流水：%w", err)
		}
	}
	if err := trimLedger(tx, userID, now); err != nil {
		return false, 0, 0, fmt.Errorf("清理流水：%w", err)
	}
	if err := tx.Commit(); err != nil {
		return false, 0, 0, err
	}
	return false, gained, streak, nil
}

// LedgerCount 统计某天某类型流水条数（每日上限判定用）。
func (s *Store) LedgerCount(userID int64, typ, day string) (int, error) {
	var n int
	err := s.db.QueryRow(
		`SELECT COUNT(*) FROM point_ledger WHERE user_id = ? AND type = ? AND day = ?`,
		userID, typ, day).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("统计流水：%w", err)
	}
	return n, nil
}

// Ledger 最近的流水（新到旧）。
func (s *Store) Ledger(userID int64, limit int) ([]LedgerEntry, error) {
	rows, err := s.db.Query(
		`SELECT id, amount, type, COALESCE(note, ''), COALESCE(day, ''), created_at
		   FROM point_ledger WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
		userID, limit)
	if err != nil {
		return nil, fmt.Errorf("查流水：%w", err)
	}
	defer rows.Close()
	var out []LedgerEntry
	for rows.Next() {
		var e LedgerEntry
		if err := rows.Scan(&e.ID, &e.Amount, &e.Type, &e.Note, &e.Day, &e.CreatedAt); err != nil {
			return nil, fmt.Errorf("读流水：%w", err)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// CountUnusedItems 未使用的某类道具数量。
func (s *Store) CountUnusedItems(userID int64, item string) (int, error) {
	var n int
	err := s.db.QueryRow(
		`SELECT COUNT(*) FROM inventory WHERE user_id = ? AND item = ? AND used_at = 0`,
		userID, item).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("统计道具：%w", err)
	}
	return n, nil
}

// Items 背包里的全部东西（新到旧）。
//
// 顺手把发货指令的状态带出来：`ref_id` 指向 `bridge_commands.id`，
// 状态就是玩家最关心的「到货了没有」。改名卡没有指令，`ref_id` 为空串，
// LEFT JOIN 拿不到行、状态留空。
func (s *Store) Items(userID int64) ([]InventoryItem, error) {
	rows, err := s.db.Query(
		`SELECT i.id, i.item, i.item_type, COALESCE(i.payload, ''), COALESCE(i.ref_id, ''),
		        COALESCE(i.server_id, ''), i.used_at, i.created_at, COALESCE(c.status, '')
		   FROM inventory i
		   LEFT JOIN bridge_commands c ON c.id = i.ref_id
		  WHERE i.user_id = ?
		  ORDER BY i.created_at DESC`, userID)
	if err != nil {
		return nil, fmt.Errorf("查背包：%w", err)
	}
	defer rows.Close()
	var out []InventoryItem
	for rows.Next() {
		var it InventoryItem
		if err := rows.Scan(&it.ID, &it.Item, &it.ItemType, &it.Payload, &it.RefID,
			&it.ServerID, &it.UsedAt, &it.CreatedAt, &it.RefStatus); err != nil {
			return nil, fmt.Errorf("读背包：%w", err)
		}
		out = append(out, it)
	}
	return out, rows.Err()
}

// Redeem 兑换：一个事务里「扣分 + 发货进背包」。
//
// 返回 ok=false 表示积分不足（什么都没写）。
func (s *Store) Redeem(userID, cost int64, itemID, item, itemType, payload, typ, note string, now time.Time) (bool, error) {
	tx, err := s.db.Begin()
	if err != nil {
		return false, fmt.Errorf("开事务：%w", err)
	}
	defer tx.Rollback()

	res, err := tx.Exec(
		`UPDATE point_accounts SET points = points - ?, updated_at = ?
		  WHERE user_id = ? AND points >= ?`,
		cost, now.Unix(), userID, cost,
	)
	if err != nil {
		return false, fmt.Errorf("扣积分：%w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return false, nil
	}
	var payloadVal any
	if payload != "" {
		payloadVal = payload
	}
	if _, err := tx.Exec(
		`INSERT INTO inventory (id, user_id, item, item_type, payload, ref_id, server_id, used_at, created_at)
		 VALUES (?, ?, ?, ?, ?, NULL, NULL, 0, ?)`,
		itemID, userID, item, itemType, payloadVal, now.Unix(),
	); err != nil {
		return false, fmt.Errorf("写背包：%w", err)
	}
	if err := insertLedger(tx, userID, -cost, typ, note, "", now); err != nil {
		return false, fmt.Errorf("记流水：%w", err)
	}
	if err := trimLedger(tx, userID, now); err != nil {
		return false, fmt.Errorf("清理流水：%w", err)
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

// SetPlaytimeAwarded 抬高「已发放奖励的在线时长」水位（只增不回退）。
func (s *Store) SetPlaytimeAwarded(userID, seconds int64) error {
	_, err := s.db.Exec(
		`UPDATE point_accounts SET playtime_awarded_sec = CASE
		   WHEN playtime_awarded_sec < ? THEN ? ELSE playtime_awarded_sec END
		 WHERE user_id = ?`, seconds, seconds, userID)
	if err != nil {
		return fmt.Errorf("更新时长水位：%w", err)
	}
	return nil
}

// FirstUnusedItem 取一件未使用的道具 id（没有则 ErrNotFound）。
func (s *Store) FirstUnusedItem(userID int64, item string) (string, error) {
	var id string
	err := s.db.QueryRow(
		`SELECT id FROM inventory WHERE user_id = ? AND item = ? AND used_at = 0
		  ORDER BY created_at LIMIT 1`, userID, item).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", fmt.Errorf("查道具：%w", err)
	}
	return id, nil
}

// ItemByID 取背包里的一件（必须属于该账号）。
func (s *Store) ItemByID(userID int64, itemID string) (InventoryItem, error) {
	var it InventoryItem
	err := s.db.QueryRow(
		`SELECT id, item, item_type, COALESCE(payload, ''), COALESCE(ref_id, ''),
		        COALESCE(server_id, ''), used_at, created_at
		   FROM inventory WHERE id = ? AND user_id = ?`, itemID, userID,
	).Scan(&it.ID, &it.Item, &it.ItemType, &it.Payload, &it.RefID, &it.ServerID,
		&it.UsedAt, &it.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return InventoryItem{}, ErrNotFound
	}
	if err != nil {
		return InventoryItem{}, fmt.Errorf("读道具：%w", err)
	}
	return it, nil
}

// MarkItemUsed 标记道具已使用（可顺带记下发目标服与指令 id）。
// 返回 false 表示它已经被别人标记过了（并发兜底）。
func (s *Store) MarkItemUsed(itemID, refID, serverID string, now time.Time) (bool, error) {
	var refVal, srvVal any
	if refID != "" {
		refVal = refID
	}
	if serverID != "" {
		srvVal = serverID
	}
	res, err := s.db.Exec(
		`UPDATE inventory SET used_at = ?, ref_id = COALESCE(?, ref_id), server_id = COALESCE(?, server_id)
		  WHERE id = ? AND used_at = 0`,
		now.Unix(), refVal, srvVal, itemID)
	if err != nil {
		return false, fmt.Errorf("标记道具已用：%w", err)
	}
	n, _ := res.RowsAffected()
	return n > 0, nil
}
