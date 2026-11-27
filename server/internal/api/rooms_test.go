package api

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"
	"time"
)

// tokenFor 注册一个新账号并返回登录令牌（房间接口全部要登录）。
func (h *harness) tokenFor(t *testing.T, username string) string {
	t.Helper()
	rec, body := h.register(t, username, "password123")
	if rec.Code != http.StatusOK {
		t.Fatalf("注册 %s 失败 %d：%s", username, rec.Code, rec.Body.String())
	}
	tok, _ := body["token"].(string)
	if tok == "" {
		t.Fatal("注册没有返回令牌")
	}
	return tok
}

func (h *harness) sendRaw(t *testing.T, method, path string, data []byte,
	contentType, token string) (*httptest.ResponseRecorder, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, bytes.NewReader(data))
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	rec := httptest.NewRecorder()
	h.handler.ServeHTTP(rec, req)
	out := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec, out
}

func (h *harness) createRoom(t *testing.T, tok string, body map[string]any) map[string]any {
	t.Helper()
	rec, out := h.do(t, http.MethodPost, "/v1/rooms", body, tok)
	if rec.Code != http.StatusOK {
		t.Fatalf("建房失败 %d：%s", rec.Code, rec.Body.String())
	}
	return out
}

// sessionBody 是一份合法的会话上报。startedAt 决定「新旧会话」。
func sessionBody(id string, startedAt int64) map[string]any {
	return map[string]any{
		"sessionId": id,
		"startedAt": startedAt,
		"hostIp":    "10.99.0.7",
		"mcPort":    25565,
		"node":      "tcp://node.example.com:11010",
		"players":   1,
	}
}

func TestRoomCreateAndList(t *testing.T) {
	h := newHarness(t)
	tok := h.tokenFor(t, "roomer1")

	room := h.createRoom(t, tok, map[string]any{
		"name": "小鑫的世界", "gameVersion": "1.20.1", "loader": "fabric",
	})
	no, _ := room["no"].(string)
	if len(no) != 6 || no[0] == '0' {
		t.Fatalf("房号应当是 6 位且首位非 0，实际 %q", no)
	}
	if room["online"] != false || room["ready"] != false {
		t.Fatalf("刚建好的房间应当是离线：%+v", room)
	}

	// 大厅能看见
	rec, list := h.do(t, http.MethodGet, "/v1/rooms", nil, tok)
	if rec.Code != http.StatusOK {
		t.Fatalf("列表失败 %d：%s", rec.Code, rec.Body.String())
	}
	items, _ := list["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("大厅应当有 1 个房间，实际 %d", len(items))
	}
	first, _ := items[0].(map[string]any)
	if first["no"] != no || first["ownerName"] != "roomer1" {
		t.Fatalf("列表内容不对：%+v", first)
	}
	// 自己的房间要标出来：大厅里也要能直接管理
	if first["mine"] != true {
		t.Fatalf("房主看到的应当是 mine=true：%+v", first)
	}
	other := h.tokenFor(t, "roomer1b")
	_, otherList := h.do(t, http.MethodGet, "/v1/rooms", nil, other)
	otherItems, _ := otherList["items"].([]any)
	if len(otherItems) != 1 {
		t.Fatalf("别人也该看得到公开房，实际 %d", len(otherItems))
	}
	otherFirst, _ := otherItems[0].(map[string]any)
	if otherFirst["mine"] != false {
		t.Fatalf("别人看到的应当是 mine=false：%+v", otherFirst)
	}
	// 内部密钥绝不出现在列表里
	if _, leaked := first["netSecret"]; leaked {
		t.Fatal("列表不该带 netSecret")
	}

	// 我的房间
	rec, mine := h.do(t, http.MethodGet, "/v1/rooms/mine", nil, tok)
	if rec.Code != http.StatusOK || mine["total"].(float64) != 1 {
		t.Fatalf("我的房间不对 %d：%s", rec.Code, rec.Body.String())
	}

	// 改名
	rec, patched := h.do(t, http.MethodPatch, "/v1/rooms/"+no,
		map[string]any{"name": "改了名字"}, tok)
	if rec.Code != http.StatusOK || patched["name"] != "改了名字" {
		t.Fatalf("改名失败 %d：%s", rec.Code, rec.Body.String())
	}

	// 删除后查不到，房号也不再出现在列表
	rec, _ = h.do(t, http.MethodDelete, "/v1/rooms/"+no, nil, tok)
	if rec.Code != http.StatusNoContent {
		t.Fatalf("删除失败 %d：%s", rec.Code, rec.Body.String())
	}
	rec, _ = h.do(t, http.MethodGet, "/v1/rooms/"+no, nil, tok)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("已删房间应当 404，实际 %d", rec.Code)
	}
}

func TestRoomPrivatePassword(t *testing.T) {
	h := newHarness(t)
	host := h.tokenFor(t, "host1")
	guest := h.tokenFor(t, "guest1")

	// 私有房不填密码直接拒
	rec, _ := h.do(t, http.MethodPost, "/v1/rooms",
		map[string]any{"name": "秘密基地", "private": true}, host)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("私有房缺密码应当 400，实际 %d", rec.Code)
	}

	room := h.createRoom(t, host, map[string]any{
		"name": "秘密基地", "private": true, "password": "8888",
	})
	no, _ := room["no"].(string)
	if room["hasPassword"] != true {
		t.Fatal("私有房应当标记有密码")
	}
	// 私有房也进列表（这是明确的决定：靠密码拦人，不靠隐藏）
	_, list := h.do(t, http.MethodGet, "/v1/rooms", nil, guest)
	items, _ := list["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("私有房也应当出现在大厅，实际 %d", len(items))
	}

	if rec, _ := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/session", sessionBody("s1", 1000), host); rec.Code != http.StatusOK {
		t.Fatalf("上报会话失败 %d：%s", rec.Code, rec.Body.String())
	}

	// 无密码 / 错密码都不能进
	if rec, _ := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/join", nil, guest); rec.Code != http.StatusForbidden {
		t.Fatalf("无密码应当 403，实际 %d", rec.Code)
	}
	if rec, _ := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/join",
		map[string]any{"password": "0000"}, guest); rec.Code != http.StatusForbidden {
		t.Fatalf("错密码应当 403，实际 %d", rec.Code)
	}
	rec, ticket := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/join",
		map[string]any{"password": "8888"}, guest)
	if rec.Code != http.StatusOK {
		t.Fatalf("正确密码应当能进 %d：%s", rec.Code, rec.Body.String())
	}
	if ticket["netSecret"] == "" || ticket["hostIp"] != "10.99.0.7" || ticket["mcPort"].(float64) != 25565 {
		t.Fatalf("票据内容不对：%+v", ticket)
	}
	if name, _ := ticket["netName"].(string); len(name) < 5 || name[:4] != "xcl-" {
		t.Fatalf("网络名不对：%q", name)
	}
}

func TestRoomJoinBeforeSession(t *testing.T) {
	h := newHarness(t)
	host := h.tokenFor(t, "host2")
	guest := h.tokenFor(t, "guest2")
	room := h.createRoom(t, host, map[string]any{"name": "还没开"})
	no, _ := room["no"].(string)

	rec, body := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/join", nil, guest)
	if rec.Code != http.StatusConflict || body["code"] != "room_offline" {
		t.Fatalf("房主不在应当 409 room_offline，实际 %d %v", rec.Code, body["code"])
	}

	// 只报地址不报端口：房间在线但还不能进
	rec, _ = h.do(t, http.MethodPost, "/v1/rooms/"+no+"/session",
		map[string]any{
			"sessionId": "s1", "startedAt": 1000,
			"hostIp": "10.99.0.7", "mcPort": 0,
			"node": "tcp://node.example.com:11010", "players": 0,
		}, host)
	if rec.Code != http.StatusOK {
		t.Fatalf("上报会话失败 %d：%s", rec.Code, rec.Body.String())
	}
	rec, body = h.do(t, http.MethodPost, "/v1/rooms/"+no+"/join", nil, guest)
	if rec.Code != http.StatusConflict || body["code"] != "room_not_ready" {
		t.Fatalf("端口未就绪应当 409 room_not_ready，实际 %d %v", rec.Code, body["code"])
	}
}

func TestRoomStaleSessionRejected(t *testing.T) {
	h := newHarness(t)
	host := h.tokenFor(t, "host3")
	room := h.createRoom(t, host, map[string]any{"name": "会话"})
	no, _ := room["no"].(string)

	if rec, _ := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/session", sessionBody("s1", 1000), host); rec.Code != http.StatusOK {
		t.Fatalf("首次上报失败 %d", rec.Code)
	}
	if rec, _ := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/session", sessionBody("s2", 2000), host); rec.Code != http.StatusOK {
		t.Fatalf("新会话应当顶掉旧会话 %d：%s", rec.Code, rec.Body.String())
	}
	rec, body := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/session", sessionBody("s1", 1000), host)
	if rec.Code != http.StatusConflict || body["code"] != "stale_session" {
		t.Fatalf("迟到的旧上报应当 409 stale_session，实际 %d %v", rec.Code, body["code"])
	}

	// 房主关房 → 回到离线
	if rec, _ := h.do(t, http.MethodDelete, "/v1/rooms/"+no+"/session", nil, host); rec.Code != http.StatusNoContent {
		t.Fatalf("关房失败 %d", rec.Code)
	}
	_, detail := h.do(t, http.MethodGet, "/v1/rooms/"+no, nil, host)
	if detail["online"] != false {
		t.Fatalf("关房后应当离线：%+v", detail)
	}
}

func TestRoomRotateKicksAndChangesSecret(t *testing.T) {
	h := newHarness(t)
	host := h.tokenFor(t, "host4")
	guest := h.tokenFor(t, "guest4")
	room := h.createRoom(t, host, map[string]any{"name": "换锁"})
	no, _ := room["no"].(string)

	_, _ = h.do(t, http.MethodPost, "/v1/rooms/"+no+"/session", sessionBody("s1", 1000), host)
	_, before := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/join", nil, guest)

	rec, after := h.do(t, http.MethodPatch, "/v1/rooms/"+no, map[string]any{"rotate": true}, host)
	if rec.Code != http.StatusOK {
		t.Fatalf("轮换失败 %d：%s", rec.Code, rec.Body.String())
	}
	if after["online"] != false {
		t.Fatal("换密钥后必须强制离线")
	}
	// 重新开房，密钥必须已经换掉
	_, _ = h.do(t, http.MethodPost, "/v1/rooms/"+no+"/session", sessionBody("s2", 3000), host)
	_, again := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/join", nil, guest)
	if before["netSecret"] == again["netSecret"] {
		t.Fatal("轮换后 netSecret 必须变化")
	}
}

func TestRoomOwnerOnly(t *testing.T) {
	h := newHarness(t)
	host := h.tokenFor(t, "host5")
	other := h.tokenFor(t, "other5")
	room := h.createRoom(t, host, map[string]any{"name": "我的房"})
	no, _ := room["no"].(string)

	if rec, _ := h.do(t, http.MethodPatch, "/v1/rooms/"+no, map[string]any{"name": "偷改"}, other); rec.Code != http.StatusNotFound {
		t.Fatalf("非房主改名应当 404，实际 %d", rec.Code)
	}
	if rec, _ := h.do(t, http.MethodDelete, "/v1/rooms/"+no, nil, other); rec.Code != http.StatusNotFound {
		t.Fatalf("非房主删除应当 404，实际 %d", rec.Code)
	}
	if rec, _ := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/session", sessionBody("x", 1000), other); rec.Code != http.StatusNotFound {
		t.Fatalf("非房主上报会话应当 404，实际 %d", rec.Code)
	}
}

// webpHeader 造一张最小可识别的 WebP（VP8L 无损容器），只为过尺寸解析。
func webpHeader(w, h int) []byte {
	data := make([]byte, 32)
	copy(data[0:], "RIFF")
	binary.LittleEndian.PutUint32(data[4:], uint32(len(data)-8))
	copy(data[8:], "WEBP")
	copy(data[12:], "VP8L")
	binary.LittleEndian.PutUint32(data[16:], uint32(len(data)-20))
	data[20] = 0x2F
	bits := uint32(w-1) | uint32(h-1)<<14
	binary.LittleEndian.PutUint32(data[21:], bits)
	return data
}

func TestRoomCover(t *testing.T) {
	h := newHarness(t)
	host := h.tokenFor(t, "host6")
	room := h.createRoom(t, host, map[string]any{"name": "有封面"})
	no, _ := room["no"].(string)

	// 非 WebP 直接拒
	rec, _ := h.sendRaw(t, http.MethodPut, "/v1/rooms/"+no+"/cover",
		[]byte("not an image at all"), "image/webp", host)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("非 WebP 应当 400，实际 %d", rec.Code)
	}
	// 超过 512 也拒
	rec, _ = h.sendRaw(t, http.MethodPut, "/v1/rooms/"+no+"/cover",
		webpHeader(1024, 256), "image/webp", host)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("超大尺寸应当 400，实际 %d", rec.Code)
	}

	rec, body := h.sendRaw(t, http.MethodPut, "/v1/rooms/"+no+"/cover",
		webpHeader(256, 256), "image/webp", host)
	if rec.Code != http.StatusOK {
		t.Fatalf("上传封面失败 %d：%s", rec.Code, rec.Body.String())
	}
	if body["cover"] == "" {
		t.Fatal("应当返回封面地址")
	}
	// 房间详情里能看到封面
	_, detail := h.do(t, http.MethodGet, "/v1/rooms/"+no, nil, host)
	if cover, _ := detail["cover"].(string); cover == "" {
		t.Fatal("详情应当带封面地址")
	}
	// 取图不需要登录，且必须带跨域头（前端用 <img> 直连）
	rec, _ = h.sendRaw(t, http.MethodGet, "/v1/rooms/"+no+"/cover", nil, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("取封面失败 %d", rec.Code)
	}
	if rec.Header().Get("Content-Type") != "image/webp" {
		t.Fatalf("Content-Type 不对：%s", rec.Header().Get("Content-Type"))
	}
	if rec.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatal("封面必须允许跨域读取")
	}
}

// hostTicket 是房主开房用的组网身份：只有房主拿得到，且和 /join 下发的密钥一致。
func TestRoomHostTicket(t *testing.T) {
	h := newHarness(t)
	host := h.tokenFor(t, "host7")
	other := h.tokenFor(t, "other7")
	guest := h.tokenFor(t, "guest7")
	room := h.createRoom(t, host, map[string]any{
		"name": "房主票据", "private": true, "password": "8888",
	})
	no, _ := room["no"].(string)

	if rec, _ := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/host", nil, other); rec.Code != http.StatusNotFound {
		t.Fatalf("非房主取开房身份应当 404，实际 %d", rec.Code)
	}
	rec, ticket := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/host", nil, host)
	if rec.Code != http.StatusOK {
		t.Fatalf("房主取开房身份失败 %d：%s", rec.Code, rec.Body.String())
	}
	if name, _ := ticket["netName"].(string); name[:4] != "xcl-" {
		t.Fatalf("网络名不对：%q", name)
	}
	// 离线也能取（开房不需要房间先在线）
	_, _ = h.do(t, http.MethodPost, "/v1/rooms/"+no+"/session", sessionBody("s1", 1000), host)
	_, joined := h.do(t, http.MethodPost, "/v1/rooms/"+no+"/join",
		map[string]any{"password": "8888"}, guest)
	if ticket["netSecret"] != joined["netSecret"] {
		t.Fatal("开房身份与加入票据的密钥必须是同一个（否则组不到一张网）")
	}
}

// 大厅搜索与分页。
func TestRoomSearchAndPaging(t *testing.T) {
	h := newHarness(t)
	tok := h.tokenFor(t, "search1")
	for _, name := range []string{"苹果屋", "香蕉屋", "苹果园"} {
		h.createRoom(t, tok, map[string]any{"name": name})
	}

	_, page := h.do(t, http.MethodGet, "/v1/rooms?q="+url.QueryEscape("苹果"), nil, tok)
	if page["total"].(float64) != 2 {
		t.Fatalf("按房名搜索应当命中 2 个，实际 %v", page["total"])
	}
	items, _ := page["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("命中条数不对：%d", len(items))
	}
	// 第二页是空的（默认每页 20）
	_, second := h.do(t, http.MethodGet, "/v1/rooms?page=2", nil, tok)
	if second["total"].(float64) != 3 {
		t.Fatalf("总数不该受分页影响：%v", second["total"])
	}
	empty, _ := second["items"].([]any)
	if len(empty) != 0 {
		t.Fatalf("第二页应当为空，实际 %d", len(empty))
	}

	// 房号也要能搜：好友之间报的是一串数字，不是房名
	numbered := h.createRoom(t, tok, map[string]any{"name": "数字房"})
	no, _ := numbered["no"].(string)
	_, byNo := h.do(t, http.MethodGet, "/v1/rooms?q="+url.QueryEscape(no), nil, tok)
	if byNo["total"].(float64) != 1 {
		t.Fatalf("按房号搜索应当命中 1 个，实际 %v", byNo["total"])
	}
	// 只给房号的后几位也能找到
	_, byTail := h.do(t, http.MethodGet, "/v1/rooms?q="+url.QueryEscape(no[len(no)-3:]), nil, tok)
	if byTail["total"].(float64) < 1 {
		t.Fatalf("按房号片段搜索应当至少命中 1 个，实际 %v", byTail["total"])
	}
}

// 删房要连带删封面。
func TestRoomDeleteRemovesCover(t *testing.T) {
	h := newHarness(t)
	tok := h.tokenFor(t, "cover7")
	room := h.createRoom(t, tok, map[string]any{"name": "带图"})
	no, _ := room["no"].(string)
	if rec, _ := h.sendRaw(t, http.MethodPut, "/v1/rooms/"+no+"/cover",
		webpHeader(128, 128), "image/webp", tok); rec.Code != http.StatusOK {
		t.Fatalf("上传封面失败 %d", rec.Code)
	}
	if rec, _ := h.sendRaw(t, http.MethodGet, "/v1/rooms/"+no+"/cover", nil, "", ""); rec.Code != http.StatusOK {
		t.Fatalf("封面读不到：%d", rec.Code)
	}
	if rec, _ := h.do(t, http.MethodDelete, "/v1/rooms/"+no, nil, tok); rec.Code != http.StatusNoContent {
		t.Fatalf("删房失败 %d", rec.Code)
	}
	if rec, _ := h.sendRaw(t, http.MethodGet, "/v1/rooms/"+no+"/cover", nil, "", ""); rec.Code != http.StatusNotFound {
		t.Fatalf("删房后封面应当 404，实际 %d", rec.Code)
	}
}

// 旧进程关房不能关掉新会话。
func TestRoomSessionEndScopedToSession(t *testing.T) {
	h := newHarness(t)
	host := h.tokenFor(t, "host8")
	room := h.createRoom(t, host, map[string]any{"name": "会话作用域"})
	no, _ := room["no"].(string)

	_, _ = h.do(t, http.MethodPost, "/v1/rooms/"+no+"/session", sessionBody("s2", 2000), host)
	// 拿一个过期的 sessionId 来关：不该生效
	if rec, _ := h.do(t, http.MethodDelete, "/v1/rooms/"+no+"/session?session=s1", nil, host); rec.Code != http.StatusNoContent {
		t.Fatalf("关房接口本身应当成功返回，实际 %d", rec.Code)
	}
	_, detail := h.do(t, http.MethodGet, "/v1/rooms/"+no, nil, host)
	if detail["online"] != true {
		t.Fatal("旧会话的关房请求不该把新会话关掉")
	}
	// 用当前 sessionId 关才生效
	_, _ = h.do(t, http.MethodDelete, "/v1/rooms/"+no+"/session?session=s2", nil, host)
	_, detail = h.do(t, http.MethodGet, "/v1/rooms/"+no, nil, host)
	if detail["online"] != false {
		t.Fatal("当前会话关房后应当离线")
	}
}

// 6 位房号必须防枚举：同一来源连续尝试会被限速。
func TestRoomJoinRateLimited(t *testing.T) {
	h := newHarness(t)
	guest := h.tokenFor(t, "brute1")
	sawLimited := false
	for i := 0; i < 20; i++ {
		rec, _ := h.do(t, http.MethodPost, "/v1/rooms/100001/join", nil, guest)
		if rec.Code == http.StatusTooManyRequests {
			sawLimited = true
			break
		}
	}
	if !sawLimited {
		t.Fatal("连续加入尝试应当被限速")
	}
}

// 长轮询：有变化立刻叫醒，没变化就挂着。
func TestRoomWaitWakesOnChange(t *testing.T) {
	h := newHarness(t)
	tok := h.tokenFor(t, "watch1")
	room := h.createRoom(t, tok, map[string]any{"name": "等待室"})
	no, _ := room["no"].(string)
	rev := int64(room["revision"].(float64))
	if rev == 0 {
		t.Fatal("新建房间应当有非零 revision")
	}

	// 带旧 revision 去等，同时在旁边改名：应当立刻返回新内容
	got := make(chan map[string]any, 1)
	go func() {
		_, body := h.do(t, http.MethodGet,
			"/v1/rooms/"+no+"/wait?rev="+strconv.FormatInt(rev, 10), nil, tok)
		got <- body
	}()
	time.Sleep(120 * time.Millisecond)
	if rec, _ := h.do(t, http.MethodPatch, "/v1/rooms/"+no,
		map[string]any{"name": "改名了"}, tok); rec.Code != http.StatusOK {
		t.Fatalf("改名失败 %d", rec.Code)
	}
	select {
	case body := <-got:
		if body["name"] != "改名了" {
			t.Fatalf("应当拿到改名后的房间：%+v", body)
		}
		if body["revision"].(float64) <= float64(rev) {
			t.Fatalf("revision 应当增长：%v → %v", rev, body["revision"])
		}
	case <-time.After(5 * time.Second):
		t.Fatal("长轮询没有被叫醒")
	}

	// 带最新 revision 去等：应当直接返回当前值（不会挂 25 秒）
	start := time.Now()
	rec, latest := h.do(t, http.MethodGet, "/v1/rooms/"+no+"/wait?rev=0", nil, tok)
	if rec.Code != http.StatusOK || latest["name"] != "改名了" {
		t.Fatalf("旧游标应当立刻返回：%d %+v", rec.Code, latest)
	}
	if time.Since(start) > 3*time.Second {
		t.Fatal("revision 不一致时不该挂起")
	}
}

func TestRoomValidation(t *testing.T) {
	h := newHarness(t)
	tok := h.tokenFor(t, "valid1")

	cases := []map[string]any{
		{"name": ""},
		{"name": "这个房间名字实在是太长了根本放不下二十四个字以上的内容"},
		{"name": "人数", "maxPlayers": 99},
		{"name": "密码", "private": true, "password": "1"},
	}
	for _, body := range cases {
		rec, _ := h.do(t, http.MethodPost, "/v1/rooms", body, tok)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%v 应当 400，实际 %d", body, rec.Code)
		}
	}

	// 未登录不许建房
	rec, _ := h.do(t, http.MethodPost, "/v1/rooms", map[string]any{"name": "匿名"}, "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("未登录建房应当 401，实际 %d", rec.Code)
	}
	// 房号格式不对（含路径穿越）直接 404
	rec, _ = h.do(t, http.MethodGet, "/v1/rooms/..%2F..%2Fetc", nil, tok)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("非法房号应当 404，实际 %d", rec.Code)
	}
}
