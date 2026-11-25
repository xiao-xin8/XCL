package store

import (
	"testing"
	"time"
)

// 连签：昨天签过、连签 6 天 → 今天第 7 天，+5 基础 +20 奖励。
func TestCheckinStreakBonus(t *testing.T) {
	s := openTemp(t)
	now := time.Now()
	today := now.UTC().Add(8 * time.Hour).Format("2006-01-02")
	yesterday := now.Add(-24 * time.Hour).UTC().Add(8 * time.Hour).Format("2006-01-02")

	// 先签一次，得到账户行
	if _, _, _, err := s.Checkin(7, today, yesterday, 5, 20, 7, now); err != nil {
		t.Fatalf("签到失败：%v", err)
	}
	// 回拨成「昨天签过、连签 6、余额 30」，再签一次应当触发第 7 天奖励
	if _, err := s.db.Exec(
		`UPDATE point_accounts SET last_checkin_day = ?, streak_days = 6, points = 30 WHERE user_id = ?`,
		yesterday, 7,
	); err != nil {
		t.Fatalf("构造状态失败：%v", err)
	}
	// 清掉第一次签到留下的流水，只数第二次的两条
	if _, err := s.db.Exec(`DELETE FROM point_ledger WHERE user_id = ?`, 7); err != nil {
		t.Fatalf("清流水失败：%v", err)
	}

	already, gained, streak, err := s.Checkin(7, today, yesterday, 5, 20, 7, now)
	if err != nil {
		t.Fatalf("签到失败：%v", err)
	}
	if already || gained != 25 || streak != 7 {
		t.Fatalf("期望 +25 / streak 7，实际 already=%v gained=%d streak=%d", already, gained, streak)
	}

	acct, err := s.Points(7)
	if err != nil {
		t.Fatal(err)
	}
	if acct.Points != 55 {
		t.Fatalf("余额应为 55，实际 %d", acct.Points)
	}
	// 流水分两条：基础 + 奖励
	var n int
	if err := s.db.QueryRow(
		`SELECT COUNT(*) FROM point_ledger WHERE user_id = ? AND type IN ('checkin','streak_bonus')`, 7,
	).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 2 {
		t.Fatalf("应当有两条流水，实际 %d", n)
	}
}

// 同一天重复签到不会重复加分。
func TestCheckinIdempotent(t *testing.T) {
	s := openTemp(t)
	now := time.Now()
	today := now.UTC().Add(8 * time.Hour).Format("2006-01-02")

	if already, _, _, err := s.Checkin(9, today, today, 5, 20, 7, now); err != nil || already {
		t.Fatalf("首次签到异常 already=%v err=%v", already, err)
	}
	already, gained, _, err := s.Checkin(9, today, today, 5, 20, 7, now)
	if err != nil {
		t.Fatal(err)
	}
	if !already || gained != 0 {
		t.Fatalf("重复签到应当 already，实际 already=%v gained=%d", already, gained)
	}
}

// 扣分：余额不足不生效、余额够则原子扣减并记负流水。
func TestSpendPoints(t *testing.T) {
	s := openTemp(t)
	now := time.Now()
	if err := s.AddPoints(3, 10, "admin_grant", "测试", "", now); err != nil {
		t.Fatal(err)
	}
	ok, err := s.SpendPoints(3, 20, "redeem", "买不起", now)
	if err != nil || ok {
		t.Fatalf("余额不足应当失败，ok=%v err=%v", ok, err)
	}
	acct, _ := s.Points(3)
	if acct.Points != 10 {
		t.Fatalf("失败不该扣钱，余额 %d", acct.Points)
	}
	ok, err = s.SpendPoints(3, 4, "redeem", "买得起", now)
	if err != nil || !ok {
		t.Fatalf("应当扣款成功，ok=%v err=%v", ok, err)
	}
	acct, _ = s.Points(3)
	if acct.Points != 6 {
		t.Fatalf("余额应为 6，实际 %d", acct.Points)
	}
}

// 兑换：扣分与入背包同事务，余额不足时背包里不会多东西。
func TestRedeemAtomic(t *testing.T) {
	s := openTemp(t)
	now := time.Now()

	ok, err := s.Redeem(5, 8, "item-x", "bread", "item", `{"item":"bread","count":32}`, "redeem", "兑换面包", now)
	if err != nil || ok {
		t.Fatalf("没钱不该兑换成功，ok=%v err=%v", ok, err)
	}
	if items, _ := s.Items(5); len(items) != 0 {
		t.Fatalf("不该有背包记录，实际 %d", len(items))
	}

	if err := s.AddPoints(5, 20, "admin_grant", "测试", "", now); err != nil {
		t.Fatal(err)
	}
	ok, err = s.Redeem(5, 8, "item-y", "bread", "item", `{"item":"bread","count":32}`, "redeem", "兑换面包", now)
	if err != nil || !ok {
		t.Fatalf("应当兑换成功，ok=%v err=%v", ok, err)
	}
	acct, _ := s.Points(5)
	if acct.Points != 12 {
		t.Fatalf("余额应为 12，实际 %d", acct.Points)
	}
	items, _ := s.Items(5)
	if len(items) != 1 || items[0].Item != "bread" || items[0].ItemType != "item" {
		t.Fatalf("背包条目不对：%+v", items)
	}
}
