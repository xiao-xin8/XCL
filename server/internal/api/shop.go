// 兑换中心的下半段：发货到服务器、可用服务器列表、改名卡改名。
//
// 顺序与官网完全一致（追平旧逻辑）：
//
//	改名：校验角色 → 校验名字 → 校验改名卡 → 先改名 → 再销卡 → 作废会话 + 入队踢人
//	发货：校验物品归属/类型 → 校验服务器可接收 → 标记已用 + 入队 grant_item（一个事务）
package api

import (
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/xin-craft/xcl-server/internal/store"
)

var nameShape = regexp.MustCompile(`^[A-Za-z0-9_]{3,16}$`)

// handleDeliveryServers 处理 GET /v1/points/delivery-servers。
func (s *Server) handleDeliveryServers(w http.ResponseWriter, r *http.Request) {
	if _, _, ok := s.current(w, r); !ok {
		return
	}
	list, err := s.db.DeliveryServers()
	if err != nil {
		s.log.Error("查可发货服务器失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	out := make([]map[string]any, 0, len(list))
	for _, srv := range list {
		out = append(out, map[string]any{"id": srv.ServerID, "name": srv.Name})
	}
	s.writeJSON(w, http.StatusOK, map[string]any{"servers": out})
}

// handleSendItem 处理 POST /v1/points/send-item {itemId, serverId}。
func (s *Server) handleSendItem(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	var req struct {
		ItemID   string `json:"itemId"`
		ServerID string `json:"serverId"`
	}
	if !s.decode(w, r, &req) {
		return
	}
	if req.ItemID == "" || req.ServerID == "" {
		s.writeError(w, http.StatusBadRequest, "bad_request", "参数不完整")
		return
	}

	srv, err := s.db.ServerByID(req.ServerID)
	if err != nil || !srv.UseSiteAuth {
		s.writeError(w, http.StatusBadRequest, "bad_request", "该服务器无法接收物品（未使用本站鉴权）")
		return
	}

	it, err := s.db.ItemByID(user.ID, req.ItemID)
	if errors.Is(err, store.ErrNotFound) {
		s.writeError(w, http.StatusBadRequest, "bad_request", "物品不存在或已使用")
		return
	}
	if err != nil {
		s.log.Error("读道具失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if it.UsedAt != 0 {
		s.writeError(w, http.StatusBadRequest, "bad_request", "物品不存在或已使用")
		return
	}
	if it.ItemType != "item" {
		s.writeError(w, http.StatusBadRequest, "bad_request", "该物品不是游戏物品，请在对应入口使用")
		return
	}

	// 组装给插件的 payload：官网按 count 存，插件统一读 amount
	payload := map[string]any{}
	if it.Payload != "" {
		_ = json.Unmarshal([]byte(it.Payload), &payload)
	}
	if v, ok := payload["count"]; ok {
		payload["amount"] = v
	}
	raw, _ := json.Marshal(payload)
	payloadStr := string(raw)

	now := time.Now()
	serverID := req.ServerID
	refID, err := s.db.EnqueueCommand(&serverID, user.UUID, "grant_item", &payloadStr, now)
	if err != nil {
		s.log.Error("入队发货指令失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	marked, err := s.db.MarkItemUsed(it.ID, refID, serverID, now)
	if err != nil {
		s.log.Error("标记物品已用失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}
	if !marked {
		// 并发：别人先发了，把刚入队的指令置失败，避免重复发货
		_ = s.db.AckCommand(refID, false, 0, now)
		s.writeError(w, http.StatusBadRequest, "bad_request", "物品不存在或已使用")
		return
	}

	s.log.Info("发货入队", "user", user.Username, "item", it.Item, "server", serverID)
	s.writeJSON(w, http.StatusOK, map[string]any{
		"message": "已提交，玩家上线后自动发放", "refId": refID,
	})
}

// handleRename 处理 POST /v1/points/rename {profileId, newName}。
func (s *Server) handleRename(w http.ResponseWriter, r *http.Request) {
	_, user, ok := s.current(w, r)
	if !ok {
		return
	}
	var req struct {
		ProfileID string `json:"profileId"`
		NewName   string `json:"newName"`
	}
	if !s.decode(w, r, &req) {
		return
	}
	profileID := strings.ReplaceAll(strings.ToLower(req.ProfileID), "-", "")
	newName := strings.TrimSpace(req.NewName)
	if profileID == "" || newName == "" {
		s.writeError(w, http.StatusBadRequest, "bad_request", "参数不完整")
		return
	}
	if !nameShape.MatchString(newName) {
		s.writeError(w, http.StatusBadRequest, "bad_request", "名字需为 3-16 位字母、数字或下划线")
		return
	}
	// 单角色模型：角色就是账号
	if profileID != user.UUID {
		s.writeError(w, http.StatusNotFound, "not_found", "角色不存在")
		return
	}
	if user.Username == newName {
		s.writeError(w, http.StatusBadRequest, "bad_request", "新名字与当前名字相同")
		return
	}
	if _, _, err := s.db.UserByName(newName); err == nil {
		s.writeError(w, http.StatusConflict, "name_taken", "该名字已被占用")
		return
	} else if !errors.Is(err, store.ErrNotFound) {
		s.log.Error("查名字失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	cardID, err := s.db.FirstUnusedItem(user.ID, "rename_card")
	if errors.Is(err, store.ErrNotFound) {
		s.writeError(w, http.StatusBadRequest, "no_card", "没有可用的改名卡，请先到兑换中心兑换")
		return
	}
	if err != nil {
		s.log.Error("查改名卡失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "服务暂时不可用")
		return
	}

	// 先改名（账号服务是权威），成功后再销卡 —— 和官网一致：改失败不扣卡
	if err := s.db.RenameUser(user.ID, newName); err != nil {
		if errors.Is(err, store.ErrUsernameTaken) {
			s.writeError(w, http.StatusConflict, "name_taken", "该名字已被占用")
			return
		}
		s.log.Error("改名失败", "err", err)
		s.writeError(w, http.StatusInternalServerError, "server_error", "改名失败，请稍后重试")
		return
	}
	used, err := s.db.MarkItemUsed(cardID, "", "", time.Now())
	if err != nil || !used {
		s.log.Warn("销卡失败（名字已改）", "err", err, "card", cardID)
	}

	// 名字变了：全端会话作废，并请各服把旧会话踢下线
	_ = s.db.RevokeUserSessions(user.ID)
	reason := `{"reason":"你的账号已改名，请使用新名字重新登录服务器。"}`
	if _, err := s.db.EnqueueCommand(nil, user.UUID, "kick", &reason, time.Now()); err != nil {
		s.log.Warn("入队踢人指令失败", "err", err)
	}

	s.log.Info("改名", "user", user.Username, "new", newName)
	s.writeJSON(w, http.StatusOK, map[string]any{
		"message": "已改名为 " + newName + "，所有登录状态已失效，请重新登录",
		"logout":  true, "profileId": user.UUID, "newName": newName,
	})
}
