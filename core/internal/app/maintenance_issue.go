package app

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"workdesk/core/internal/storage"
)

const issueRepository = "hanamai0930/Workdesk"
const issueBaseURL = "https://github.com/" + issueRepository + "/issues"

type maintenanceIssue struct {
	State   string `json:"state"`
	Title   string `json:"title"`
	Body    string `json:"body"`
	URL     string `json:"url,omitempty"`
	WebURL  string `json:"web_url,omitempty"`
	Message string `json:"message,omitempty"`
	Owner   string `json:"owner,omitempty"`
	SentAt  int64  `json:"sent_at,omitempty"`
}

func issueMarker(id string) string {
	sum := sha256.Sum256([]byte("workdesk-public-report/1/" + id))
	return fmt.Sprintf("WD-%x", sum[:8])
}

func issueSearchURL(id string) string {
	return issueBaseURL + "?" + url.Values{"q": {"is:issue in:body \"" + issueMarker(id) + "\""}}.Encode()
}

func hasIssueMarker(body, marker string) bool {
	words := strings.FieldsFunc(body, func(r rune) bool {
		return !(r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '-' || r == '_')
	})
	for _, word := range words {
		if word == marker {
			return true
		}
	}
	return false
}

var issueRevision = regexp.MustCompile(`^[a-fA-F0-9]{7,64}$`)

var issueErrorCode = regexp.MustCompile(`(?i)\b(?:EACCES|EPERM|ENOENT|ENOSPC|ETIMEDOUT|ECONNREFUSED|ECONNRESET|SQLITE_BUSY|SQLITE_LOCKED|SQLITE_READONLY|ERR_FILE_NOT_FOUND|ERR_CONNECTION_REFUSED|0x80070005|0x80070002|0x80070070|HTTP (?:400|401|403|404|408|409|413|415|422|429|500|502|503|504))\b`)

func issueDraft(row maintenanceRequest, source string) maintenanceIssue {
	// Only allowlisted descriptions flow automatically into public feedback.
	area := "程序使用"
	for _, pair := range [][2]string{
		{"用量", "用量统计"}, {"计费", "用量统计"}, {"预览", "结果预览"}, {"更新", "程序更新"},
		{"安装", "安装"}, {"讨论", "讨论室"}, {"任务", "任务执行"}, {"聊天", "聊天"},
	} {
		if strings.Contains(row.Request, pair[0]) {
			area = pair[1]
			break
		}
	}
	body := "涉及功能：" + area
	if issueRevision.MatchString(source) {
		body += "\n程序修订：" + source[:min(12, len(source))]
	}
	body += "\n反馈编号：" + issueMarker(row.ID) +
		"\n\n### 复现步骤\n1. （填写使用的入口与操作，可用示例数据）\n\n### 预期结果\n（填写预期看到的结果）\n\n### 实际结果\n（填写界面现象或可公开的报错）"
	codes := map[string]bool{}
	var matches []string
	for _, code := range issueErrorCode.FindAllString(row.Answer+"\n"+row.Request, -1) {
		code = strings.ToUpper(code)
		if !codes[code] {
			codes[code] = true
			matches = append(matches, code)
		}
	}
	if len(matches) > 0 {
		body += "\n记录中的标准错误码：" + strings.Join(matches, "、")
	}
	stage := map[string]string{"REPORTED": "已登记问题", "DRAFT": "已准备编辑副本", "REVIEWED": "已检查候选改动",
		"APPLIED": "已在候选副本应用改动", "REVERTED": "已撤销候选副本中的改动"}[row.State]
	body += "\n\n### 已尝试修复\n本机维护结论为未解决。"
	if stage != "" {
		body += "\n最近阶段：" + stage
	}
	if row.Turn > 0 {
		body += fmt.Sprintf("\n维护伙伴已参与 %d 轮。", row.Turn)
	}
	return maintenanceIssue{State: "READY", Title: "Workdesk " + area + "问题", Body: body}
}

func (a *App) readMaintenanceIssue(s *storage.Session, id string) (maintenanceIssue, error) {
	if !uuidPattern.MatchString(id) {
		return maintenanceIssue{}, errors.New("维护请求编号无效")
	}
	var row maintenanceRequest
	ok, err := budgetRow(s, "maintenance_request/1/"+id, &row)
	if err != nil {
		return maintenanceIssue{}, err
	}
	if !ok || row.RequestType == "upgrade" || row.Resolution != "unresolved" {
		return maintenanceIssue{}, errors.New("仅未解决的维护请求可提交 GitHub Issue")
	}
	var issue maintenanceIssue
	ok, err = budgetRow(s, "maintenance_issue/1/"+id, &issue)
	if err != nil {
		return maintenanceIssue{}, err
	}
	if !ok {
		if err := populateMaintenanceTask(s, &row); err != nil {
			return maintenanceIssue{}, err
		}
		return issueDraft(row, a.Source), nil
	}
	if issue.State == "SENDING" && (issue.Owner != a.Process || time.Now().Unix()-issue.SentAt > 90) {
		issue.State, issue.Message = "UNKNOWN", "上次提交已中断，请按反馈编号在 GitHub 核对结果。"
	}
	issue.Owner = ""
	return issue, nil
}

func (a *App) maintenanceIssueView(id string) (maintenanceIssue, error) {
	s, err := a.DB.OpenSession(false)
	if err != nil {
		return maintenanceIssue{}, err
	}
	defer s.Rollback()
	return a.readMaintenanceIssue(s, id)
}

func validIssueText(text string, limit int, multiline bool) bool {
	return text != "" && utf8.RuneCountInString(text) <= limit && strings.IndexFunc(text, func(r rune) bool {
		return unicode.IsControl(r) && !(multiline && (r == '\n' || r == '\t'))
	}) < 0
}

// Reserve one public submission per repair in durable storage before starting
// the external request. Closing the page or losing the receipt cannot resend it.
func (a *App) reserveMaintenanceIssue(p map[string]any) (maintenanceIssue, bool, error) {
	id := str(p["request_id"])
	confirmed, _ := p["confirm_public"].(bool)
	if !confirmed {
		return maintenanceIssue{}, false, errors.New("请预览并确认公开的标题和内容")
	}
	var issue maintenanceIssue
	start := false
	err := a.write(func(s *storage.Session) error {
		var err error
		issue, err = a.readMaintenanceIssue(s, id)
		if err != nil || issue.State != "READY" {
			return err
		}
		title := strings.TrimSpace(str(p["title"]))
		body := strings.TrimSpace(strings.ReplaceAll(str(p["body"]), "\r\n", "\n"))
		if !validIssueText(title, 160, false) || !validIssueText(body, 4000, true) || !hasIssueMarker(body, issueMarker(id)) {
			return errors.New("请填写公开标题（最多 160 字）与内容（最多 4000 字），并保留原反馈编号")
		}
		issue = maintenanceIssue{State: "SENDING", Title: title, Body: body, Owner: a.Process, SentAt: time.Now().Unix(),
			URL: issueSearchURL(id), Message: "正在使用本机 GitHub 账号提交…"}
		start = true
		return putBudgetRow(s, "maintenance_issue/1/"+id, issue)
	})
	issue.Owner = ""
	return issue, start && err == nil, err
}

func (a *App) submitMaintenanceIssue(_ context.Context, p map[string]any) (maintenanceIssue, error) {
	if check, _ := p["check_receipt"].(bool); check {
		return a.checkMaintenanceIssue(str(p["request_id"]), findPublicMaintenanceIssue)
	}
	issue, start, err := a.reserveMaintenanceIssue(p)
	if start {
		id := str(p["request_id"])
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
			defer cancel()
			a.finishMaintenanceIssue(id, issue, sendMaintenanceIssue(ctx, issue))
		}()
	}
	return issue, err
}

type issueOutcome struct {
	number int
	web    bool // No remote create was sent, or GitHub explicitly rejected it.
}

func (a *App) finishMaintenanceIssue(id string, issue maintenanceIssue, outcome issueOutcome) error {
	switch {
	case outcome.number > 0:
		issue.State, issue.URL, issue.Message = "SUBMITTED", issueBaseURL+"/"+strconv.Itoa(outcome.number), "GitHub 已收到反馈。"
	case outcome.web:
		issue.State = "WEB"
		issue.WebURL = issueBaseURL + "/new?" + url.Values{"title": {issue.Title}, "body": {issue.Body}}.Encode()
		issue.Message = "请在 GitHub 网页用自己的账号确认提交。"
		if len(issue.WebURL) > 7000 {
			issue.WebURL = issueBaseURL + "/new"
			issue.Message = "反馈内容较长，请复制预览中的标题和正文，在 GitHub 网页提交。"
		}
	default:
		issue.State, issue.Message = "UNKNOWN", "尚未取得 GitHub 提交回执，请按反馈编号查看已有 Issue。"
	}
	return a.saveMaintenanceIssueReceipt(id, issue)
}

func (a *App) saveMaintenanceIssueReceipt(id string, issue maintenanceIssue) error {
	issue.Owner = ""
	return a.write(func(s *storage.Session) error {
		var current maintenanceIssue
		ok, err := budgetRow(s, "maintenance_issue/1/"+id, &current)
		if err != nil || !ok || current.State != "SENDING" || current.Owner != a.Process || current.SentAt != issue.SentAt {
			return err
		}
		return putBudgetRow(s, "maintenance_issue/1/"+id, issue)
	})
}

// Reconciliation never creates an issue. Only the opaque public identifier leaves this machine.
func (a *App) checkMaintenanceIssue(id string, lookup func(context.Context, string) (int, error)) (maintenanceIssue, error) {
	var issue maintenanceIssue
	previous := ""
	err := a.write(func(s *storage.Session) error {
		var err error
		issue, err = a.readMaintenanceIssue(s, id)
		if err != nil || (issue.State != "UNKNOWN" && issue.State != "WEB") {
			return err
		}
		previous = issue.State
		issue.State, issue.Message = "SENDING", "正在按反馈编号核对 GitHub 回执…"
		issue.Owner, issue.SentAt = a.Process, time.Now().Unix()
		return putBudgetRow(s, "maintenance_issue/1/"+id, issue)
	})
	issue.Owner = ""
	if err == nil && previous != "" {
		go func(probe maintenanceIssue) {
			ctx, cancel := context.WithTimeout(context.Background(), 12*time.Second)
			defer cancel()
			number, err := lookup(ctx, id)
			if number > 0 {
				probe.WebURL = ""
				a.finishMaintenanceIssue(id, probe, issueOutcome{number: number})
				return
			}
			probe.State = previous
			probe.Message = "暂未找到唯一匹配的 Issue。可以稍后核对，或在 GitHub 按反馈编号查看。"
			if err != nil {
				probe.Message = "GitHub 查询暂不可用，请稍后核对，或打开网页查看。"
			}
			a.saveMaintenanceIssueReceipt(id, probe)
		}(issue)
	}
	return issue, err
}

func findPublicMaintenanceIssue(ctx context.Context, id string) (int, error) {
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	return findMaintenanceIssue(ctx, client, id)
}

func findMaintenanceIssue(ctx context.Context, client *http.Client, id string) (int, error) {
	marker := issueMarker(id)
	params := url.Values{"q": {"repo:" + issueRepository + " is:issue in:body \"" + marker + "\""}, "per_page": {"10"}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://api.github.com/search/issues?"+params.Encode(), nil)
	if err != nil {
		return 0, err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "Workdesk-maintenance")
	res, err := client.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return 0, fmt.Errorf("GitHub HTTP %d", res.StatusCode)
	}
	var page struct {
		Total      int  `json:"total_count"`
		Incomplete bool `json:"incomplete_results"`
		Items      []struct {
			Number     int
			Body       string
			Repository string `json:"repository_url"`
		} `json:"items"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 2<<20)).Decode(&page); err != nil {
		return 0, err
	}
	if page.Incomplete || page.Total != len(page.Items) {
		return 0, nil
	}
	number := 0
	for _, item := range page.Items {
		if item.Number > 0 && strings.EqualFold(item.Repository, "https://api.github.com/repos/"+issueRepository) && hasIssueMarker(item.Body, marker) {
			if number != 0 {
				return 0, nil
			}
			number = item.Number
		}
	}
	return number, nil
}

// The public reporter uses the person's regular GitHub CLI configuration.
// Workdesk release/sync credentials and token overrides are never inherited.
func issueCLIEnvironment() []string {
	env := []string{"GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "GH_NO_EXTENSION_UPDATE_NOTIFIER=1"}
	for _, name := range []string{"PATH", "SYSTEMROOT", "WINDIR", "COMSPEC", "APPDATA", "LOCALAPPDATA", "USERPROFILE", "HOME",
		"TMP", "TEMP", "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE", "LANG"} {
		if v, ok := os.LookupEnv(name); ok {
			env = append(env, name+"="+v)
		}
	}
	return env
}

var issueClientRejection = regexp.MustCompile(`\(HTTP (400|401|403|404|410|422|429)\)`)

func sendMaintenanceIssue(ctx context.Context, issue maintenanceIssue) issueOutcome {
	gh, err := exec.LookPath("gh")
	if err != nil {
		return issueOutcome{web: true}
	}
	gh, err = filepath.EvalSymlinks(gh)
	if err != nil || !filepath.IsAbs(gh) || strings.Contains(strings.ToLower(filepath.ToSlash(gh)), "/.maintenance/") {
		return issueOutcome{web: true}
	}
	run := func(input io.Reader, args ...string) ([]byte, error) {
		cmd := exec.CommandContext(ctx, gh, args...)
		quietCommand(cmd)
		cmd.Dir = filepath.Dir(gh)
		cmd.Env = issueCLIEnvironment()
		cmd.Stdin = input
		return cmd.Output()
	}
	return submitIssueCLI(issue, run)
}

func submitIssueCLI(issue maintenanceIssue, run func(io.Reader, ...string) ([]byte, error)) issueOutcome {
	if _, err := run(nil, "auth", "status", "--hostname", "github.com", "--active"); err != nil {
		return issueOutcome{web: true}
	}
	payload, _ := json.Marshal(map[string]string{"title": issue.Title, "body": issue.Body})
	output, err := run(strings.NewReader(string(payload)), "api", "--hostname", "github.com", "--method", "POST", "repos/"+issueRepository+"/issues", "--input", "-", "--jq", ".number")
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			return issueOutcome{web: issueClientRejection.Match(exit.Stderr)}
		}
		return issueOutcome{}
	}
	number, _ := strconv.Atoi(strings.TrimSpace(string(output)))
	return issueOutcome{number: number}
}
