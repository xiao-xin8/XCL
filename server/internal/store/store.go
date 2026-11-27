// Package store 是账号台账（SQLite）。
//
// 为什么是数据库而不是一个 JSON 文件：账号系统要做的是「多个人同时注册、
// 同时登录、随时封号」，这些都是事务性写入。单文件读写要靠自己加锁、
// 自己保证原子性、自己处理「写到一半断电」，等于重写一遍数据库。
// SQLite 是单文件、零运维、有事务，正好卡在两者中间。
//
// 驱动用 modernc.org/sqlite（纯 Go，无 CGO）：交叉编译到 Linux 只要
// `GOOS=linux GOARCH=amd64 go build`，不需要目标机器装 gcc。
package store

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/xin-craft/xcl-server/internal/auth"

	_ "modernc.org/sqlite"
)

// ErrUsernameTaken 表示用户名已被占用。
var ErrUsernameTaken = errors.New("用户名已被占用")

// ErrNotFound 表示记录不存在。
var ErrNotFound = errors.New("记录不存在")

// User 是账号。
//
// UUID 是创建时定下、之后不再变的：改名只改 Username，UUID 保持原值。
// 这一点和外置登录强相关 —— 服务器侧按 UUID 存玩家数据（领地、经济），
// 如果改名时重算 UUID，那些数据会瞬间认不出人来。
type User struct {
	ID           int64
	Username     string
	UUID         string
	Email        string
	CreatedAt    int64
	LastLoginAt  int64
	Banned       bool
	BannedReason string
}

// Session 是一条登录态。
//
// 令牌本身是签名自包含的，这张表存在的唯一意义是能作废：
// 退出登录、改密码、封号时把对应行标记掉，桥接下一笔连接就拒。
type Session struct {
	ID         string
	UserID     int64
	CreatedAt  int64
	ExpiresAt  int64
	LastSeenAt int64
	DeviceName string
	Revoked    bool
}

// Store 包住一个 SQLite 连接池。
type Store struct {
	db   *sql.DB
	path string
}

const schema = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT    NOT NULL COLLATE NOCASE,
  uuid          TEXT    NOT NULL DEFAULT '',
  email         TEXT    NOT NULL DEFAULT '',
  password_hash TEXT    NOT NULL,
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER NOT NULL DEFAULT 0,
  banned        INTEGER NOT NULL DEFAULT 0,
  banned_reason TEXT    NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users(username COLLATE NOCASE);
-- uuid 的唯一索引不放在这里：老库还没有这一列，建索引会直接报错。
-- 由 migrate() 在 ALTER 之后补建。
-- 注册日上限要按 created_at 数今天注册了多少个，没索引就是每次注册全表扫一遍
CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at);

CREATE TABLE IF NOT EXISTS sessions (
  id           TEXT    PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   TEXT    NOT NULL,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL DEFAULT 0,
  device_name  TEXT    NOT NULL DEFAULT '',
  revoked      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_exp  ON sessions(expires_at);

-- Yggdrasil（MC 外置登录）的访问令牌。
-- 和上面的 sessions 分开：那边是启动器用的自签 Ed25519 令牌，这边是 Minecraft
-- 客户端认的不透明字符串。两者生命周期、吊销语义都不同，混在一张表里迟早出事。
-- 只存 sha256：库被拖走也换不出能用的令牌。
CREATE TABLE IF NOT EXISTS ygg_tokens (
  token_hash   TEXT    PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_token TEXT    NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  revoked      INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_ygg_tokens_user ON ygg_tokens(user_id);
CREATE INDEX IF NOT EXISTS idx_ygg_tokens_exp  ON ygg_tokens(expires_at);

-- 邮箱验证码：一次性，按「邮箱 + 用途」覆盖写。
-- 只存哈希，和服务端密钥一起算 —— 库被拖走也换不出能用的验证码。
CREATE TABLE IF NOT EXISTS email_codes (
  email      TEXT    NOT NULL,
  purpose    TEXT    NOT NULL,
  code_hash  TEXT    NOT NULL,
  expires_at INTEGER NOT NULL,
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (email, purpose)
);

-- 发信流水：只用于限流统计（每邮箱 / 每 IP / 全局），过期就删。
CREATE TABLE IF NOT EXISTS email_sends (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  email      TEXT    NOT NULL,
  ip         TEXT    NOT NULL DEFAULT '',
  purpose    TEXT    NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_email_sends_email ON email_sends(email, created_at);
CREATE INDEX IF NOT EXISTS idx_email_sends_ip    ON email_sends(ip, created_at);
CREATE INDEX IF NOT EXISTS idx_email_sends_at    ON email_sends(created_at);

-- 素材库：玩家自己上传的皮肤/披风。文件按内容寻址存在 skins/ 目录，
-- 这里只记元数据；ID 沿用官网时期的 s_<hash24> 格式，迁移不用改前端。
CREATE TABLE IF NOT EXISTS textures (
  id         TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  type       TEXT    NOT NULL,
  name       TEXT    NOT NULL DEFAULT '',
  public     INTEGER NOT NULL DEFAULT 0,
  hash       TEXT    NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_textures_user   ON textures(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_textures_public ON textures(public, type, created_at);

-- 已购的内建皮肤/披风（id = 官网 public/skins 下的文件名）。
-- 图片本身是站点静态资源，不用搬；这里只记「谁拥有哪几个」。
CREATE TABLE IF NOT EXISTS user_skins (
  user_id    INTEGER NOT NULL,
  skin_id    TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, skin_id)
);
CREATE TABLE IF NOT EXISTS user_capes (
  user_id    INTEGER NOT NULL,
  cape_id    TEXT    NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, cape_id)
);

-- 积分账户（每个账号一行）。规则与官网一致：签到 5、连签每 7 天 +20、
-- 公开素材 3/天最多 3 个、每日在线 5、时长每 30 分钟 +3（水位只增不回退）。
CREATE TABLE IF NOT EXISTS point_accounts (
  user_id               INTEGER PRIMARY KEY,
  points                INTEGER NOT NULL DEFAULT 0,
  total_earned          INTEGER NOT NULL DEFAULT 0,
  last_checkin_day      TEXT,
  checkin_count         INTEGER NOT NULL DEFAULT 0,
  streak_days           INTEGER NOT NULL DEFAULT 0,
  playtime_awarded_sec  INTEGER NOT NULL DEFAULT 0,
  updated_at            INTEGER NOT NULL DEFAULT 0
);

-- 积分流水。day 是北京时间日期键，「每日一次」的判定只看它。
CREATE TABLE IF NOT EXISTS point_ledger (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  amount     INTEGER NOT NULL,
  type       TEXT    NOT NULL,
  note       TEXT,
  day        TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_point_ledger_user ON point_ledger(user_id, created_at DESC);
-- 只给 online 加唯一：同一人同一天只能拿一次「每日在线」
CREATE UNIQUE INDEX IF NOT EXISTS idx_point_ledger_online
  ON point_ledger(user_id, type, day) WHERE type = 'online';

-- 背包：兑换出来的道具/游戏物品。used_at = 0 表示还没用。
CREATE TABLE IF NOT EXISTS inventory (
  id         TEXT    PRIMARY KEY,
  user_id    INTEGER NOT NULL,
  item       TEXT    NOT NULL,
  item_type  TEXT    NOT NULL,
  payload    TEXT,
  ref_id     TEXT,
  server_id  TEXT,
  used_at    INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inventory_user ON inventory(user_id, item, used_at);

-- 已注册的游戏服务器（插件 config.yml 的 server-id）。
-- 第三方服有各自的 secret_hash；官方服留空表示用全局密钥。
CREATE TABLE IF NOT EXISTS servers (
  server_id     TEXT    PRIMARY KEY,
  name          TEXT    NOT NULL,
  created_at    INTEGER NOT NULL,
  use_site_auth INTEGER NOT NULL DEFAULT 1,
  secret_hash   TEXT    NOT NULL DEFAULT ''
);

-- 插件上报的玩家统计（每服每人一行），在线/时长奖励的数据源。
CREATE TABLE IF NOT EXISTS player_stats (
  server_id        TEXT    NOT NULL,
  player_id        TEXT    NOT NULL,
  name             TEXT    NOT NULL,
  first_seen       INTEGER NOT NULL DEFAULT 0,
  last_seen        INTEGER NOT NULL DEFAULT 0,
  first_played     INTEGER,
  last_played      INTEGER,
  world            TEXT,
  x                REAL, y REAL, z REAL,
  health           REAL, max_health REAL, hunger REAL, saturation REAL,
  level            INTEGER, gamemode TEXT, ip TEXT,
  playtime_seconds INTEGER NOT NULL DEFAULT 0,
  deaths           INTEGER NOT NULL DEFAULT 0,
  player_kills     INTEGER NOT NULL DEFAULT 0,
  mob_kills        INTEGER NOT NULL DEFAULT 0,
  jumps            INTEGER NOT NULL DEFAULT 0,
  walk_cm          INTEGER NOT NULL DEFAULT 0,
  sprint_cm        INTEGER NOT NULL DEFAULT 0,
  fly_cm           INTEGER NOT NULL DEFAULT 0,
  swim_cm          INTEGER NOT NULL DEFAULT 0,
  inventory        TEXT,
  ender_chest      TEXT,
  updated_at       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (server_id, player_id)
);
CREATE INDEX IF NOT EXISTS idx_player_stats_name ON player_stats(server_id, player_id);

-- 下行指令队列：pending → issued（随上报下发）→ done / failed。
-- server_id 为 NULL 表示「所有服务器」（踢人这类）。
CREATE TABLE IF NOT EXISTS bridge_commands (
  id         TEXT    PRIMARY KEY,
  server_id  TEXT,
  player_id  TEXT    NOT NULL,
  action     TEXT    NOT NULL,
  payload    TEXT,
  status     TEXT    NOT NULL DEFAULT 'pending',
  attempts   INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  issued_at  INTEGER,
  done_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_bridge_commands_status ON bridge_commands(status, created_at);

-- 联机房间：持久实体，不是一次会话。
--
-- 和常见做法最大的区别：房间建了就一直存在，房主下线只把 online 置 0，
-- 不删行、不做过期清理。所以「房号」是永久的，界面上要区分「房主在/不在」，
-- 而不是「房间存在/不存在」。
--
-- net_name / net_secret 是真正给 EasyTier 组网用的身份，由服务端随机生成，
-- 用户看不到；用户填的房名和密码只是「人」这一层的标签与门禁。
-- net_secret 存的是密文（见 internal/secure），因为它必须能还原成原文下发。
--
-- deleted 是软删：删掉的房号 30 天内仍占位，避免旧房号指到别人新建的房间。
CREATE TABLE IF NOT EXISTS rooms (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  no             TEXT    NOT NULL,
  name           TEXT    NOT NULL,
  -- 房间介绍：只在房间概览页展示的一段话，可为空。
  description    TEXT    NOT NULL DEFAULT '',
  is_private     INTEGER NOT NULL DEFAULT 0,
  password_hash  TEXT    NOT NULL DEFAULT '',
  net_name       TEXT    NOT NULL,
  net_secret     TEXT    NOT NULL,
  cover          TEXT    NOT NULL DEFAULT '',
  game_version   TEXT    NOT NULL DEFAULT '',
  loader         TEXT    NOT NULL DEFAULT '',
  max_players    INTEGER NOT NULL DEFAULT 8,
  online         INTEGER NOT NULL DEFAULT 0,
  players        INTEGER NOT NULL DEFAULT 0,
  host_ip        TEXT    NOT NULL DEFAULT '',
  mc_port        INTEGER NOT NULL DEFAULT 0,
  node           TEXT    NOT NULL DEFAULT '',
  session_id     TEXT    NOT NULL DEFAULT '',
  session_started_at INTEGER NOT NULL DEFAULT 0,
  deleted        INTEGER NOT NULL DEFAULT 0,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  -- 每次写（改名 / 改设置 / 开会话 / 关房 / 换封面）都 +1。
  -- 客户端的「变化通知」靠它判断：数字变了才推，不用自己比对整份内容。
  revision       INTEGER NOT NULL DEFAULT 0,
  last_online_at INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_rooms_no ON rooms(no);
CREATE INDEX IF NOT EXISTS idx_rooms_owner  ON rooms(owner_id, created_at);
-- 大厅列表的默认排序：在线优先、最近开过房的靠前
CREATE INDEX IF NOT EXISTS idx_rooms_lobby  ON rooms(deleted, online, last_online_at);
`

// Open 打开（必要时创建）数据库。
func Open(path string) (*Store, error) {
	if dir := filepath.Dir(path); dir != "" && dir != "." {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return nil, fmt.Errorf("创建数据目录：%w", err)
		}
	}

	// WAL 让读不阻塞写；busy_timeout 兜住「两个请求同时写」的那一小段；
	// synchronous=NORMAL 在 WAL 下已经足够安全（断电最多丢最后几条事务）。
	dsn := "file:" + filepath.ToSlash(path) +
		"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)" +
		"&_pragma=foreign_keys(1)&_pragma=synchronous(NORMAL)"

	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, fmt.Errorf("打开数据库：%w", err)
	}
	// SQLite 的写是串行的，连接数开太多只会互相等锁
	db.SetMaxOpenConns(8)
	db.SetMaxIdleConns(4)
	db.SetConnMaxLifetime(time.Hour)

	if _, err := db.Exec(schema); err != nil {
		_ = db.Close()
		return nil, fmt.Errorf("建表：%w", err)
	}
	s := &Store{db: db, path: path}
	if err := s.migrate(); err != nil {
		_ = db.Close()
		return nil, err
	}
	return s, nil
}

// migrate 处理「老库补列 + 补数据」。
//
// 为什么不用 CREATE TABLE IF NOT EXISTS 解决：那个只对「表不存在」生效，
// 老库已经建好了，加列必须 ALTER。凡是新增列都走这里，别在 schema 里写死。
func (s *Store) migrate() error {
	has, err := s.hasColumn("users", "uuid")
	if err != nil {
		return err
	}
	if !has {
		if _, err := s.db.Exec(`ALTER TABLE users ADD COLUMN uuid TEXT NOT NULL DEFAULT ''`); err != nil {
			return fmt.Errorf("给 users 加 uuid 列：%w", err)
		}
	}
	// 官网时期留下的账号资料：外观与身份属性。
	// 单独一组列，而不是塞进 User 结构体的每次扫描 —— 外观只在少数接口用得上，
	// 让所有查询都多读四列不值得。
	extra := map[string]string{
		"avatar_hash":   `TEXT NOT NULL DEFAULT ''`,
		"skin_hash":     `TEXT NOT NULL DEFAULT ''`,
		"cape_hash":     `TEXT NOT NULL DEFAULT ''`,
		"texture_model": `TEXT NOT NULL DEFAULT 'default'`,
		"role":          `TEXT NOT NULL DEFAULT 'user'`,
		"banned_until":  `INTEGER NOT NULL DEFAULT 0`,
		// 邮箱验证时间（Unix 秒）。0 = 没验证过。
		// 老账号都是 0，但登录不受影响 —— 只有「找回密码 / 换邮箱」要求验证过。
		"email_verified_at": `INTEGER NOT NULL DEFAULT 0`,
	}
	for col, decl := range extra {
		has, err := s.hasColumn("users", col)
		if err != nil {
			return err
		}
		if has {
			continue
		}
		if _, err := s.db.Exec(fmt.Sprintf(`ALTER TABLE users ADD COLUMN %s %s`, col, decl)); err != nil {
			return fmt.Errorf("给 users 加 %s 列：%w", col, err)
		}
	}
	// 列确定存在之后才能建唯一索引（放在 schema 里会让老库直接建表失败）
	if _, err := s.db.Exec(
		`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_uuid ON users(uuid) WHERE uuid <> ''`); err != nil {
		return fmt.Errorf("建 uuid 索引：%w", err)
	}
	// 邮箱唯一（非空、大小写不敏感）。建之前先确认没有重复：老库真撞了的话，
	// 宁可少一个索引也别让服务起不来 —— 数据清干净后下次启动会自动补上。
	var emailDup int
	if err := s.db.QueryRow(
		`SELECT COUNT(*) FROM (SELECT lower(email) AS e FROM users WHERE email <> ''
		    GROUP BY lower(email) HAVING COUNT(*) > 1)`,
	).Scan(&emailDup); err != nil {
		return fmt.Errorf("检查邮箱重复：%w", err)
	}
	if emailDup == 0 {
		if _, err := s.db.Exec(
			`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email
			   ON users(email COLLATE NOCASE) WHERE email <> ''`); err != nil {
			return fmt.Errorf("建 email 索引：%w", err)
		}
	}
	// 房间的写入计数列。rooms 是后来才加的表，老库里的 rooms 没有这一列，
	// 而它参与所有查询 —— 不补就会在 SELECT 上直接报 no such column。
	roomsHasRev, err := s.hasColumn("rooms", "revision")
	if err != nil {
		return err
	}
	if !roomsHasRev {
		if _, err := s.db.Exec(
			`ALTER TABLE rooms ADD COLUMN revision INTEGER NOT NULL DEFAULT 0`); err != nil {
			return fmt.Errorf("给 rooms 加 revision 列：%w", err)
		}
	}

	// 房间介绍列：同样是后加的列，老库得补。
	roomsHasDesc, err := s.hasColumn("rooms", "description")
	if err != nil {
		return err
	}
	if !roomsHasDesc {
		if _, err := s.db.Exec(
			`ALTER TABLE rooms ADD COLUMN description TEXT NOT NULL DEFAULT ''`); err != nil {
			return fmt.Errorf("给 rooms 加 description 列：%w", err)
		}
	}

	rows, err := s.db.Query(`SELECT id, username FROM users WHERE uuid = ''`)
	if err != nil {
		return fmt.Errorf("查缺少 UUID 的账号：%w", err)
	}
	type pending struct {
		id   int64
		name string
	}
	var list []pending
	for rows.Next() {
		var p pending
		if err := rows.Scan(&p.id, &p.name); err != nil {
			rows.Close()
			return fmt.Errorf("读账号：%w", err)
		}
		list = append(list, p)
	}
	rows.Close()
	for _, p := range list {
		if _, err := s.db.Exec(`UPDATE users SET uuid = ? WHERE id = ?`, auth.OfflineUUID(p.name), p.id); err != nil {
			return fmt.Errorf("补账号 UUID：%w", err)
		}
	}
	return nil
}

func (s *Store) hasColumn(table, column string) (bool, error) {
	rows, err := s.db.Query(fmt.Sprintf(`PRAGMA table_info(%s)`, table))
	if err != nil {
		return false, fmt.Errorf("读表结构：%w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var (
			cid       int
			name      string
			ctype     string
			notnull   int
			dfltValue any
			pk        int
		)
		if err := rows.Scan(&cid, &name, &ctype, &notnull, &dfltValue, &pk); err != nil {
			return false, fmt.Errorf("读列信息：%w", err)
		}
		if name == column {
			return true, nil
		}
	}
	return false, rows.Err()
}

// Close 关闭数据库。
func (s *Store) Close() error { return s.db.Close() }

// Path 返回数据库文件路径（启动日志里打出来）。
func (s *Store) Path() string { return s.path }

// ---------- 账号 ----------

// CreateUser 建账号。用户名重复返回 ErrUsernameTaken。
//
// UUID 在这里一次算定（offline 规则），此后永不改变 —— 改名只动 username。
func (s *Store) CreateUser(username, passwordHash string, now time.Time) (User, error) {
	res, err := s.db.Exec(
		`INSERT INTO users (username, uuid, password_hash, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)`,
		username, auth.OfflineUUID(username), passwordHash, now.Unix(), now.Unix(),
	)
	if err != nil {
		// 唯一索引冲突的判定不靠错误串匹配不行（驱动的错误码各家不同），
		// 这里退一步：冲突后回查一次，能查到就说明是重名。
		if _, _, lookupErr := s.UserByName(username); lookupErr == nil {
			return User{}, ErrUsernameTaken
		}
		return User{}, fmt.Errorf("写入账号：%w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return User{}, fmt.Errorf("读取新账号 id：%w", err)
	}
	return User{ID: id, Username: username, UUID: auth.OfflineUUID(username),
		CreatedAt: now.Unix(), LastLoginAt: now.Unix()}, nil
}

// UserByEmail 按邮箱查账号。官网老账号用邮箱登录，迁移后仍要能用邮箱登。
func (s *Store) UserByEmail(email string) (User, string, error) {
	var user User
	var hash string
	var banned int
	err := s.db.QueryRow(
		`SELECT id, username, uuid, email, password_hash, created_at, last_login_at, banned, banned_reason
		   FROM users WHERE email <> '' AND email = ? COLLATE NOCASE`, strings.TrimSpace(email),
	).Scan(&user.ID, &user.Username, &user.UUID, &user.Email, &hash, &user.CreatedAt,
		&user.LastLoginAt, &banned, &user.BannedReason)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, "", ErrNotFound
	}
	if err != nil {
		return User{}, "", fmt.Errorf("按邮箱查账号：%w", err)
	}
	user.Banned = banned != 0
	return user, hash, nil
}

// ---------- 账号外观（皮肤 / 披风 / 头像） ----------

// Appearance 是账号当前装备的外观。hash 为空表示没有。
type Appearance struct {
	AvatarHash   string
	SkinHash     string
	CapeHash     string
	TextureModel string
}

// Appearance 读账号外观。
func (s *Store) Appearance(userID int64) (Appearance, error) {
	var a Appearance
	err := s.db.QueryRow(
		`SELECT avatar_hash, skin_hash, cape_hash, texture_model FROM users WHERE id = ?`, userID,
	).Scan(&a.AvatarHash, &a.SkinHash, &a.CapeHash, &a.TextureModel)
	if errors.Is(err, sql.ErrNoRows) {
		return Appearance{}, ErrNotFound
	}
	if err != nil {
		return Appearance{}, fmt.Errorf("读外观：%w", err)
	}
	return a, nil
}

// SetTexture 写入皮肤或披风的 hash（空串表示卸下），同时记录模型。
//
// 只更新指定的那一列：换皮肤不该把披风顺手清掉。
func (s *Store) SetTexture(userID int64, kind, hash, model string) error {
	col := "skin_hash"
	if kind == "cape" {
		col = "cape_hash"
	}
	q := fmt.Sprintf(`UPDATE users SET %s = ? WHERE id = ?`, col)
	if kind != "cape" && model != "" {
		q = `UPDATE users SET skin_hash = ?, texture_model = ? WHERE id = ?`
		if _, err := s.db.Exec(q, hash, model, userID); err != nil {
			return fmt.Errorf("更新皮肤：%w", err)
		}
		return nil
	}
	if _, err := s.db.Exec(q, hash, userID); err != nil {
		return fmt.Errorf("更新纹理：%w", err)
	}
	return nil
}

// SetAvatar 写入头像 hash。
func (s *Store) SetAvatar(userID int64, hash string) error {
	if _, err := s.db.Exec(`UPDATE users SET avatar_hash = ? WHERE id = ?`, hash, userID); err != nil {
		return fmt.Errorf("更新头像：%w", err)
	}
	return nil
}

// SetBannedUntil 封禁/解封并写入到期时间。until=0 表示永久。
// 老的 SetBanned（CLI 用）不带到期时间，两套并存，别再改它的签名。
func (s *Store) SetBannedUntil(userID int64, banned bool, reason string, until int64) error {
	v := 0
	if banned {
		v = 1
	}
	if _, err := s.db.Exec(
		`UPDATE users SET banned = ?, banned_reason = ?, banned_until = ? WHERE id = ?`,
		v, reason, until, userID,
	); err != nil {
		return fmt.Errorf("更新封禁状态：%w", err)
	}
	return nil
}

// SetRole 设置角色（user / admin / superadmin）。
//
// 只接受已知值：角色是权限判断的依据，写进乱字符串等于给自己埋雷。
func (s *Store) SetRole(userID int64, role string) error {
	switch role {
	case "user", "admin", "superadmin":
	default:
		return fmt.Errorf("未知角色：%s", role)
	}
	if _, err := s.db.Exec(`UPDATE users SET role = ? WHERE id = ?`, role, userID); err != nil {
		return fmt.Errorf("更新角色：%w", err)
	}
	return nil
}

// RevokeOtherSessions 作废某账号除 keepSessionID 之外的全部登录态（改密用）。
//
// 为什么保留自己这条：刚改完密码就被踢下线，观感像「改密把号弄坏了」。
func (s *Store) RevokeOtherSessions(userID int64, keepSessionID string, now time.Time) error {
	_, err := s.db.Exec(
		`UPDATE sessions SET revoked = 1
		  WHERE user_id = ? AND id <> ? AND revoked = 0 AND expires_at > ?`,
		userID, keepSessionID, now.Unix(),
	)
	if err != nil {
		return fmt.Errorf("作废其它会话：%w", err)
	}
	return nil
}

// CreateUserWithEmail 建账号并记下邮箱（官网注册用）。
//
// 邮箱可为空；非空时要求全局唯一（服务端会先查一次，唯一索引兜底）。
// verified 表示这次注册的邮箱已经验证过（官网走验证码的那条路），
// 时间戳记下来，以后「找回密码」按它判断邮箱是否可信。
func (s *Store) CreateUserWithEmail(username, email, passwordHash string, now time.Time, verified bool) (User, error) {
	verifiedAt := int64(0)
	if verified && strings.TrimSpace(email) != "" {
		verifiedAt = now.Unix()
	}
	res, err := s.db.Exec(
		`INSERT INTO users (username, uuid, email, password_hash, created_at, last_login_at, email_verified_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		username, auth.OfflineUUID(username), strings.TrimSpace(email), passwordHash,
		now.Unix(), now.Unix(), verifiedAt,
	)
	if err != nil {
		if _, _, lookupErr := s.UserByName(username); lookupErr == nil {
			return User{}, ErrUsernameTaken
		}
		return User{}, fmt.Errorf("建账号：%w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return User{}, fmt.Errorf("取新账号 id：%w", err)
	}
	return User{ID: id, Username: username, UUID: auth.OfflineUUID(username), Email: email,
		CreatedAt: now.Unix(), LastLoginAt: now.Unix()}, nil
}

// MarkEmailVerified 记下「这个邮箱已经被证明属于这个账号」。
func (s *Store) MarkEmailVerified(userID int64, now time.Time) error {
	if _, err := s.db.Exec(`UPDATE users SET email_verified_at = ? WHERE id = ?`, now.Unix(), userID); err != nil {
		return fmt.Errorf("记录邮箱验证：%w", err)
	}
	return nil
}

// EmailVerifiedAt 读邮箱验证时间（0 = 没验证过）。
func (s *Store) EmailVerifiedAt(userID int64) (int64, error) {
	var at int64
	err := s.db.QueryRow(`SELECT email_verified_at FROM users WHERE id = ?`, userID).Scan(&at)
	if err != nil {
		return 0, fmt.Errorf("读邮箱验证时间：%w", err)
	}
	return at, nil
}

// ---------- 邮箱验证码 ----------

// SaveEmailCode 写入一次验证码（同邮箱同用途覆盖旧的）。
func (s *Store) SaveEmailCode(email, purpose, codeHash string, expiresAt, now time.Time) error {
	_, err := s.db.Exec(
		`INSERT INTO email_codes (email, purpose, code_hash, expires_at, attempts, created_at)
		 VALUES (?, ?, ?, ?, 0, ?)
		 ON CONFLICT(email, purpose) DO UPDATE SET
		   code_hash = excluded.code_hash,
		   expires_at = excluded.expires_at,
		   attempts = 0,
		   created_at = excluded.created_at`,
		email, purpose, codeHash, expiresAt.Unix(), now.Unix(),
	)
	if err != nil {
		return fmt.Errorf("写入验证码：%w", err)
	}
	return nil
}

// EmailCode 读一次验证码。第四个返回值表示有没有这条记录。
func (s *Store) EmailCode(email, purpose string) (codeHash string, expiresAt int64, attempts int, ok bool, err error) {
	row := s.db.QueryRow(
		`SELECT code_hash, expires_at, attempts FROM email_codes WHERE email = ? AND purpose = ?`,
		email, purpose,
	)
	scanErr := row.Scan(&codeHash, &expiresAt, &attempts)
	if errors.Is(scanErr, sql.ErrNoRows) {
		return "", 0, 0, false, nil
	}
	if scanErr != nil {
		return "", 0, 0, false, fmt.Errorf("读验证码：%w", scanErr)
	}
	return codeHash, expiresAt, attempts, true, nil
}

// BumpEmailCodeAttempts 记一次校验失败。超限后调用方直接丢弃这条验证码。
func (s *Store) BumpEmailCodeAttempts(email, purpose string) error {
	_, err := s.db.Exec(
		`UPDATE email_codes SET attempts = attempts + 1 WHERE email = ? AND purpose = ?`,
		email, purpose,
	)
	if err != nil {
		return fmt.Errorf("记验证码尝试次数：%w", err)
	}
	return nil
}

// DeleteEmailCode 用完即删（一次性）。
func (s *Store) DeleteEmailCode(email, purpose string) error {
	if _, err := s.db.Exec(
		`DELETE FROM email_codes WHERE email = ? AND purpose = ?`, email, purpose,
	); err != nil {
		return fmt.Errorf("删除验证码：%w", err)
	}
	return nil
}

// ---------- 发信流水（限流用）----------

// LogEmailSend 记一条发信。
func (s *Store) LogEmailSend(email, ip, purpose string, now time.Time) error {
	_, err := s.db.Exec(
		`INSERT INTO email_sends (email, ip, purpose, created_at) VALUES (?, ?, ?, ?)`,
		email, ip, purpose, now.Unix(),
	)
	if err != nil {
		return fmt.Errorf("记发信流水：%w", err)
	}
	return nil
}

// countSince 是三条计数查询的公共实现。
func (s *Store) countSince(query string, args ...any) (int, error) {
	var n int
	if err := s.db.QueryRow(query, args...).Scan(&n); err != nil {
		return 0, fmt.Errorf("统计发信次数：%w", err)
	}
	return n, nil
}

// CountEmailSends 统计该邮箱在 since 之后的发信次数。
func (s *Store) CountEmailSends(email string, since time.Time) (int, error) {
	return s.countSince(`SELECT COUNT(*) FROM email_sends WHERE email = ? AND created_at >= ?`,
		email, since.Unix())
}

// CountEmailSendsByIP 统计该 IP 在 since 之后的发信次数。
func (s *Store) CountEmailSendsByIP(ip string, since time.Time) (int, error) {
	return s.countSince(`SELECT COUNT(*) FROM email_sends WHERE ip = ? AND created_at >= ?`,
		ip, since.Unix())
}

// CountEmailSendsAll 统计全站在 since 之后的发信次数（保护发信额度）。
func (s *Store) CountEmailSendsAll(since time.Time) (int, error) {
	return s.countSince(`SELECT COUNT(*) FROM email_sends WHERE created_at >= ?`, since.Unix())
}

// PruneEmailSends 清理过期的发信流水。
func (s *Store) PruneEmailSends(before time.Time) error {
	if _, err := s.db.Exec(`DELETE FROM email_sends WHERE created_at < ?`, before.Unix()); err != nil {
		return fmt.Errorf("清理发信流水：%w", err)
	}
	return nil
}

// RenameUser 改账号名（= 角色名），UUID 保持不变。
//
// 名字唯一性用 COLLATE NOCASE 索引兜住；并发改名撞车时由唯一索引报错，
// 这里退一步回查一次来区分「重名」和「真故障」——和 CreateUser 一个套路。
func (s *Store) RenameUser(id int64, newName string) error {
	res, err := s.db.Exec(`UPDATE users SET username = ? WHERE id = ?`, newName, id)
	if err != nil {
		if _, _, lookupErr := s.UserByName(newName); lookupErr == nil {
			return ErrUsernameTaken
		}
		return fmt.Errorf("改名：%w", err)
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// UserByName 按用户名取账号，同时返回密码哈希（列表接口不会带出来）。
func (s *Store) UserByName(username string) (User, string, error) {
	var (
		user User
		hash string
	)
	err := s.db.QueryRow(
		`SELECT id, username, uuid, email, password_hash, created_at, last_login_at, banned, banned_reason
		   FROM users WHERE username = ? COLLATE NOCASE`, username,
	).Scan(&user.ID, &user.Username, &user.UUID, &user.Email, &hash, &user.CreatedAt,
		&user.LastLoginAt, &user.Banned, &user.BannedReason)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, "", ErrNotFound
	}
	if err != nil {
		return User{}, "", fmt.Errorf("读取账号：%w", err)
	}
	return user, hash, nil
}

// UserByID 按 id 取账号。
func (s *Store) UserByID(id int64) (User, error) {
	var user User
	err := s.db.QueryRow(
		`SELECT id, username, uuid, email, created_at, last_login_at, banned, banned_reason
		   FROM users WHERE id = ?`, id,
	).Scan(&user.ID, &user.Username, &user.UUID, &user.Email, &user.CreatedAt,
		&user.LastLoginAt, &user.Banned, &user.BannedReason)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, ErrNotFound
	}
	if err != nil {
		return User{}, fmt.Errorf("读取账号：%w", err)
	}
	return user, nil
}

// TouchLogin 记录一次成功登录。
func (s *Store) TouchLogin(userID int64, now time.Time) error {
	_, err := s.db.Exec(`UPDATE users SET last_login_at = ? WHERE id = ?`, now.Unix(), userID)
	return err
}

// SetPassword 改密码。调用方应当同时吊销该账号的全部会话。
func (s *Store) SetPassword(userID int64, passwordHash string) error {
	_, err := s.db.Exec(`UPDATE users SET password_hash = ? WHERE id = ?`, passwordHash, userID)
	if err != nil {
		return fmt.Errorf("更新密码：%w", err)
	}
	return nil
}

// SetBanned 封号 / 解封。封号会顺手吊销所有会话，
// 这样「封了但还能玩到令牌过期」的漏洞就不存在。
func (s *Store) SetBanned(userID int64, banned bool, reason string) error {
	flag := 0
	if banned {
		flag = 1
	}
	if _, err := s.db.Exec(
		`UPDATE users SET banned = ?, banned_reason = ? WHERE id = ?`, flag, reason, userID,
	); err != nil {
		return fmt.Errorf("更新封禁状态：%w", err)
	}
	if banned {
		return s.RevokeUserSessions(userID)
	}
	return nil
}

// ListUsers 列出全部账号（新注册的在前）。
func (s *Store) ListUsers() ([]User, error) {
	rows, err := s.db.Query(
		`SELECT id, username, uuid, email, created_at, last_login_at, banned, banned_reason
		   FROM users ORDER BY id DESC`)
	if err != nil {
		return nil, fmt.Errorf("列出账号：%w", err)
	}
	defer rows.Close()

	out := make([]User, 0, 16)
	for rows.Next() {
		var user User
		if err := rows.Scan(&user.ID, &user.Username, &user.UUID, &user.Email, &user.CreatedAt,
			&user.LastLoginAt, &user.Banned, &user.BannedReason); err != nil {
			return nil, fmt.Errorf("读取账号行：%w", err)
		}
		out = append(out, user)
	}
	return out, rows.Err()
}

// CountUsers 返回账号数（健康检查用）。
func (s *Store) CountUsers() int {
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&n); err != nil {
		return 0
	}
	return n
}

// CountUsersSince 返回某个时间点之后注册的账号数。
//
// 注册日上限必须落库而不是放在内存里：进程一重启计数归零，
// 「一天最多 N 个」就成了「每次重启后又能再来 N 个」，等于没设。
func (s *Store) CountUsersSince(since int64) (int, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM users WHERE created_at >= ?`, since).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("统计注册数：%w", err)
	}
	return n, nil
}

// ---------- 会话 ----------

// CreateSession 落一条登录态。tokenHash 是令牌的 sha256（库里不存令牌原文）。
func (s *Store) CreateSession(sess Session, tokenHash string) error {
	_, err := s.db.Exec(
		`INSERT INTO sessions (id, user_id, token_hash, created_at, expires_at, last_seen_at, device_name)
		 VALUES (?, ?, ?, ?, ?, ?, ?)`,
		sess.ID, sess.UserID, tokenHash, sess.CreatedAt, sess.ExpiresAt, sess.LastSeenAt, sess.DeviceName,
	)
	if err != nil {
		return fmt.Errorf("写入会话：%w", err)
	}
	return nil
}

// SessionByID 取登录态。
func (s *Store) SessionByID(id string) (Session, error) {
	var sess Session
	err := s.db.QueryRow(
		`SELECT id, user_id, created_at, expires_at, last_seen_at, device_name, revoked
		   FROM sessions WHERE id = ?`, id,
	).Scan(&sess.ID, &sess.UserID, &sess.CreatedAt, &sess.ExpiresAt,
		&sess.LastSeenAt, &sess.DeviceName, &sess.Revoked)
	if errors.Is(err, sql.ErrNoRows) {
		return Session{}, ErrNotFound
	}
	if err != nil {
		return Session{}, fmt.Errorf("读取会话：%w", err)
	}
	return sess, nil
}

// SessionState 是一次「能不能放行」的完整答复。
//
// 一次 join 拿全：会话是否作废、是否过期、账号是否被封。
// 分三次查会在中间留出「刚封号但会话还有效」的窗口。
type SessionState struct {
	UserID   int64
	Username string
	Expired  bool
	Revoked  bool
	Banned   bool
}

// CheckSession 判断一条登录态当下是否可用。
func (s *Store) CheckSession(id string, now time.Time) (SessionState, error) {
	var (
		state     SessionState
		expiresAt int64
		revoked   int
		banned    int
	)
	err := s.db.QueryRow(
		`SELECT s.user_id, u.username, s.expires_at, s.revoked, u.banned
		   FROM sessions s JOIN users u ON u.id = s.user_id
		  WHERE s.id = ?`, id,
	).Scan(&state.UserID, &state.Username, &expiresAt, &revoked, &banned)
	if errors.Is(err, sql.ErrNoRows) {
		return SessionState{}, ErrNotFound
	}
	if err != nil {
		return SessionState{}, fmt.Errorf("检查会话：%w", err)
	}
	state.Expired = expiresAt <= now.Unix()
	state.Revoked = revoked != 0
	state.Banned = banned != 0
	return state, nil
}

// TouchSession 更新会话的最近活跃时间。
func (s *Store) TouchSession(id string, now time.Time) {
	_, _ = s.db.Exec(`UPDATE sessions SET last_seen_at = ? WHERE id = ?`, now.Unix(), id)
}

// ExtendSession 把会话的有效期往后推（续期时用）。
func (s *Store) ExtendSession(id string, expiresAt int64, now time.Time) error {
	res, err := s.db.Exec(
		`UPDATE sessions SET expires_at = ?, last_seen_at = ? WHERE id = ? AND revoked = 0`,
		expiresAt, now.Unix(), id,
	)
	if err != nil {
		return fmt.Errorf("续期会话：%w", err)
	}
	// 没改到行说明这期间被作废了 —— 让调用方当「会话已失效」处理
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrNotFound
	}
	return nil
}

// RevokeSession 作废一条登录态（退出登录）。
func (s *Store) RevokeSession(id string) error {
	_, err := s.db.Exec(`UPDATE sessions SET revoked = 1 WHERE id = ?`, id)
	if err != nil {
		return fmt.Errorf("作废会话：%w", err)
	}
	return nil
}

// RevokeUserSessions 作废某个账号的全部登录态（改密码、封号时用）。
func (s *Store) RevokeUserSessions(userID int64) error {
	_, err := s.db.Exec(`UPDATE sessions SET revoked = 1 WHERE user_id = ?`, userID)
	if err != nil {
		return fmt.Errorf("作废账号会话：%w", err)
	}
	return nil
}

// PurgeExpired 清掉过期超过一天的会话。
//
// 保留一天是为了让「令牌刚过期」的看到的是「请重新登录」，
// 而不是「这个会话压根不存在」——两者对排障意义不同。
func (s *Store) PurgeExpired(now time.Time) (int64, error) {
	res, err := s.db.Exec(`DELETE FROM sessions WHERE expires_at < ?`, now.Add(-24*time.Hour).Unix())
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// SessionCount 返回有效会话数（健康检查 / 运维看）。
func (s *Store) SessionCount(now time.Time) int {
	var n int
	_ = s.db.QueryRow(
		`SELECT COUNT(*) FROM sessions WHERE revoked = 0 AND expires_at > ?`, now.Unix(),
	).Scan(&n)
	return n
}

// TrimSessions 只保留该账号最近 keep 条有效登录态，其余作废。
//
// 为什么要管：令牌是 bearer 凭据，发出去就收不回来。一个账号登录一百次就有
// 一百个能用的令牌，转手发给一百个人，服务端完全分不出来 —— 桥接那边只看到
// 「同一个账号的合法令牌」。把活跃登录数压到一个手数得过来，至少让共享账号有成本。
//
// 返回被作废的条数。
func (s *Store) TrimSessions(userID int64, now time.Time, keep int) (int64, error) {
	if keep < 1 {
		keep = 1
	}
	res, err := s.db.Exec(
		`UPDATE sessions SET revoked = 1
		  WHERE user_id = ? AND revoked = 0 AND expires_at > ?
		    AND id NOT IN (
		      SELECT id FROM sessions
		       WHERE user_id = ? AND revoked = 0 AND expires_at > ?
		       ORDER BY created_at DESC, rowid DESC
		       LIMIT ?
		    )`,
		userID, now.Unix(), userID, now.Unix(), keep,
	)
	if err != nil {
		return 0, fmt.Errorf("清理旧登录态：%w", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// NormalizeUsername 做一次轻量归一：去掉首尾空白。
//
// 不做大小写折叠：库里用 COLLATE NOCASE 保证「Alice 和 alice 不能同时注册」，
// 但展示时保留自己写的大小写。
func NormalizeUsername(name string) string {
	return strings.TrimSpace(name)
}

// UserByUUID 按角色 UUID 查账号（MC 外置登录的 profile 查询用）。
//
// 早先的实现是「扫全表、按名字重算 UUID 比对」，那是 UUID 还没落库时的临时办法；
// 现在 UUID 是存下来的，直接按键查，改名也不会把人和 UUID 对错。
func (s *Store) UserByUUID(uuid string) (User, error) {
	var user User
	var banned int
	err := s.db.QueryRow(
		`SELECT id, username, uuid, email, created_at, last_login_at, banned, banned_reason
		   FROM users WHERE uuid = ?`, uuid,
	).Scan(&user.ID, &user.Username, &user.UUID, &user.Email, &user.CreatedAt,
		&user.LastLoginAt, &banned, &user.BannedReason)
	if errors.Is(err, sql.ErrNoRows) {
		return User{}, ErrNotFound
	}
	if err != nil {
		return User{}, fmt.Errorf("按 UUID 查账号：%w", err)
	}
	user.Banned = banned != 0
	return user, nil
}

// ---------- Yggdrasil 访问令牌 ----------

// CreateYggToken 落一条 MC 外置登录令牌（存哈希）。
func (s *Store) CreateYggToken(tokenHash string, userID int64, clientToken string, now time.Time, ttl time.Duration) error {
	_, err := s.db.Exec(
		`INSERT INTO ygg_tokens (token_hash, user_id, client_token, created_at, expires_at)
		 VALUES (?, ?, ?, ?, ?)`,
		tokenHash, userID, clientToken, now.Unix(), now.Add(ttl).Unix(),
	)
	if err != nil {
		return fmt.Errorf("写入 Yggdrasil 令牌：%w", err)
	}
	return nil
}

// YggTokenUser 用令牌哈希换 user_id。第二个返回值表示令牌是否可用。
func (s *Store) YggTokenUser(tokenHash string, now time.Time) (int64, bool, error) {
	var (
		uid     int64
		expires int64
		revoked int
	)
	err := s.db.QueryRow(
		`SELECT user_id, expires_at, revoked FROM ygg_tokens WHERE token_hash = ?`, tokenHash,
	).Scan(&uid, &expires, &revoked)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, fmt.Errorf("查询 Yggdrasil 令牌：%w", err)
	}
	if revoked != 0 || expires <= now.Unix() {
		return 0, false, nil
	}
	return uid, true, nil
}

// RevokeYggToken 作废单条令牌（客户端主动 invalidate）。
func (s *Store) RevokeYggToken(tokenHash string) error {
	_, err := s.db.Exec(`UPDATE ygg_tokens SET revoked = 1 WHERE token_hash = ?`, tokenHash)
	if err != nil {
		return fmt.Errorf("作废 Yggdrasil 令牌：%w", err)
	}
	return nil
}

// RevokeUserYggTokens 作废某账号的全部 MC 令牌（signout / 改密 / 封号）。
func (s *Store) RevokeUserYggTokens(userID int64) (int64, error) {
	res, err := s.db.Exec(`UPDATE ygg_tokens SET revoked = 1 WHERE user_id = ? AND revoked = 0`, userID)
	if err != nil {
		return 0, fmt.Errorf("批量作废 Yggdrasil 令牌：%w", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// PurgeExpiredYggTokens 清理过期令牌，避免表无限长。
func (s *Store) PurgeExpiredYggTokens(now time.Time) (int64, error) {
	res, err := s.db.Exec(`DELETE FROM ygg_tokens WHERE expires_at <= ?`, now.Unix())
	if err != nil {
		return 0, fmt.Errorf("清理过期 Yggdrasil 令牌：%w", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// ---------- 素材库（玩家上传的皮肤/披风） ----------

// Texture 是一条素材库记录。文件本身在 skins/ 目录里（内容寻址）。
type Texture struct {
	ID        string
	UserID    int64
	Type      string // skin | cape
	Name      string
	Public    bool
	Hash      string
	CreatedAt int64
}

// AddTexture 记一条素材库记录（同 ID 重复写入视为幂等）。
func (s *Store) AddTexture(t Texture) error {
	public := 0
	if t.Public {
		public = 1
	}
	_, err := s.db.Exec(
		`INSERT INTO textures (id, user_id, type, name, public, hash, created_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(id) DO NOTHING`,
		t.ID, t.UserID, t.Type, t.Name, public, t.Hash, t.CreatedAt,
	)
	if err != nil {
		return fmt.Errorf("写素材：%w", err)
	}
	return nil
}

// TextureByID 按 id 取一条素材。
func (s *Store) TextureByID(id string) (Texture, error) {
	return s.scanTexture(s.db.QueryRow(
		`SELECT id, user_id, type, name, public, hash, created_at FROM textures WHERE id = ?`, id))
}

// TexturesByUser 我上传的某类素材（含私有），按 kind 过滤。
func (s *Store) TexturesByUser(userID int64, kind string) ([]Texture, error) {
	if kind != "cape" {
		kind = "skin"
	}
	return s.queryTextures(
		`SELECT id, user_id, type, name, public, hash, created_at FROM textures
		  WHERE user_id = ? AND type = ? ORDER BY created_at DESC`, userID, kind)
}

// PublicTextures 公开素材（素材库/商店展示用）。
func (s *Store) PublicTextures(kind string) ([]Texture, error) {
	if kind != "cape" {
		kind = "skin"
	}
	return s.queryTextures(
		`SELECT id, user_id, type, name, public, hash, created_at FROM textures
		  WHERE public = 1 AND type = ? ORDER BY created_at DESC`, kind)
}

func (s *Store) queryTextures(q string, args ...any) ([]Texture, error) {
	rows, err := s.db.Query(q, args...)
	if err != nil {
		return nil, fmt.Errorf("查素材：%w", err)
	}
	defer rows.Close()
	var out []Texture
	for rows.Next() {
		t, err := s.scanTexture(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// scanner 让 QueryRow 与 Rows 共用同一段扫描代码。
type scanner interface {
	Scan(dest ...any) error
}

func (s *Store) scanTexture(row scanner) (Texture, error) {
	var t Texture
	var public int
	err := row.Scan(&t.ID, &t.UserID, &t.Type, &t.Name, &public, &t.Hash, &t.CreatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return Texture{}, ErrNotFound
	}
	if err != nil {
		return Texture{}, fmt.Errorf("读素材：%w", err)
	}
	t.Public = public == 1
	return t, nil
}

// ---------- 已购的内建皮肤 / 披风 ----------

// ownedTable 把 kind 收敛到两张固定表：表名不能由外部字符串拼进 SQL。
func ownedTable(kind string) (string, string) {
	if kind == "cape" {
		return "user_capes", "cape_id"
	}
	return "user_skins", "skin_id"
}

// OwnedIDs 按添加顺序返回已购的 id 列表。
func (s *Store) OwnedIDs(kind string, userID int64) ([]string, error) {
	table, col := ownedTable(kind)
	rows, err := s.db.Query(
		fmt.Sprintf(`SELECT %s FROM %s WHERE user_id = ? ORDER BY created_at`, col, table), userID)
	if err != nil {
		return nil, fmt.Errorf("查已购：%w", err)
	}
	defer rows.Close()
	out := []string{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, fmt.Errorf("读已购：%w", err)
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// AddOwned 记一条已购（重复添加幂等）。
func (s *Store) AddOwned(kind string, userID int64, itemID string, now time.Time) error {
	table, col := ownedTable(kind)
	_, err := s.db.Exec(
		fmt.Sprintf(`INSERT OR IGNORE INTO %s (user_id, %s, created_at) VALUES (?, ?, ?)`, table, col),
		userID, itemID, now.Unix(),
	)
	if err != nil {
		return fmt.Errorf("写已购：%w", err)
	}
	return nil
}

// ---------- 素材库的后台视角 ----------

// TextureRow 是后台列表用的一行（带拥有者信息）。
type TextureRow struct {
	Texture
	Owner    string
	OwnerUID string
}

// CountTextures 素材总数。
func (s *Store) CountTextures() (int, error) {
	var n int
	if err := s.db.QueryRow(`SELECT COUNT(*) FROM textures`).Scan(&n); err != nil {
		return 0, fmt.Errorf("统计素材：%w", err)
	}
	return n, nil
}

// AllTextures 后台的素材列表（新到旧，分页）。
func (s *Store) AllTextures(limit, offset int) ([]TextureRow, error) {
	rows, err := s.db.Query(
		`SELECT t.id, t.user_id, t.type, t.name, t.public, t.hash, t.created_at,
		        COALESCE(u.username, ''), COALESCE(u.uuid, '')
		   FROM textures t LEFT JOIN users u ON u.id = t.user_id
		  ORDER BY t.created_at DESC LIMIT ? OFFSET ?`, limit, offset)
	if err != nil {
		return nil, fmt.Errorf("查素材列表：%w", err)
	}
	defer rows.Close()
	var out []TextureRow
	for rows.Next() {
		var r TextureRow
		var public int
		if err := rows.Scan(&r.ID, &r.UserID, &r.Type, &r.Name, &public, &r.Hash,
			&r.CreatedAt, &r.Owner, &r.OwnerUID); err != nil {
			return nil, fmt.Errorf("读素材行：%w", err)
		}
		r.Public = public == 1
		out = append(out, r)
	}
	return out, rows.Err()
}

// DeleteTexture 下架一条素材（文件保留：内容寻址可能被别人的记录共用）。
func (s *Store) DeleteTexture(id string) (int64, error) {
	res, err := s.db.Exec(`DELETE FROM textures WHERE id = ?`, id)
	if err != nil {
		return 0, fmt.Errorf("删除素材：%w", err)
	}
	n, _ := res.RowsAffected()
	return n, nil
}

// UserRole 单独取角色：User 结构体不带 role（只有少数后台接口需要它，
// 让所有查询都多读一列不值当）。
func (s *Store) UserRole(userID int64) (string, error) {
	var role string
	err := s.db.QueryRow(`SELECT role FROM users WHERE id = ?`, userID).Scan(&role)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", fmt.Errorf("读角色：%w", err)
	}
	return role, nil
}
