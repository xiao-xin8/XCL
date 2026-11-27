package store

import (
	"errors"
	"testing"
	"time"
)

func newRoom(ownerID int64, no string) Room {
	return Room{
		OwnerID:    ownerID,
		No:         no,
		Name:       "测试房间",
		NetName:    "xcl-abcdefgh",
		NetSecret:  "c2VhbGVkLXNlY3JldA",
		MaxPlayers: 8,
	}
}

func TestRoomNumbersSurviveSoftDelete(t *testing.T) {
	s := openTemp(t)
	now := time.Unix(1_800_000_000, 0)
	user, err := s.CreateUser("roomer", "hash", now)
	if err != nil {
		t.Fatalf("建账号：%v", err)
	}

	if _, err := s.CreateRoom(newRoom(user.ID, "123456"), now); err != nil {
		t.Fatalf("建房间：%v", err)
	}
	// 同一房号不能再建（唯一索引）
	if _, err := s.CreateRoom(newRoom(user.ID, "123456"), now); !errors.Is(err, ErrRoomNoTaken) {
		t.Fatalf("重复房号应当报错，实际 %v", err)
	}

	if err := s.DeleteRoom("123456", user.ID, now); err != nil {
		t.Fatalf("删房间：%v", err)
	}
	// 软删：房号 30 天内仍占位，避免旧房号指到别人新建的房间
	exists, err := s.RoomNoExists("123456")
	if err != nil || !exists {
		t.Fatalf("软删后房号应当仍占位：%v / %v", exists, err)
	}
	if _, err := s.RoomByNo("123456"); !errors.Is(err, ErrRoomNotFound) {
		t.Fatalf("已删房间不该查得到，实际 %v", err)
	}
	if _, err := s.CreateRoom(newRoom(user.ID, "123456"), now); !errors.Is(err, ErrRoomNoTaken) {
		t.Fatalf("软删期内重复房号应当报错，实际 %v", err)
	}

	// 30 天后真正清理，房号才能重新发
	n, err := s.PurgeDeletedRooms(now.Add(31 * 24 * time.Hour))
	if err != nil || n != 1 {
		t.Fatalf("清理已删房间：%v / %d", err, n)
	}
	if _, err := s.CreateRoom(newRoom(user.ID, "123456"), now); err != nil {
		t.Fatalf("清理后房号应当可复用：%v", err)
	}
}

func TestRoomSessionOnlyNewerWins(t *testing.T) {
	s := openTemp(t)
	now := time.Unix(1_800_000_000, 0)
	user, err := s.CreateUser("host", "hash", now)
	if err != nil {
		t.Fatalf("建账号：%v", err)
	}
	room, err := s.CreateRoom(newRoom(user.ID, "234567"), now)
	if err != nil {
		t.Fatalf("建房间：%v", err)
	}

	ok, err := s.SetRoomSession(room, "s1", 1000, "10.99.0.7", 25565, 1, "tcp://n:11010", now)
	if err != nil || !ok {
		t.Fatalf("首次上报应当成功：%v / %v", ok, err)
	}
	// 同一场会话重复上报（端口/人数变化）必须放行
	if ok, err = s.SetRoomSession(room, "s1", 1000, "10.99.0.7", 25566, 2, "tcp://n:11010", now); err != nil || !ok {
		t.Fatalf("同一会话重复上报应当成功：%v / %v", ok, err)
	}
	// 更晚开始的新会话可以顶掉旧的（房主崩溃重开）
	if ok, err = s.SetRoomSession(room, "s2", 2000, "10.99.0.8", 25565, 1, "tcp://n:11010", now); err != nil || !ok {
		t.Fatalf("新会话应当顶掉旧会话：%v / %v", ok, err)
	}
	// 旧会话的迟到上报不能顶掉新会话
	if ok, err = s.SetRoomSession(room, "s1", 1000, "10.99.0.7", 25565, 1, "tcp://n:11010", now); err != nil || ok {
		t.Fatalf("迟到的旧上报必须被拒：%v / %v", ok, err)
	}

	got, err := s.RoomByNo("234567")
	if err != nil {
		t.Fatalf("查房间：%v", err)
	}
	if !got.Online || got.HostIP != "10.99.0.8" || got.SessionID != "s2" {
		t.Fatalf("应当留下新会话的信息：%+v", got)
	}

	// 关房后回到离线，且新的一场会话可以再次上报
	if _, err := s.ClearRoomSession("234567", user.ID, "s2", now); err != nil {
		t.Fatalf("关房：%v", err)
	}
	if ok, err = s.SetRoomSession(room, "s3", 3000, "10.99.0.9", 25565, 1, "tcp://n:11010", now); err != nil || !ok {
		t.Fatalf("关房后应当能重新开：%v / %v", ok, err)
	}
}

func TestRoomQuotaAndOwnerScope(t *testing.T) {
	s := openTemp(t)
	now := time.Unix(1_800_000_000, 0)
	a, _ := s.CreateUser("owner-a", "hash", now)
	b, _ := s.CreateUser("owner-b", "hash", now)

	if _, err := s.CreateRoom(newRoom(a.ID, "345678"), now); err != nil {
		t.Fatalf("建房间：%v", err)
	}
	// 别人的房间不能删
	if err := s.DeleteRoom("345678", b.ID, now); !errors.Is(err, ErrRoomNotFound) {
		t.Fatalf("非房主删除应当报不存在，实际 %v", err)
	}
	n, err := s.CountRoomsByOwner(a.ID)
	if err != nil || n != 1 {
		t.Fatalf("配额计数不对：%d / %v", n, err)
	}
	mine, err := s.RoomsByOwner(a.ID)
	if err != nil || len(mine) != 1 || mine[0].OwnerName != "owner-a" {
		t.Fatalf("我的房间不对：%+v / %v", mine, err)
	}
}

func TestRoomListOrdersOnlineFirst(t *testing.T) {
	s := openTemp(t)
	now := time.Unix(1_800_000_000, 0)
	user, _ := s.CreateUser("lister", "hash", now)

	offline, err := s.CreateRoom(newRoom(user.ID, "456789"), now)
	if err != nil {
		t.Fatalf("建房间：%v", err)
	}
	_ = offline
	online, err := s.CreateRoom(newRoom(user.ID, "567890"), now)
	if err != nil {
		t.Fatalf("建房间：%v", err)
	}
	if ok, err := s.SetRoomSession(online, "s1", 1000, "10.99.0.7", 25565, 1, "tcp://n:11010", now); err != nil || !ok {
		t.Fatalf("上报会话：%v / %v", ok, err)
	}

	rooms, total, err := s.ListRooms(RoomFilter{})
	if err != nil || total != 2 {
		t.Fatalf("列表数量不对：%d / %v", total, err)
	}
	if len(rooms) != 2 || rooms[0].No != "567890" {
		t.Fatalf("在线房间应当排在最前：%+v", rooms)
	}

	onlyOnline, total, err := s.ListRooms(RoomFilter{OnlineOnly: true})
	if err != nil || total != 1 || len(onlyOnline) != 1 {
		t.Fatalf("只看在线不对：%d / %v", total, err)
	}
}
