package app

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http"
	"net/url"
	"path"
	"strconv"
	"strings"
	"time"
)

// The interactive frame must never see /s/<UI token>/, even in its own URL.
// Give it read access to just the frozen web assets of one reply for this session.
const handoffPrefix = "/handoff-preview/"
const handoffAPI = "/api/v1/workspace-work-handoff"

var handoffTypes = map[string]string{
	".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
	".css": "text/css", ".js": "text/javascript", ".mjs": "text/javascript", ".json": "application/json",
	".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
	".avif": "image/avif", ".gif": "image/gif", ".ico": "image/x-icon", ".svg": "image/svg+xml",
	".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
	".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".mp4": "video/mp4", ".webm": "video/webm",
}

func (a *App) signHandoff(payload string) string {
	h := hmac.New(sha256.New, []byte(a.UIToken))
	h.Write([]byte(handoffPrefix + payload))
	return base64.RawURLEncoding.EncodeToString(h.Sum(nil))
}

func (a *App) addHandoffPage(q url.Values, value any) {
	preview, ok := value.(map[string]any)
	if !ok || a.UIToken == "" || q.Get("mode") != "" || q.Get("sha256") == "" || preview["sha256"] != q.Get("sha256") || preview["file"] != q.Get("file") {
		return
	}
	file := q.Get("file")
	if !strings.HasPrefix(handoffTypes[strings.ToLower(path.Ext(file))], "text/html") {
		return
	}
	scope := url.Values{}
	for _, key := range []string{"chat_id", "channel", "reply_id", "version"} {
		if q.Get(key) == "" {
			return
		}
		scope.Set(key, q.Get(key))
	}
	scope.Set("until", strconv.FormatInt(time.Now().Add(2*time.Hour).Unix(), 10))
	payload := base64.RawURLEncoding.EncodeToString([]byte(scope.Encode()))
	preview["page_path"] = handoffPrefix + payload + "." + a.signHandoff(payload) + "/" + (&url.URL{Path: file}).EscapedPath()
}

func (a *App) handoffScope(ticket string) (url.Values, bool) {
	body, signature, ok := strings.Cut(ticket, ".")
	if !ok || a.UIToken == "" || len(ticket) > 2048 || !equal(a.signHandoff(body), signature) {
		return nil, false
	}
	raw, err := base64.RawURLEncoding.DecodeString(body)
	if err != nil {
		return nil, false
	}
	q, err := url.ParseQuery(string(raw))
	if err != nil {
		return nil, false
	}
	until, err := strconv.ParseInt(q.Get("until"), 10, 64)
	if err != nil || time.Now().Unix() >= until {
		return nil, false
	}
	q.Del("until")
	return q, true
}

func (a *App) serveHandoffPage(w http.ResponseWriter, r *http.Request) {
	ticket, file, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, handoffPrefix), "/")
	mime := handoffTypes[strings.ToLower(path.Ext(file))]
	dest := r.Header.Get("Sec-Fetch-Dest")
	if r.Method != "GET" || dest == "document" || dest == "serviceworker" || mime == "" || path.Clean(file) != file ||
		strings.HasPrefix(file, "/") || strings.HasPrefix(file, "../") || strings.ContainsAny(file, ":\\\x00") ||
		(strings.HasPrefix(mime, "text/html") && dest != "iframe") {
		http.NotFound(w, r)
		return
	}
	q, ok := a.handoffScope(ticket)
	if !ok {
		http.NotFound(w, r)
		return
	}
	q.Set("file", file)
	q.Set("mode", "web")
	status, value, err := a.legacyRequest(r.Context(), "GET", handoffAPI+"?"+q.Encode(), nil)
	object, ok := value.(map[string]any)
	if err != nil || status != 200 || !ok || object["version"] != q.Get("version") || object["file"] != file {
		http.Error(w, "此版本的文件不可用，请重新打开预览。", http.StatusNotFound)
		return
	}
	encoded, ok := object["data"].(string)
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || !ok {
		http.NotFound(w, r)
		return
	}
	scope := a.UIOrigin + handoffPrefix + ticket + "/"
	w.Header().Set("Content-Type", mime)
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Permissions-Policy", "camera=(), microphone=(), geolocation=(), clipboard-read=(), clipboard-write=(), payment=()")
	// The iframe has an opaque origin. Only its own version can supply scripts,
	// styles and data. The workbench's CSP, host bridge and API are not inherited.
	w.Header().Set("Content-Security-Policy", fmt.Sprintf("sandbox allow-scripts; default-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'; worker-src 'none'; script-src 'unsafe-inline' %[1]s; style-src 'unsafe-inline' %[1]s; img-src data: blob: %[1]s; font-src data: %[1]s; media-src blob: %[1]s; connect-src %[1]s", scope))
	if r.Header.Get("Origin") == "null" {
		w.Header().Set("Access-Control-Allow-Origin", "null")
	}
	_, _ = w.Write(raw)
}
