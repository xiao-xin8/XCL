// 联机房间目录。
//
// 房间是持久实体：建了就一直存在，房主下线只把 online 置 0，不删行。
// 所以这里的接口全部围绕「一个房号」展开，而不是「一次会话」。
//
// 三层身份要说清楚，不然很容易混：
//   - 用户可见：房名、密码（仅私有房要）、封面。密码只拦「人」这一层。
//   - 组网用：net_name / net_secret，服务端随机生成，只有 /join 才下发。
//   - 会话地址：hostIp / mcPort / node，房主每次开房上报，加入方永远查最新值。
package api

import (
	"crypto/rand"
	"encoding/base32"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/xin-craft/xcl-server/internal/auth"
	"github.com/xin-craft/xcl-server/internal/secure"
	"github.com/xin-craft/xcl-server/internal/store"
)

const (
	// maxRoomsPerUser 单账号房间配额。房间是永久的，不设上限迟早被一个人占满大厅。
	maxRoomsPerUser = 20
	// maxRoomName 房名上限（字符数），和前端输入框的提示保持一致。
	maxRoomName = 24
	// maxRoomDescription 房间介绍上限（字符数）。它是给概览页读的，不参与搜索。
	maxRoomDescription = 200
	// roomPasswordMin / Max 是私有房的人类密码长度。它只是门禁，不必按账号密码的规矩来。
	roomPasswordMin = 4
	roomPasswordMax = 64
	// maxCoverBytes 封面体积上限。前端会压到 256×256 以内，256 KB 已经很宽裕。
	maxCoverBytes = 256 << 10
	// maxCoverSide 封面长边上限（像素）。
	maxCoverSide = 512
	// maxRoomPages 大厅列表每页条数。
	roomPageSize = 20
)

// ---------- 视图 ----------

type roomView struct {
	No   string `json:"no"`
	Name string `json:"name"`
	// Description 是一段自由文本，只在房间概览页展示（列表里不带，省流量）。
	Description string `json:"description"`
	OwnerName   string `json:"ownerName"`
	// Mine 表示这间房是当前账号的 —— 公开大厅里也要能直接管理自己的房间。
	Mine        bool   `json:"mine"`
	Private     bool   `json:"private"`
	HasPassword bool   `json:"hasPassword"`
	Online      bool   `json:"online"`
	Ready       bool   `json:"ready"`
	Players     int    `json:"players"`
	MaxPlayers  int    `json:"maxPlayers"`
	GameVersion string `json:"gameVersion"`
	Loader      string `json:"loader"`
	// Cover 是相对路径（形如 /v1/rooms/123456/cover?v=1700000000），空串表示没有封面。
	// 不拼绝对域名：客户端自己知道服务地址，服务端拼出来的反而可能是不通的内网地址。
	Cover        string `json:"cover"`
	CreatedAt    int64  `json:"createdAt"`
	UpdatedAt    int64  `json:"updatedAt"`
	LastOnlineAt int64  `json:"lastOnlineAt"`
	// Revision 每次写入 +1；客户端靠它判断「要不要刷新」，也用它做长轮询游标。
	Revision int64 `json:"revision"`
}

func viewOfRoom(r store.Room, viewerID int64) roomView {
	v := roomView{
		No:           r.No,
		Name:         r.Name,
		Description:  r.Description,
		OwnerName:    r.OwnerName,
		Mine:         r.OwnerID == viewerID,
		Private:      r.Private,
		HasPassword:  r.PasswordHash != "",
		Online:       r.Online,
		Ready:        r.Online && r.MCPort > 0 && r.HostIP != "",
		Players:      r.Players,
		MaxPlayers:   r.MaxPlayers,
		GameVersion:  r.GameVersion,
		Loader:       r.Loader,
		CreatedAt:    r.CreatedAt,
		UpdatedAt:    r.UpdatedAt,
		LastOnlineAt: r.LastOnlineAt,
		Revision:     r.Revision,
	}
	if r.Cover != "" {
		v.Cover = fmt.Sprintf("/v1/rooms/%s/cover?v=%d", r.No, r.UpdatedAt)
	}
	return v
}

// roomTicket 是加入房间拿到的全部组网信息。它就是以前邀请码里装的东西，
// 只是不再需要编码成文本 —— 加入方直接从云端拿，端口变化也永远是最新的。
type roomTicket struct {
	No         string `json:"no"`
	Name       string `json:"name"`
	NetName    string `json:"netName"`
	NetSecret  string `json:"netSecret"`
	HostIP     string `json:"hostIp"`
	MCPort     int    `json:"mcPort"`
	Node       string `json:"node"`
	Players    int    `json:"players"`
	MaxPlayers int    `json:"maxPlayers"`
}

// ---------- 请求体 ----------

type roomCreateReq struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Private     bool   `json:"private"`
	Password    string `json:"password"`
	GameVersion string `json:"gameVersion"`
	Loader      string `json:"loader"`
	MaxPlayers  int    `json:"maxPlayers"`
}

type roomPatchReq struct {
	Name        *string `json:"name"`
	Description *string `json:"description"`
	Private     *bool   `json:"private"`
	Password    *string `json:"password"`
	GameVersion *string `json:"gameVersion"`
	Loader      *string `json:"loader"`
	MaxPlayers  *int    `json:"maxPlayers"`
	// Rotate 为 true 时换一套 net_name / net_secret 并强制下线。
	// 这是唯一能「把已经拿到密钥的人请出去」的手段，代价是房里所有人掉线。
	Rotate bool `json:"rotate"`
}

type roomJoinReq struct {
	Password string `json:"password"`
}

type roomSessionReq struct {
	SessionID string `json:"sessionId"`
	// StartedAt 是这场会话的开机时间（Unix 毫秒）。服务端用它挡住迟到的旧上报。
	StartedAt int64  `json:"startedAt"`
	HostIP    string `json:"hostIp"`
	MCPort    int    `json:"mcPort"`
	Node      string `json:"node"`
	Players   int    `json:"players"`
}

// ---------- 列表 ----------

// 大厅是公开的：不登录也能看（先让人看见有什么房间，再决定要不要登录）。
// 匿名时 user.ID 为 0，`viewOfRoom` 会把 mine 判成 false。
func (s *Server) handleRoomsList(w http.ResponseWriter, r *http.Request) {
	user := s.optionalUser(r)
	q := strings.TrimSpace(r.URL.Query().Get("q"))
	if utf8.RuneCountInString(q) > maxRoomName {
		q = ""
	}
	page := 1
	if v, err := strconv.Atoi(r.URL.Query().Get("page")); err == nil && v > 0 {
		page = v
	}
	onlineOnly := r.URL.Query().Get("online") == "1" || r.URL.Query().Get("online") == "true"

	rooms, total, err := s.db.ListRooms(store.RoomFilter{
		Query:      q,
		OnlineOnly: onlineOnly,
		Offset:     (page - 1) * roomPageSize,
		Limit:      roomPageSize,
	})
	if err != nil {
		s.log.Error("查房间列表失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	items := make([]roomView, 0, len(rooms))
	for _, room := range rooms {
		items = append(items, viewOfRoom(room, user.ID))
	}
	s.writeJSON(w, http.StatusOK, map[string]any{
		"items":    items,
		"total":    total,
		"page":     page,
		"pageSize": roomPageSize,
	})
}

func (s *Server) handleRoomsMine(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	rooms, err := s.db.RoomsByOwner(user.ID)
	if err != nil {
		s.log.Error("查我的房间失败", "user", user.ID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	items := make([]roomView, 0, len(rooms))
	for _, room := range rooms {
		items = append(items, viewOfRoom(room, user.ID))
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

// ---------- 创建 / 详情 / 编辑 / 删除 ----------

func (s *Server) handleRoomCreate(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	if !s.roomCreateLimiter.Allow(fmt.Sprintf("u:%d", user.ID), time.Now()) {
		s.writeError(w, http.StatusTooManyRequests, "rate_limited", "建房间太频繁了，过一会儿再试")
		return
	}
	count, err := s.db.CountRoomsByOwner(user.ID)
	if err != nil {
		s.log.Error("数房间失败", "user", user.ID, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if count >= maxRoomsPerUser {
		s.writeError(w, http.StatusConflict, "room_limit",
			fmt.Sprintf("最多只能有 %d 个房间，删掉不用的再建", maxRoomsPerUser))
		return
	}

	var req roomCreateReq
	if !s.decode(w, r, &req) {
		return
	}
	name, err := normalizeRoomName(req.Name)
	if err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}
	password, err := normalizeRoomPassword(req.Private, req.Password)
	if err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}
	maxPlayers, err := normalizeMaxPlayers(req.MaxPlayers)
	if err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", err.Error())
		return
	}

	hash := ""
	if password != "" {
		if hash, err = auth.HashPassword(password); err != nil {
			s.log.Error("计算房间密码哈希失败", "err", err)
			s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
			return
		}
	}

	netName, netSecret, err := newRoomNetwork(s.roomBox)
	if err != nil {
		s.log.Error("生成房间网络身份失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	now := time.Now()
	var room store.Room
	for attempt := 0; attempt < 20; attempt++ {
		no, err := newRoomNo()
		if err != nil {
			s.log.Error("生成房号失败", "err", err)
			s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
			return
		}
		room, err = s.db.CreateRoom(store.Room{
			OwnerID:      user.ID,
			No:           no,
			Name:         name,
			Description:  normalizeRoomDescription(req.Description),
			Private:      req.Private,
			PasswordHash: hash,
			NetName:      netName,
			NetSecret:    netSecret,
			GameVersion:  trim(req.GameVersion, 32),
			Loader:       trim(req.Loader, 16),
			MaxPlayers:   maxPlayers,
		}, now)
		if errors.Is(err, store.ErrRoomNoTaken) {
			continue
		}
		if err != nil {
			s.log.Error("建房间失败", "user", user.ID, "err", err)
			s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
			return
		}
		break
	}
	if room.ID == 0 {
		s.log.Error("房号连续撞车，放弃", "user", user.ID)
		s.writeError(w, http.StatusServiceUnavailable, "server_error", "房间号用完了，稍后再试")
		return
	}
	if room.OwnerName == "" {
		room.OwnerName = user.Username
	}

	s.log.Info("新建房间", "user", user.ID, "no", room.No, "private", req.Private)
	s.rooms.notify(room.No)
	s.writeJSON(w, http.StatusOK, viewOfRoom(room, user.ID))
}

func (s *Server) handleRoomGet(w http.ResponseWriter, r *http.Request) {
	// 同样允许匿名：从大厅点进概览页时可能还没登录。
	user := s.optionalUser(r)
	no := r.PathValue("no")
	if !validRoomNo(no) {
		s.writeError(w, http.StatusNotFound, "not_found", "房间不存在")
		return
	}
	room, err := s.db.RoomByNo(no)
	if err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "房间不存在")
		return
	}
	s.writeJSON(w, http.StatusOK, viewOfRoom(room, user.ID))
}

func (s *Server) handleRoomUpdate(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	room, ok := s.ownedRoom(w, r, user.ID)
	if !ok {
		return
	}

	var req roomPatchReq
	if !s.decode(w, r, &req) {
		return
	}

	if req.Name != nil {
		name, err := normalizeRoomName(*req.Name)
		if err != nil {
			s.writeError(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		room.Name = name
	}
	if req.Description != nil {
		room.Description = normalizeRoomDescription(*req.Description)
	}
	if req.Private != nil {
		room.Private = *req.Private
	}
	if req.Password != nil {
		pwd, err := normalizeRoomPassword(room.Private, *req.Password)
		if err != nil {
			s.writeError(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		if pwd == "" {
			room.PasswordHash = ""
		} else {
			hash, err := auth.HashPassword(pwd)
			if err != nil {
				s.log.Error("计算房间密码哈希失败", "err", err)
				s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
				return
			}
			room.PasswordHash = hash
		}
	}
	// 从私有改公开时，密码必须一起清掉：留着一个没人能看到的密码，
	// 下次改回私有就会变成一个谁都猜不到的门。
	if !room.Private {
		room.PasswordHash = ""
	}
	if room.Private && room.PasswordHash == "" {
		s.writeError(w, http.StatusBadRequest, "bad_request", "私有房间要设一个密码")
		return
	}
	if req.GameVersion != nil {
		room.GameVersion = trim(*req.GameVersion, 32)
	}
	if req.Loader != nil {
		room.Loader = trim(*req.Loader, 16)
	}
	if req.MaxPlayers != nil {
		maxPlayers, err := normalizeMaxPlayers(*req.MaxPlayers)
		if err != nil {
			s.writeError(w, http.StatusBadRequest, "bad_request", err.Error())
			return
		}
		room.MaxPlayers = maxPlayers
	}

	now := time.Now()
	if req.Rotate {
		// 换密钥 = 换网络：已经拿到旧密钥的人再也进不来，代价是房里所有人掉线。
		netName, netSecret, err := newRoomNetwork(s.roomBox)
		if err != nil {
			s.log.Error("轮换房间网络身份失败", "err", err)
			s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
			return
		}
		room.NetName = netName
		room.NetSecret = netSecret
		if _, err := s.db.ClearRoomSession(room.No, user.ID, "", now); err != nil {
			s.log.Warn("轮换密钥后关闭会话失败", "no", room.No, "err", err)
		}
		room.Online = false
		room.SessionID = ""
		room.Players = 0
	}

	if err := s.db.UpdateRoom(room, now); err != nil {
		s.log.Error("更新房间失败", "no", room.No, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	fresh, err := s.db.RoomByNo(room.No)
	if err != nil {
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	s.rooms.notify(room.No)
	s.writeJSON(w, http.StatusOK, viewOfRoom(fresh, user.ID))
}

func (s *Server) handleRoomDelete(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	room, ok := s.ownedRoom(w, r, user.ID)
	if !ok {
		return
	}
	if err := s.db.DeleteRoom(room.No, user.ID, time.Now()); err != nil {
		if errors.Is(err, store.ErrRoomNotFound) {
			s.writeError(w, http.StatusNotFound, "not_found", "房间不存在")
			return
		}
		s.log.Error("删除房间失败", "no", room.No, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	// 封面按房号命名，删房即删图（不做内容寻址，避免引用计数）
	_ = os.Remove(filepath.Join(s.coverDir, room.No+".webp"))
	s.rooms.notify(room.No)
	s.log.Info("删除房间", "user", user.ID, "no", room.No)
	w.WriteHeader(http.StatusNoContent)
}

// ---------- 加入 / 会话 ----------

func (s *Server) handleRoomJoin(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	ip := s.clientIP(r)
	now := time.Now()
	if !s.joinIPLimiter.Allow("ip:"+ip, now) || !s.joinUserLimiter.Allow(fmt.Sprintf("u:%d", user.ID), now) {
		s.writeError(w, http.StatusTooManyRequests, "rate_limited", "试得太频繁了，过一会儿再试")
		return
	}

	no := r.PathValue("no")
	if !validRoomNo(no) {
		s.writeError(w, http.StatusNotFound, "not_found", "房号或密码不对")
		return
	}
	var req roomJoinReq
	// 加入允许空 body（公开房）
	if r.ContentLength > 0 {
		if !s.decode(w, r, &req) {
			return
		}
	}

	room, err := s.db.RoomByNo(no)
	if err != nil {
		// 房号不存在和密码错误给同一句话：否则等于免费提供一个房号枚举器
		s.writeError(w, http.StatusNotFound, "not_found", "房号或密码不对")
		return
	}
	if room.Private {
		if room.PasswordHash == "" || auth.VerifyPassword(room.PasswordHash, req.Password) != nil {
			s.writeError(w, http.StatusForbidden, "bad_password", "房号或密码不对")
			return
		}
	}
	if !room.Online {
		s.writeError(w, http.StatusConflict, "room_offline", "房主不在，等他在线时再进")
		return
	}
	if room.HostIP == "" || room.MCPort == 0 {
		s.writeError(w, http.StatusConflict, "room_not_ready", "房主还没把游戏打开，稍等一下")
		return
	}
	secret, err := s.roomBox.Open(room.NetSecret)
	if err != nil {
		s.log.Error("解不开房间密钥", "no", room.No, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	s.writeJSON(w, http.StatusOK, roomTicket{
		No:         room.No,
		Name:       room.Name,
		NetName:    room.NetName,
		NetSecret:  secret,
		HostIP:     room.HostIP,
		MCPort:     room.MCPort,
		Node:       room.Node,
		Players:    room.Players,
		MaxPlayers: room.MaxPlayers,
	})
}

// handleRoomHost 给房主开房用的组网身份。房主可以随时开，不要求房间当前在线。
func (s *Server) handleRoomHost(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	room, ok := s.ownedRoom(w, r, user.ID)
	if !ok {
		return
	}
	secret, err := s.roomBox.Open(room.NetSecret)
	if err != nil {
		s.log.Error("解不开房间密钥", "no", room.No, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	s.writeJSON(w, http.StatusOK, map[string]any{
		"no":        room.No,
		"name":      room.Name,
		"netName":   room.NetName,
		"netSecret": secret,
	})
}

func (s *Server) handleRoomSession(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	room, ok := s.ownedRoom(w, r, user.ID)
	if !ok {
		return
	}
	var req roomSessionReq
	if !s.decode(w, r, &req) {
		return
	}
	if req.SessionID == "" || len(req.SessionID) > 64 {
		s.writeError(w, http.StatusBadRequest, "bad_request", "会话标识不合法")
		return
	}
	// 必须是客户端真实开机时间：它决定「新旧会话」，缺了就判不了迟到上报
	if req.StartedAt <= 0 {
		s.writeError(w, http.StatusBadRequest, "bad_request", "缺少会话开始时间")
		return
	}
	ip := net.ParseIP(strings.TrimSpace(req.HostIP))
	if ip == nil || ip.To4() == nil || ip.IsLoopback() || ip.IsUnspecified() {
		s.writeError(w, http.StatusBadRequest, "bad_request", "房主地址不合法")
		return
	}
	if req.MCPort < 0 || req.MCPort > 65535 {
		s.writeError(w, http.StatusBadRequest, "bad_request", "游戏端口不合法")
		return
	}
	node := strings.TrimSpace(req.Node)
	if node == "" || len(node) > 128 {
		s.writeError(w, http.StatusBadRequest, "bad_request", "联机节点地址不合法")
		return
	}
	players := req.Players
	if players < 0 {
		players = 0
	}
	if players > 64 {
		players = 64
	}

	applied, err := s.db.SetRoomSession(room, req.SessionID, req.StartedAt,
		ip.To4().String(), req.MCPort, players, node, time.Now())
	if err != nil {
		s.log.Error("上报会话失败", "no", room.No, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if !applied {
		// 库里已经有另一场更新的会话：这次上报是迟到的旧进程，不能顶掉新的
		s.writeError(w, http.StatusConflict, "stale_session", "这场会话已经结束了")
		return
	}
	s.rooms.notify(room.No)
	s.writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleRoomSessionEnd(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	room, ok := s.ownedRoom(w, r, user.ID)
	if !ok {
		return
	}
	session := strings.TrimSpace(r.URL.Query().Get("session"))
	if _, err := s.db.ClearRoomSession(room.No, user.ID, session, time.Now()); err != nil {
		s.log.Error("关闭会话失败", "no", room.No, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	s.rooms.notify(room.No)
	w.WriteHeader(http.StatusNoContent)
}

// ---------- 封面 ----------

func (s *Server) handleRoomCoverUpload(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	room, ok := s.ownedRoom(w, r, user.ID)
	if !ok {
		return
	}

	data, err := io.ReadAll(io.LimitReader(r.Body, maxCoverBytes+1))
	if err != nil {
		s.writeError(w, http.StatusBadRequest, "bad_request", "读取图片失败")
		return
	}
	if len(data) == 0 {
		s.writeError(w, http.StatusBadRequest, "bad_request", "图片是空的")
		return
	}
	if len(data) > maxCoverBytes {
		s.writeError(w, http.StatusBadRequest, "bad_request", "封面太大了，压一下再传")
		return
	}
	wpx, hpx, okSize := webpSize(data)
	if !okSize {
		s.writeError(w, http.StatusBadRequest, "bad_cover", "封面必须是 WebP 图片")
		return
	}
	if wpx > maxCoverSide || hpx > maxCoverSide {
		s.writeError(w, http.StatusBadRequest, "bad_cover",
			fmt.Sprintf("封面不能超过 %d×%d", maxCoverSide, maxCoverSide))
		return
	}

	if err := os.MkdirAll(s.coverDir, 0o755); err != nil {
		s.log.Error("创建封面目录失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	path := filepath.Join(s.coverDir, room.No+".webp")
	// 先写临时文件再 rename：读到半张图比读到旧图更糟
	tmp := path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		s.log.Error("写封面失败", "no", room.No, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		s.log.Error("替换封面失败", "no", room.No, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	now := time.Now()
	if err := s.db.SetRoomCover(room.ID, room.No+".webp", now); err != nil {
		s.log.Error("记录封面失败", "no", room.No, "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	s.rooms.notify(room.No)
	s.writeJSON(w, http.StatusOK, map[string]any{
		"ok":    true,
		"cover": fmt.Sprintf("/v1/rooms/%s/cover?v=%d", room.No, now.Unix()),
	})
}

func (s *Server) handleRoomCoverGet(w http.ResponseWriter, r *http.Request) {
	no := r.PathValue("no")
	if !validRoomNo(no) {
		http.NotFound(w, r)
		return
	}
	room, err := s.db.RoomByNo(no)
	if err != nil || room.Cover == "" {
		http.NotFound(w, r)
		return
	}
	path := filepath.Join(s.coverDir, no+".webp")
	info, err := os.Stat(path)
	if err != nil {
		http.NotFound(w, r)
		return
	}
	w.Header().Set("Content-Type", "image/webp")
	w.Header().Set("Cache-Control", "public, max-age=60")
	w.Header().Set("ETag", fmt.Sprintf(`"%d"`, info.ModTime().UnixNano()))
	// 封面是公开信息（房间列表里人人可见），前端用 <img> 直连，带 `*` 是安全的
	w.Header().Set("Access-Control-Allow-Origin", "*")
	http.ServeFile(w, r, path)
}

// ---------- 工具 ----------

// ownedRoom 取路径里的房间并确认是当前账号的。所有权错误一律 404，不暴露房间存在。
func (s *Server) ownedRoom(w http.ResponseWriter, r *http.Request, userID int64) (store.Room, bool) {
	no := r.PathValue("no")
	if !validRoomNo(no) {
		s.writeError(w, http.StatusNotFound, "not_found", "房间不存在")
		return store.Room{}, false
	}
	room, err := s.db.RoomByNo(no)
	if err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "房间不存在")
		return store.Room{}, false
	}
	if room.OwnerID != userID {
		s.writeError(w, http.StatusNotFound, "not_found", "房间不存在")
		return store.Room{}, false
	}
	return room, true
}

// validRoomNo 只认 6 位数字。也顺便挡掉路径穿越。
func validRoomNo(no string) bool {
	if len(no) != 6 {
		return false
	}
	for _, c := range no {
		if c < '0' || c > '9' {
			return false
		}
	}
	return no[0] != '0'
}

// newRoomNo 生成一个 6 位房号（首位非 0，方便肉眼读和口述）。
func newRoomNo() (string, error) {
	var buf [4]byte
	if _, err := io.ReadFull(rand.Reader, buf[:]); err != nil {
		return "", err
	}
	n := binary.BigEndian.Uint32(buf[:])
	return strconv.Itoa(100000 + int(n%900000)), nil
}

// newRoomNetwork 生成一套组网身份。房名/密码是给人看的，这两个是给 EasyTier 看的。
var netEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

func newRoomNetwork(box *secure.Box) (name, sealedSecret string, err error) {
	name, err = randomLabel(8)
	if err != nil {
		return "", "", err
	}
	secret, err := randomLabel(16)
	if err != nil {
		return "", "", err
	}
	sealed, err := box.Seal(secret)
	if err != nil {
		return "", "", err
	}
	return "xcl-" + strings.ToLower(name), sealed, nil
}

func randomLabel(n int) (string, error) {
	buf := make([]byte, n)
	if _, err := io.ReadFull(rand.Reader, buf[:]); err != nil {
		return "", err
	}
	return netEncoding.EncodeToString(buf), nil
}

// 房间介绍：首尾空白去掉，超长按「字符」截断（不能按字节切，会把汉字劈成半个）。
func normalizeRoomDescription(raw string) string {
	text := strings.TrimSpace(raw)
	if utf8.RuneCountInString(text) <= maxRoomDescription {
		return text
	}
	out := make([]rune, 0, maxRoomDescription)
	for _, r := range text {
		out = append(out, r)
		if len(out) == maxRoomDescription {
			break
		}
	}
	return string(out)
}

func normalizeRoomName(raw string) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		return "", errors.New("房间名不能为空")
	}
	if utf8.RuneCountInString(name) > maxRoomName {
		return "", fmt.Errorf("房间名最多 %d 个字", maxRoomName)
	}
	for _, c := range name {
		if unicode.IsControl(c) {
			return "", errors.New("房间名含有不可见字符")
		}
	}
	return name, nil
}

// normalizeRoomPassword 只在私有房里要求密码；公开房一律清空。
func normalizeRoomPassword(private bool, raw string) (string, error) {
	pwd := strings.TrimSpace(raw)
	if !private {
		return "", nil
	}
	if pwd == "" {
		return "", errors.New("私有房间要设一个密码")
	}
	n := utf8.RuneCountInString(pwd)
	if n < roomPasswordMin || n > roomPasswordMax {
		return "", fmt.Errorf("房间密码要 %d～%d 个字符", roomPasswordMin, roomPasswordMax)
	}
	return pwd, nil
}

func normalizeMaxPlayers(v int) (int, error) {
	if v == 0 {
		return 8, nil
	}
	if v < 2 || v > 32 {
		return 0, errors.New("人数上限要在 2～32 之间")
	}
	return v, nil
}

// webpSize 从 WebP 头里读出尺寸。
//
// 为什么要自己解：封面只允许 WebP，而标准库没有 WebP 解码器，为了一个宽高校验
// 引一个图像库不划算。三种容器（有损 VP8 / 无损 VP8L / 扩展 VP8X）都是固定偏移，
// 各读几个字节就够。
func webpSize(data []byte) (w, h int, ok bool) {
	if len(data) < 16 {
		return 0, 0, false
	}
	if string(data[0:4]) != "RIFF" || string(data[8:12]) != "WEBP" {
		return 0, 0, false
	}
	chunk := string(data[12:16])
	switch chunk {
	case "VP8X":
		// 4 字节标志 + 3 字节宽-1 + 3 字节高-1（小端）
		if len(data) < 30 {
			return 0, 0, false
		}
		w = int(uint32(data[24])|uint32(data[25])<<8|uint32(data[26])<<16) + 1
		h = int(uint32(data[27])|uint32(data[28])<<8|uint32(data[29])<<16) + 1
		return w, h, w > 0 && h > 0
	case "VP8L":
		// 0x2F 签名 + 14 位宽-1 + 14 位高-1
		if len(data) < 25 || data[20] != 0x2F {
			return 0, 0, false
		}
		bits := binary.LittleEndian.Uint32(data[21:25])
		w = int(bits&0x3FFF) + 1
		h = int((bits>>14)&0x3FFF) + 1
		return w, h, w > 0 && h > 0
	case "VP8 ":
		// 帧标签 3 字节 + 起始码 9D 01 2A + 宽 2 字节（低 14 位）+ 高 2 字节
		if len(data) < 30 {
			return 0, 0, false
		}
		if data[23] != 0x9D || data[24] != 0x01 || data[25] != 0x2A {
			return 0, 0, false
		}
		w = int(binary.LittleEndian.Uint16(data[26:28]) & 0x3FFF)
		h = int(binary.LittleEndian.Uint16(data[28:30]) & 0x3FFF)
		return w, h, w > 0 && h > 0
	}
	return 0, 0, false
}
