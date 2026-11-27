// 「房间变了」的进程内广播 + 长轮询接口。
//
// 为什么不用前端定时轮询：房间设置（房名 / 密码 / 人数 / 端口）改一下就要
// 立刻被房里的人和设置页看到，而每 1~2 秒戳一次云端既浪费又慢。
//
// 做法是最朴素的「挂起 + 唤醒」：
//   - 任何一次写操作之后 `notify(no)`，把所有挂在这个房号上的请求一起叫醒；
//   - 客户端带着自己手上的 revision 来等，一次最多挂 25 秒；
//   - 期间没变化就返回当前值（304 语义上等价），客户端立刻再等一次。
//
// 一次变化真正只发一个请求，安静的时候零请求（只有 25 秒一个的空等）。
package api

import (
	"net/http"
	"strconv"
	"sync"
	"time"
)

// roomWaitHold 是单次长轮询的最长挂起时间。
//
// 25 秒是刻意压短的：Cloudflare / nginx 的空闲超时普遍在 30~100 秒，
// 贴着它们的下限走，避免被代理掐断后客户端以为「没变化」。
const roomWaitHold = 25 * time.Second

type roomHub struct {
	mu   sync.Mutex
	subs map[string][]chan struct{}
}

func newRoomHub() *roomHub {
	return &roomHub{subs: make(map[string][]chan struct{})}
}

func (h *roomHub) subscribe(no string) chan struct{} {
	ch := make(chan struct{})
	h.mu.Lock()
	h.subs[no] = append(h.subs[no], ch)
	h.mu.Unlock()
	return ch
}

func (h *roomHub) unsubscribe(no string, ch chan struct{}) {
	h.mu.Lock()
	list := h.subs[no]
	for i, item := range list {
		if item == ch {
			list = append(list[:i], list[i+1:]...)
			break
		}
	}
	if len(list) == 0 {
		delete(h.subs, no)
	} else {
		h.subs[no] = list
	}
	h.mu.Unlock()
}

// notify 叫醒所有等这个房号的请求。调用方不需要持有任何锁。
func (h *roomHub) notify(no string) {
	h.mu.Lock()
	list := h.subs[no]
	delete(h.subs, no)
	h.mu.Unlock()
	for _, ch := range list {
		close(ch)
	}
}

// handleRoomWait 处理 GET /v1/rooms/{no}/wait?rev=N。
//
// 语义：只要库里的 revision 和客户端带来的不一样，就立刻返回最新房间；
// 一样就挂起等下一次写操作。客户端拿到结果后直接整份替换界面。
func (s *Server) handleRoomWait(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	no := r.PathValue("no")
	if !validRoomNo(no) {
		s.writeError(w, http.StatusNotFound, "not_found", "房间不存在")
		return
	}
	since, _ := strconv.ParseInt(r.URL.Query().Get("rev"), 10, 64)

	// 先订阅再读库：倒过来会漏掉「读完之后、订阅之前」那一次变更
	ch := s.rooms.subscribe(no)
	defer s.rooms.unsubscribe(no, ch)

	room, err := s.db.RoomByNo(no)
	if err != nil {
		s.writeError(w, http.StatusNotFound, "not_found", "房间不存在")
		return
	}
	if room.Revision != since {
		s.writeJSON(w, http.StatusOK, viewOfRoom(room, user.ID))
		return
	}

	select {
	case <-ch:
	case <-time.After(roomWaitHold):
	case <-r.Context().Done():
		return
	}

	room, err = s.db.RoomByNo(no)
	if err != nil {
		// 等待期间房间被删了：这是正常结局，不是错误
		s.writeError(w, http.StatusNotFound, "not_found", "房间已删除")
		return
	}
	s.writeJSON(w, http.StatusOK, viewOfRoom(room, user.ID))
}
