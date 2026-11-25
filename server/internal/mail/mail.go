// Package mail 发验证码邮件。
//
// 只有一件事：把 6 位验证码按用途（注册 / 重置密码）发到玩家邮箱。
// 走 Resend 的 HTTP 接口，不引 SMTP —— 少一套连接状态、少一类超时。
//
// 没配置密钥时 Enabled() 为假，调用方据此直接拒绝发信：宁可让注册失败，
// 也不要「验证码没发出去却告诉玩家已发送」。
package mail

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/http"
	"strings"
	"time"
)

// Purpose 决定邮件文案，必须和验证码表里的用途字符串一致。
type Purpose string

const (
	PurposeRegister Purpose = "register"
	PurposeReset    Purpose = "reset"
)

// 默认发信端点。测试里可以指到本地假服务，避免真发信。
const defaultEndpoint = "https://api.resend.com/emails"

// Sender 是发信器。零值不可用，用 New 构造。
type Sender struct {
	apiKey   string
	from     string
	site     string
	endpoint string
	client   *http.Client
}

// New 构造发信器。apiKey / from 任一为空都视为「没配置」。
func New(apiKey, from, site string) *Sender {
	return NewWithEndpoint(apiKey, from, site, "")
}

// NewWithEndpoint 指定发信端点（测试用；生产留空走 Resend 官方地址）。
func NewWithEndpoint(apiKey, from, site, endpoint string) *Sender {
	site = strings.TrimSpace(site)
	if site == "" {
		site = "XCL"
	}
	endpoint = strings.TrimSpace(endpoint)
	if endpoint == "" {
		endpoint = defaultEndpoint
	}
	return &Sender{
		apiKey:   strings.TrimSpace(apiKey),
		from:     strings.TrimSpace(from),
		site:     site,
		endpoint: endpoint,
		// 发信不该把注册接口拖住：Resend 正常 200~500ms，10 秒已经过分宽裕
		client: &http.Client{Timeout: 10 * time.Second},
	}
}

// Enabled 表示配置齐全，可以发信。
func (s *Sender) Enabled() bool {
	return s != nil && s.apiKey != "" && s.from != ""
}

// SendCode 发送一封验证码邮件，返回 Resend 的邮件 id（排障时要拿它去查投递）。
func (s *Sender) SendCode(to, code string, purpose Purpose) (string, error) {
	if !s.Enabled() {
		return "", errors.New("邮件服务未配置")
	}
	subject := fmt.Sprintf("【%s】%s验证码", s.site, purposeLabel(purpose))
	body, err := json.Marshal(map[string]any{
		"from":    s.from,
		"to":      to,
		"subject": subject,
		"html":    renderHTML(s.site, code, purpose),
	})
	if err != nil {
		return "", fmt.Errorf("拼装邮件：%w", err)
	}
	req, err := http.NewRequest(http.MethodPost, s.endpoint, bytes.NewReader(body))
	if err != nil {
		return "", fmt.Errorf("拼装邮件请求：%w", err)
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+s.apiKey)

	resp, err := s.client.Do(req)
	if err != nil {
		return "", fmt.Errorf("连接邮件服务失败：%w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return "", fmt.Errorf("邮件服务返回 HTTP %d", resp.StatusCode)
	}
	var out struct {
		ID string `json:"id"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&out)
	return out.ID, nil
}

func purposeLabel(p Purpose) string {
	if p == PurposeReset {
		return "密码重置"
	}
	return "注册"
}

// renderHTML 只写内联样式：邮件客户端不认外部 CSS，也不认 flex/grid。
func renderHTML(site, code string, purpose Purpose) string {
	reset := purpose == PurposeReset
	intro := "欢迎加入，距离开始游戏只差一步。这是你的验证码："
	if reset {
		intro = "我们收到了重置 XCL 账号密码的请求。这是你的验证码："
	}
	return `<!doctype html><html><body style="margin:0;padding:24px 12px;background:#F7F5EF;font-family:'PingFang SC','Microsoft YaHei',Arial,sans-serif;">
  <div style="max-width:480px;margin:0 auto;">
    <div style="background:#C9A227;padding:16px 22px;border-radius:14px 14px 0 0;">
      <span style="color:#3A3009;font-size:17px;font-weight:700;letter-spacing:.5px;">` + html.EscapeString(site) + `</span>
    </div>
    <div style="background:#FFFFFF;border:1px solid #E6E1D3;border-top:none;border-radius:0 0 14px 14px;padding:22px;">
      <p style="margin:0 0 8px;font-size:15px;color:#2B2513;">亲爱的玩家：</p>
      <p style="margin:0;font-size:14px;line-height:1.7;color:#5A5443;">` + intro + `</p>
      <div style="margin:16px 0;padding:16px;text-align:center;background:#FCF2CB;border-radius:10px;">
        <span style="font-size:30px;font-weight:800;letter-spacing:8px;color:#3A3009;">` + html.EscapeString(code) + `</span>
      </div>
      <p style="margin:0;font-size:13px;color:#5A5443;">10 分钟内有效，只能用一次。请不要把这封邮件转给任何人。</p>
      <p style="margin:10px 0 0;font-size:12.5px;color:#8C876F;">如果不是你本人在操作，忽略这封邮件就行，账号不会有任何变化。</p>
    </div>
    <div style="padding:14px 22px;font-size:12px;line-height:1.7;color:#8C876F;">
      这封邮件由 XCL 自动发送，请勿直接回复。<br/>遇到问题可以到群里找管理员。
    </div>
  </div>
</body></html>`
}
