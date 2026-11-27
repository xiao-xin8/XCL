package store

import (
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"time"
)

// ErrRoomNoTaken 表示房号已被占用（含 30 天内删掉的房间）。
var ErrRoomNoTaken = errors.New("房号已被占用")

// ErrRoomNotFound 表示房间不存在或已被删除。
var ErrRoomNotFound = errors.New("房间不存在")

// Room 是一个联机房间。
//
// 这里的字段分三类，改动时别混：
//   - 人对外的：No / Name / Private / PasswordHash / Cover
//   - 组网用的：NetName / NetSecret（密文，由调用方加解密）
//   - 会话状态：Online / Players / HostIP / MCPort / Node / SessionID
type Room struct {
	ID      int64
	OwnerID int64
	No      string
	Name    string
	// Description 是房间介绍：只在概览页展示，列表里不带。
	Description  string
	Private      bool
	PasswordHash string
	NetName      string
	// NetSecret 是密文（internal/secure 的 Seal 结果）。加解密在 api 层做，
	// 这一层只管存取 —— 免得每条 SQL 都要担心「这条查出来的是明文还是密文」。
	NetSecret   string
	Cover       string
	GameVersion string
	Loader      string
	MaxPlayers  int
	Online      bool
	Players     int
	HostIP      string
	MCPort      int
	Node        string
	SessionID   string
	// SessionStartedAt 是房主那场会话的开机时间（Unix 毫秒）。
	// 用来判断「这条上报是新会话还是迟到的旧会话」—— 只看 sessionId 不够：
	// 房主崩溃重开会换一个 id，旧进程的延迟上报如果晚到，会把新会话顶掉。
	SessionStartedAt int64
	Deleted          bool
	CreatedAt        int64
	UpdatedAt        int64
	// Revision 每次写入 +1。客户端的「有变化」判定只看它。
	Revision     int64
	LastOnlineAt int64

	// OwnerName 只在列表/详情查询里 JOIN 出来，其它情况为空。
	OwnerName string
}

const roomColumns = `r.id, r.owner_id, r.no, r.name, r.description, r.is_private, r.password_hash,
	r.net_name, r.net_secret, r.cover, r.game_version, r.loader, r.max_players,
	r.online, r.players, r.host_ip, r.mc_port, r.node, r.session_id, r.session_started_at,
	r.deleted, r.created_at, r.updated_at, r.revision, r.last_online_at, u.username`

// scanRoom 读一行 rooms（必须配合 roomColumns 的列顺序，含 JOIN 出来的用户名）。
func scanRoom(row scanner) (Room, error) {
	var (
		r       Room
		private int
		online  int
		deleted int
		owner   sql.NullString
	)
	err := row.Scan(
		&r.ID, &r.OwnerID, &r.No, &r.Name, &r.Description, &private, &r.PasswordHash,
		&r.NetName, &r.NetSecret, &r.Cover, &r.GameVersion, &r.Loader, &r.MaxPlayers,
		&online, &r.Players, &r.HostIP, &r.MCPort, &r.Node, &r.SessionID, &r.SessionStartedAt,
		&deleted, &r.CreatedAt, &r.UpdatedAt, &r.Revision, &r.LastOnlineAt, &owner,
	)
	if err != nil {
		return Room{}, err
	}
	r.Private = private != 0
	r.Online = online != 0
	r.Deleted = deleted != 0
	r.OwnerName = owner.String
	return r, nil
}

// CreateRoom 插入一条房间，撞房号返回 ErrRoomNoTaken。
func (s *Store) CreateRoom(r Room, now time.Time) (Room, error) {
	res, err := s.db.Exec(`
		INSERT INTO rooms (owner_id, no, name, description, is_private, password_hash, net_name,
			net_secret, cover, game_version, loader, max_players, online, players,
			host_ip, mc_port, node, session_id, deleted, created_at, updated_at, revision, last_online_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, '', 0, '', '', 0, ?, ?, 1, 0)`,
		r.OwnerID, r.No, r.Name, r.Description, boolInt(r.Private), r.PasswordHash, r.NetName,
		r.NetSecret, r.Cover, r.GameVersion, r.Loader, r.MaxPlayers,
		now.Unix(), now.Unix(),
	)
	if err != nil {
		if strings.Contains(err.Error(), "UNIQUE") {
			return Room{}, ErrRoomNoTaken
		}
		return Room{}, fmt.Errorf("写房间：%w", err)
	}
	id, err := res.LastInsertId()
	if err != nil {
		return Room{}, fmt.Errorf("读房间 id：%w", err)
	}
	out, err := s.RoomByNo(r.No)
	if err != nil {
		return Room{}, err
	}
	out.ID = id
	return out, nil
}

// RoomByNo 查一个未删除的房间（含房主用户名）。
func (s *Store) RoomByNo(no string) (Room, error) {
	row := s.db.QueryRow(
		`SELECT `+roomColumns+`
		   FROM rooms r JOIN users u ON u.id = r.owner_id
		  WHERE r.no = ? AND r.deleted = 0`, no)
	r, err := scanRoom(row)
	if errors.Is(err, sql.ErrNoRows) {
		return Room{}, ErrRoomNotFound
	}
	if err != nil {
		return Room{}, fmt.Errorf("查房间：%w", err)
	}
	return r, nil
}

// RoomByNoAny 连已删除的也查 —— 只用于「这个房号还能不能发」这类判断。
func (s *Store) RoomNoExists(no string) (bool, error) {
	var n int
	err := s.db.QueryRow(`SELECT COUNT(*) FROM rooms WHERE no = ?`, no).Scan(&n)
	if err != nil {
		return false, fmt.Errorf("查房号：%w", err)
	}
	return n > 0, nil
}

// RoomFilter 是大厅列表的筛选条件。
type RoomFilter struct {
	// Query 按房名或房号模糊匹配，空表示不过滤。
	Query string
	// OnlineOnly 只看房主在的。
	OnlineOnly bool
	// Offset / Limit 分页。Limit 会被夹到 1..100。
	Offset int
	Limit  int
}

// ListRooms 返回大厅列表与总数。
func (s *Store) ListRooms(f RoomFilter) ([]Room, int, error) {
	limit := f.Limit
	if limit <= 0 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	if f.Offset < 0 {
		f.Offset = 0
	}
	online := 0
	if f.OnlineOnly {
		online = 1
	}

	const where = ` WHERE r.deleted = 0
		AND (? = '' OR r.name LIKE '%' || ? || '%' OR r.no LIKE '%' || ? || '%')
		AND (? = 0 OR r.online = 1)`

	var total int
	if err := s.db.QueryRow(
		`SELECT COUNT(*) FROM rooms r`+where, f.Query, f.Query, f.Query, online,
	).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("数房间：%w", err)
	}

	rows, err := s.db.Query(
		`SELECT `+roomColumns+` FROM rooms r JOIN users u ON u.id = r.owner_id`+where+
			` ORDER BY r.online DESC, r.players DESC, r.last_online_at DESC, r.id DESC
			  LIMIT ? OFFSET ?`,
		f.Query, f.Query, f.Query, online, limit, f.Offset,
	)
	if err != nil {
		return nil, 0, fmt.Errorf("查房间列表：%w", err)
	}
	defer rows.Close()

	out := make([]Room, 0, limit)
	for rows.Next() {
		r, err := scanRoom(rows)
		if err != nil {
			return nil, 0, fmt.Errorf("读房间列表：%w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, fmt.Errorf("读房间列表：%w", err)
	}
	return out, total, nil
}

// RoomsByOwner 返回某个账号的全部房间（含离线，不含已删）。
func (s *Store) RoomsByOwner(ownerID int64) ([]Room, error) {
	rows, err := s.db.Query(
		`SELECT `+roomColumns+` FROM rooms r JOIN users u ON u.id = r.owner_id
		  WHERE r.owner_id = ? AND r.deleted = 0
		  ORDER BY r.online DESC, r.updated_at DESC, r.id DESC`, ownerID)
	if err != nil {
		return nil, fmt.Errorf("查我的房间：%w", err)
	}
	defer rows.Close()

	out := make([]Room, 0, 8)
	for rows.Next() {
		r, err := scanRoom(rows)
		if err != nil {
			return nil, fmt.Errorf("读我的房间：%w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// CountRoomsByOwner 数某账号当前还有几个房间（配额用）。
func (s *Store) CountRoomsByOwner(ownerID int64) (int, error) {
	var n int
	err := s.db.QueryRow(
		`SELECT COUNT(*) FROM rooms WHERE owner_id = ? AND deleted = 0`, ownerID,
	).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("数我的房间：%w", err)
	}
	return n, nil
}

// UpdateRoom 写回可编辑字段（房名 / 密码 / 公私有 / 版本 / 加载器 / 上限 / 组网身份）。
//
// 会话相关的字段不在这里 —— 那些只走 SetRoomSession / ClearRoomSession，
// 否则一次改名就可能把「在线」状态连带写坏。
func (s *Store) UpdateRoom(r Room, now time.Time) error {
	_, err := s.db.Exec(`
		UPDATE rooms
		   SET name = ?, description = ?, is_private = ?, password_hash = ?,
		       net_name = ?, net_secret = ?,
		       cover = ?, game_version = ?, loader = ?, max_players = ?, updated_at = ?,
		       revision = revision + 1
		 WHERE id = ? AND owner_id = ? AND deleted = 0`,
		r.Name, r.Description, boolInt(r.Private), r.PasswordHash, r.NetName, r.NetSecret,
		r.Cover, r.GameVersion, r.Loader, r.MaxPlayers, now.Unix(), r.ID, r.OwnerID,
	)
	if err != nil {
		return fmt.Errorf("更新房间：%w", err)
	}
	return nil
}

// SetRoomSession 上报一次会话。
//
// 只在「同一场会话再次上报」或「比库里那场更晚开始」时生效：房主崩溃后重开
// 会换一个 sessionId，旧进程如果还有一条延迟上报在路上，不能把新会话顶掉。
// 判断依据是 startedAt（毫秒），不是到达顺序 —— 网络乱序时只有开机时间可信。
// 返回是否写入成功。
func (s *Store) SetRoomSession(r Room, sessionID string, startedAt int64, hostIP string,
	mcPort, players int, node string, now time.Time) (bool, error) {
	res, err := s.db.Exec(`
		UPDATE rooms
		   SET online = 1, session_id = ?, session_started_at = ?, host_ip = ?, mc_port = ?,
		       node = ?, players = ?, last_online_at = ?, updated_at = ?,
		       revision = revision + 1
		 WHERE no = ? AND owner_id = ? AND deleted = 0
		   AND (session_id = ? OR ? >= session_started_at)`,
		sessionID, startedAt, hostIP, mcPort, node, players, now.Unix(), now.Unix(),
		r.No, r.OwnerID, sessionID, startedAt,
	)
	if err != nil {
		return false, fmt.Errorf("上报会话：%w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("读上报结果：%w", err)
	}
	return n > 0, nil
}

// ClearRoomSession 把房间标回离线。
//
// sessionID 为空表示强制清（房主主动关房）；否则只清自己那一场，
// 避免「旧进程退出时把新会话关掉」。
func (s *Store) ClearRoomSession(no string, ownerID int64, sessionID string, now time.Time) (bool, error) {
	res, err := s.db.Exec(`
		UPDATE rooms
		   SET online = 0, session_id = '', session_started_at = 0, players = 0,
		       host_ip = '', mc_port = 0, updated_at = ?, revision = revision + 1
		 WHERE no = ? AND owner_id = ? AND deleted = 0
		   AND (? = '' OR session_id = ?)`,
		now.Unix(), no, ownerID, sessionID, sessionID,
	)
	if err != nil {
		return false, fmt.Errorf("关闭会话：%w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, fmt.Errorf("读关闭结果：%w", err)
	}
	return n > 0, nil
}

// DeleteRoom 软删房间：房号保留 30 天（由 PurgeDeletedRooms 收尾）。
func (s *Store) DeleteRoom(no string, ownerID int64, now time.Time) error {
	res, err := s.db.Exec(`
		UPDATE rooms
		   SET deleted = 1, online = 0, players = 0, session_id = '', session_started_at = 0,
		       host_ip = '', mc_port = 0, node = '', cover = '', updated_at = ?,
		       revision = revision + 1
		 WHERE no = ? AND owner_id = ? AND deleted = 0`,
		now.Unix(), no, ownerID,
	)
	if err != nil {
		return fmt.Errorf("删除房间：%w", err)
	}
	n, err := res.RowsAffected()
	if err != nil {
		return fmt.Errorf("读删除结果：%w", err)
	}
	if n == 0 {
		return ErrRoomNotFound
	}
	return nil
}

// SetRoomCover 只改封面文件名（上传 / 清空各一次调用）。
func (s *Store) SetRoomCover(id int64, cover string, now time.Time) error {
	_, err := s.db.Exec(
		`UPDATE rooms SET cover = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`,
		cover, now.Unix(), id)
	if err != nil {
		return fmt.Errorf("更新封面：%w", err)
	}
	return nil
}

// PurgeDeletedRooms 真正删掉很久以前软删的房间，释放房号。
func (s *Store) PurgeDeletedRooms(before time.Time) (int64, error) {
	res, err := s.db.Exec(
		`DELETE FROM rooms WHERE deleted = 1 AND updated_at < ?`, before.Unix())
	if err != nil {
		return 0, fmt.Errorf("清理已删房间：%w", err)
	}
	return res.RowsAffected()
}

func boolInt(v bool) int {
	if v {
		return 1
	}
	return 0
}
