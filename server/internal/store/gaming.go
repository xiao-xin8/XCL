// 游戏服相关：注册信息、插件上报的玩家统计、下行指令队列。
//
// 这三张表原来在官网 D1，插件通过 /api/bridge/* 上报。整体搬过来以后，
// 插件只需要把接口地址指向 xcld —— 请求体与响应体保持原样，插件不用改协议。
package store

import (
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"time"
)

// Server 是一台已注册的游戏服。
type Server struct {
	ServerID    string
	Name        string
	CreatedAt   int64
	UseSiteAuth bool
	SecretHash  string
}

// ServerByID 读一台服务器。
func (s *Store) ServerByID(serverID string) (Server, error) {
	var srv Server
	var useAuth int
	err := s.db.QueryRow(
		`SELECT server_id, name, created_at, use_site_auth, secret_hash FROM servers WHERE server_id = ?`,
		serverID,
	).Scan(&srv.ServerID, &srv.Name, &srv.CreatedAt, &useAuth, &srv.SecretHash)
	if errors.Is(err, sql.ErrNoRows) {
		return Server{}, ErrNotFound
	}
	if err != nil {
		return Server{}, fmt.Errorf("读服务器：%w", err)
	}
	srv.UseSiteAuth = useAuth == 1
	return srv, nil
}

// Servers 全部服务器（新到旧）。
func (s *Store) Servers() ([]Server, error) {
	rows, err := s.db.Query(
		`SELECT server_id, name, created_at, use_site_auth, secret_hash FROM servers ORDER BY created_at`)
	if err != nil {
		return nil, fmt.Errorf("查服务器：%w", err)
	}
	defer rows.Close()
	var out []Server
	for rows.Next() {
		var srv Server
		var useAuth int
		if err := rows.Scan(&srv.ServerID, &srv.Name, &srv.CreatedAt, &useAuth, &srv.SecretHash); err != nil {
			return nil, fmt.Errorf("读服务器行：%w", err)
		}
		srv.UseSiteAuth = useAuth == 1
		out = append(out, srv)
	}
	return out, rows.Err()
}

// PlayerStat 是插件上报的一行统计（字段按官网表结构对齐）。
type PlayerStat struct {
	ServerID        string
	PlayerID        string
	Name            string
	FirstSeen       int64
	LastSeen        int64
	FirstPlayed     *int64
	LastPlayed      *int64
	World           *string
	X, Y, Z         *float64
	Health          *float64
	MaxHealth       *float64
	Hunger          *float64
	Saturation      *float64
	Level           *int64
	Gamemode        *string
	IP              *string
	PlaytimeSeconds int64
	Deaths          int64
	PlayerKills     int64
	MobKills        int64
	Jumps           int64
	WalkCm          int64
	SprintCm        int64
	FlyCm           int64
	SwimCm          int64
	Inventory       *string
	EnderChest      *string
	UpdatedAt       int64
}

// UpsertPlayerStat 写入一条统计（同服同人覆盖）。
func (s *Store) UpsertPlayerStat(st PlayerStat) error {
	_, err := s.db.Exec(
		`INSERT INTO player_stats (
		   server_id, player_id, name, first_seen, last_seen, first_played, last_played,
		   world, x, y, z, health, max_health, hunger, saturation, level, gamemode, ip,
		   playtime_seconds, deaths, player_kills, mob_kills, jumps, walk_cm, sprint_cm,
		   fly_cm, swim_cm, inventory, ender_chest, updated_at)
		 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		 ON CONFLICT(server_id, player_id) DO UPDATE SET
		   name = excluded.name,
		   last_seen = excluded.last_seen,
		   first_played = COALESCE(excluded.first_played, player_stats.first_played),
		   last_played = COALESCE(excluded.last_played, player_stats.last_played),
		   world = excluded.world, x = excluded.x, y = excluded.y, z = excluded.z,
		   health = excluded.health, max_health = excluded.max_health,
		   hunger = excluded.hunger, saturation = excluded.saturation,
		   level = excluded.level, gamemode = excluded.gamemode, ip = excluded.ip,
		   playtime_seconds = excluded.playtime_seconds,
		   deaths = excluded.deaths, player_kills = excluded.player_kills,
		   mob_kills = excluded.mob_kills, jumps = excluded.jumps,
		   walk_cm = excluded.walk_cm, sprint_cm = excluded.sprint_cm,
		   fly_cm = excluded.fly_cm, swim_cm = excluded.swim_cm,
		   inventory = COALESCE(excluded.inventory, player_stats.inventory),
		   ender_chest = COALESCE(excluded.ender_chest, player_stats.ender_chest),
		   updated_at = excluded.updated_at`,
		st.ServerID, st.PlayerID, st.Name, st.FirstSeen, st.LastSeen, st.FirstPlayed, st.LastPlayed,
		st.World, st.X, st.Y, st.Z, st.Health, st.MaxHealth, st.Hunger, st.Saturation,
		st.Level, st.Gamemode, st.IP, st.PlaytimeSeconds, st.Deaths, st.PlayerKills,
		st.MobKills, st.Jumps, st.WalkCm, st.SprintCm, st.FlyCm, st.SwimCm,
		st.Inventory, st.EnderChest, st.UpdatedAt,
	)
	if err != nil {
		return fmt.Errorf("写玩家统计：%w", err)
	}
	return nil
}

// PlayerStatsByPlayerID 读某玩家（player_id 通常是账号 uuid）在所有服务器的统计行。
// 按 last_seen 从新到旧返回——上层做多服合并时，最新那台提供即时状态（位置/血量等）。
func (s *Store) PlayerStatsByPlayerID(playerID string) ([]PlayerStat, error) {
	rows, err := s.db.Query(
		`SELECT server_id, player_id, name, first_seen, last_seen, first_played, last_played,
		        world, x, y, z, health, max_health, hunger, saturation, level, gamemode, ip,
		        playtime_seconds, deaths, player_kills, mob_kills, jumps, walk_cm, sprint_cm,
		        fly_cm, swim_cm, inventory, ender_chest, updated_at
		   FROM player_stats WHERE player_id = ? ORDER BY last_seen DESC`, playerID)
	if err != nil {
		return nil, fmt.Errorf("查玩家统计：%w", err)
	}
	defer rows.Close()

	var out []PlayerStat
	for rows.Next() {
		var st PlayerStat
		var firstPlayed, lastPlayed, level sql.NullInt64
		var world, gamemode, ip, inventory, enderChest sql.NullString
		var x, y, z, health, maxHealth, hunger, saturation sql.NullFloat64
		if err := rows.Scan(
			&st.ServerID, &st.PlayerID, &st.Name, &st.FirstSeen, &st.LastSeen,
			&firstPlayed, &lastPlayed, &world, &x, &y, &z, &health, &maxHealth,
			&hunger, &saturation, &level, &gamemode, &ip,
			&st.PlaytimeSeconds, &st.Deaths, &st.PlayerKills, &st.MobKills,
			&st.Jumps, &st.WalkCm, &st.SprintCm, &st.FlyCm, &st.SwimCm,
			&inventory, &enderChest, &st.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("读玩家统计行：%w", err)
		}
		if firstPlayed.Valid { st.FirstPlayed = &firstPlayed.Int64 }
		if lastPlayed.Valid { st.LastPlayed = &lastPlayed.Int64 }
		if world.Valid { st.World = &world.String }
		if x.Valid { st.X = &x.Float64 }
		if y.Valid { st.Y = &y.Float64 }
		if z.Valid { st.Z = &z.Float64 }
		if health.Valid { st.Health = &health.Float64 }
		if maxHealth.Valid { st.MaxHealth = &maxHealth.Float64 }
		if hunger.Valid { st.Hunger = &hunger.Float64 }
		if saturation.Valid { st.Saturation = &saturation.Float64 }
		if level.Valid { st.Level = &level.Int64 }
		if gamemode.Valid { st.Gamemode = &gamemode.String }
		if ip.Valid { st.IP = &ip.String }
		if inventory.Valid { st.Inventory = &inventory.String }
		if enderChest.Valid { st.EnderChest = &enderChest.String }
		out = append(out, st)
	}
	return out, rows.Err()
}

// SumPlaytime 某账号全部角色的累计在线时长（秒）。
func (s *Store) SumPlaytime(playerIDs []string) (int64, error) {
	if len(playerIDs) == 0 {
		return 0, nil
	}
	var total int64
	// player_id 是外部传入的 uuid 列表，逐个加起来避免拼 SQL 注入面
	for _, id := range playerIDs {
		var n int64
		err := s.db.QueryRow(
			`SELECT COALESCE(SUM(playtime_seconds), 0) FROM player_stats WHERE player_id = ?`, id,
		).Scan(&n)
		if err != nil {
			return 0, fmt.Errorf("统计时长：%w", err)
		}
		total += n
	}
	return total, nil
}

// PlayerOnlineSince 某个角色在这个时间点之后有没有在线记录。
func (s *Store) PlayerOnlineSince(playerID string, since time.Time) (bool, error) {
	var n int
	err := s.db.QueryRow(
		`SELECT COUNT(*) FROM player_stats WHERE player_id = ? AND last_seen >= ?`,
		playerID, since.Unix()).Scan(&n)
	if err != nil {
		return false, fmt.Errorf("查在线状态：%w", err)
	}
	return n > 0, nil
}

// ---------- 下行指令队列 ----------

// BridgeCommand 是一条待下发的指令。
type BridgeCommand struct {
	ID        string
	ServerID  *string
	PlayerID  string
	Action    string
	Payload   *string
	Status    string
	Attempts  int64
	CreatedAt int64
	IssuedAt  *int64
	DoneAt    *int64
}

// EnqueueCommand 入队一条指令。serverID 为空表示所有服务器。
func (s *Store) EnqueueCommand(serverID *string, playerID, action string, payload *string, now time.Time) (string, error) {
	id := newHexID()
	_, err := s.db.Exec(
		`INSERT INTO bridge_commands (id, server_id, player_id, action, payload, status, attempts, created_at)
		 VALUES (?, ?, ?, ?, ?, 'pending', 0, ?)`,
		id, serverID, playerID, action, payload, now.Unix(),
	)
	if err != nil {
		return "", fmt.Errorf("入队指令：%w", err)
	}
	return id, nil
}

// PendingCommands 某服待下发的指令（含「所有服务器」）。
func (s *Store) PendingCommands(serverID string) ([]BridgeCommand, error) {
	rows, err := s.db.Query(
		`SELECT id, server_id, player_id, action, payload, status, attempts, created_at, issued_at, done_at
		   FROM bridge_commands
		  WHERE status = 'pending' AND (server_id = ? OR server_id IS NULL)
		  ORDER BY created_at`, serverID)
	if err != nil {
		return nil, fmt.Errorf("查待发指令：%w", err)
	}
	defer rows.Close()
	var out []BridgeCommand
	for rows.Next() {
		var c BridgeCommand
		if err := rows.Scan(&c.ID, &c.ServerID, &c.PlayerID, &c.Action, &c.Payload,
			&c.Status, &c.Attempts, &c.CreatedAt, &c.IssuedAt, &c.DoneAt); err != nil {
			return nil, fmt.Errorf("读指令：%w", err)
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// MarkCommandIssued 标记已下发（累计尝试次数）。
func (s *Store) MarkCommandIssued(id string, now time.Time) error {
	_, err := s.db.Exec(
		`UPDATE bridge_commands SET status = 'issued', issued_at = COALESCE(issued_at, ?), attempts = attempts + 1
		  WHERE id = ?`, now.Unix(), id)
	if err != nil {
		return fmt.Errorf("标记指令已发：%w", err)
	}
	return nil
}

// AckCommand 插件回执：成功置 done；失败回 pending，超过 maxAttempts 置 failed。
func (s *Store) AckCommand(id string, ok bool, maxAttempts int64, now time.Time) error {
	if ok {
		_, err := s.db.Exec(
			`UPDATE bridge_commands SET status = 'done', done_at = ? WHERE id = ?`, now.Unix(), id)
		if err != nil {
			return fmt.Errorf("标记指令完成：%w", err)
		}
		return nil
	}
	_, err := s.db.Exec(
		`UPDATE bridge_commands SET status = CASE WHEN attempts >= ? THEN 'failed' ELSE 'pending' END
		  WHERE id = ?`, maxAttempts, id)
	if err != nil {
		return fmt.Errorf("指令重试处理：%w", err)
	}
	return nil
}

// CommandByID 读一条指令（仓库状态展示用）。
func (s *Store) CommandByID(id string) (BridgeCommand, error) {
	var c BridgeCommand
	err := s.db.QueryRow(
		`SELECT id, server_id, player_id, action, payload, status, attempts, created_at, issued_at, done_at
		   FROM bridge_commands WHERE id = ?`, id,
	).Scan(&c.ID, &c.ServerID, &c.PlayerID, &c.Action, &c.Payload, &c.Status,
		&c.Attempts, &c.CreatedAt, &c.IssuedAt, &c.DoneAt)
	if errors.Is(err, sql.ErrNoRows) {
		return BridgeCommand{}, ErrNotFound
	}
	if err != nil {
		return BridgeCommand{}, fmt.Errorf("读指令：%w", err)
	}
	return c, nil
}

// newHexID 生成 16 字节随机 id（hex，32 字符），和官网时期的 uuidNoDash 等长。
func newHexID() string {
	buf := make([]byte, 16)
	if _, err := rand.Read(buf); err != nil {
		return fmt.Sprintf("%d", time.Now().UnixNano())
	}
	return hex.EncodeToString(buf)
}

// SaveServer 注册/更新一台服务器（迁移与测试用）。
func (s *Store) SaveServer(srv Server) error {
	useAuth := 1
	if !srv.UseSiteAuth {
		useAuth = 0
	}
	_, err := s.db.Exec(
		`INSERT INTO servers (server_id, name, created_at, use_site_auth, secret_hash)
		 VALUES (?, ?, ?, ?, ?)
		 ON CONFLICT(server_id) DO UPDATE SET
		   name = excluded.name, use_site_auth = excluded.use_site_auth,
		   secret_hash = excluded.secret_hash`,
		srv.ServerID, srv.Name, srv.CreatedAt, useAuth, srv.SecretHash)
	if err != nil {
		return fmt.Errorf("写服务器：%w", err)
	}
	return nil
}

// PlayerStatByName 取某个角色在某服的统计（测试与后台排查用）。
func (s *Store) PlayerStatByName(serverID, name string) (PlayerStat, error) {
	var st PlayerStat
	err := s.db.QueryRow(
		`SELECT server_id, player_id, name, first_seen, last_seen, playtime_seconds, updated_at
		   FROM player_stats WHERE server_id = ? AND name = ?`, serverID, name,
	).Scan(&st.ServerID, &st.PlayerID, &st.Name, &st.FirstSeen, &st.LastSeen,
		&st.PlaytimeSeconds, &st.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return PlayerStat{}, ErrNotFound
	}
	if err != nil {
		return PlayerStat{}, fmt.Errorf("读玩家统计：%w", err)
	}
	return st, nil
}

// DeliveryServers 能接收游戏物品的服务器（使用了本站鉴权的）。
func (s *Store) DeliveryServers() ([]Server, error) {
	all, err := s.Servers()
	if err != nil {
		return nil, err
	}
	out := make([]Server, 0, len(all))
	for _, srv := range all {
		if srv.UseSiteAuth {
			out = append(out, srv)
		}
	}
	return out, nil
}

// LeaderboardEntry 是排行榜的一行，只含公开字段（名字 + 数值），
// 绝不带 uuid / IP / 坐标 / 背包——与官网时期的脱敏口径一致。
type LeaderboardEntry struct {
	Name  string
	Value int64
}

// Leaderboard 某服某个榜单的 Top N。
//
// valueColumn 只能来自 API 层的白名单映射（playtime_seconds / player_kills /
// walk_cm+sprint_cm），不接受任何用户输入，避免拼接注入。
// 只取数值 > 0 的行：没数据的玩家不该占榜尾。
func (s *Store) Leaderboard(serverID, valueColumn string, limit int) ([]LeaderboardEntry, error) {
	rows, err := s.db.Query(
		`SELECT name, `+valueColumn+` AS value
		   FROM player_stats
		  WHERE server_id = ? AND `+valueColumn+` > 0
		  ORDER BY `+valueColumn+` DESC, last_seen DESC
		  LIMIT ?`, serverID, limit,
	)
	if err != nil {
		return nil, fmt.Errorf("查排行榜：%w", err)
	}
	defer rows.Close()

	out := make([]LeaderboardEntry, 0, limit)
	for rows.Next() {
		var e LeaderboardEntry
		if err := rows.Scan(&e.Name, &e.Value); err != nil {
			return nil, fmt.Errorf("读排行榜行：%w", err)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}
