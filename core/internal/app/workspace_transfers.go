package app

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

// Paths and byte descriptors come only from the owner's private bridge, never the browser.
type workspaceFile struct {
	File     string
	Path     string
	Inode    string
	Modified int64
	Changed  int64
	Bytes    int64
	SHA256   string
	Mime     string
	Data     []byte
}
type uploadSlot struct {
	UploadID string `json:"upload_id"`
	File     string
	Path     string
	Bytes    int64
}

func (a *App) fileTransfer(w http.ResponseWriter, r *http.Request, route string) {
	if !memoryUIRequest(r) || a.Legacy == nil || a.retiring.Load() {
		response(w, 403, map[string]string{"error": "请从工作台原记录取用文件。"})
		return
	}
	if route == "/api/v1/workspace-upload" {
		if r.Method != http.MethodPost || r.ContentLength < 1 || r.Header.Get("Content-Type") != "application/octet-stream" {
			response(w, 400, map[string]string{"error": "请选择有明确大小的非空文件。"})
			return
		}
		a.receiveFile(w, r)
		return
	}
	ref, ok := transferReference(r)
	if !ok {
		response(w, 400, map[string]string{"error": "请从原记录重新选择文件。"})
		return
	}
	h := w.Header()
	h.Set("Cache-Control", "private, no-store")
	h.Set("X-Content-Type-Options", "nosniff")
	h.Set("Referrer-Policy", "no-referrer")
	h.Set("Cross-Origin-Resource-Policy", "same-origin")
	h.Set("Content-Security-Policy", "sandbox; default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'")
	if route == "/api/v1/workspace-file-pack" {
		var pack struct{ Files []workspaceFile }
		if err := a.Legacy.Call(r.Context(), "legacy.workspace-files", map[string]any{"action": "pack", "ref": ref}, &pack); err != nil {
			failed(w, err)
			return
		}
		sendWorkspaceZip(w, r, pack.Files)
		return
	}
	var file workspaceFile
	if err := a.Legacy.Call(r.Context(), "legacy.workspace-files", map[string]any{"action": "read", "ref": ref}, &file); err != nil {
		failed(w, err)
		return
	}
	reader, closeFile, err := file.open()
	if err != nil {
		failed(w, err)
		return
	}
	defer closeFile()
	if r.Method == http.MethodPost {
		sendWorkspaceContents(w, reader, file)
		return
	}
	if file.Mime == "" {
		file.Mime = "application/octet-stream"
	}
	h.Set("Content-Type", file.Mime)
	h.Set("ETag", "\""+file.SHA256+"\"")
	disposition := "inline"
	if r.URL.Query().Get("download") == "1" || file.Mime == "application/octet-stream" {
		disposition = "attachment"
	}
	h.Set("Content-Disposition", mime.FormatMediaType(disposition, map[string]string{"filename": path.Base(file.File)}))
	http.ServeContent(w, r, file.File, time.Time{}, reader)
}

// A browser download uses GET. A user-selected destination consumes a stream
// within the app, without announcing a second download to the browser.
func transferReference(r *http.Request) (map[string]string, bool) {
	const maxRef = 8192
	var raw []byte
	switch r.Method {
	case http.MethodGet:
		raw = []byte(r.URL.Query().Get("ref"))
	case http.MethodPost:
		if r.Header.Get("Content-Type") != "application/json" || r.URL.RawQuery != "" {
			return nil, false
		}
		var err error
		raw, err = io.ReadAll(io.LimitReader(r.Body, maxRef+1))
		if err != nil {
			return nil, false
		}
	default:
		return nil, false
	}
	var ref map[string]string
	valid := len(raw) <= maxRef && json.Unmarshal(raw, &ref) == nil && ref["source"] != ""
	return ref, valid
}

func sendWorkspaceContents(w http.ResponseWriter, reader io.Reader, file workspaceFile) {
	if file.Bytes < 0 {
		failed(w, errors.New("文件大小无效。"))
		return
	}
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Length", strconv.FormatInt(file.Bytes, 10))
	// The receiving stream must not commit a changed file. Hold the final
	// block until every byte has been checked against the selected version.
	hash := sha256.New()
	buffer := make([]byte, 256<<10)
	for left := file.Bytes; ; {
		block := buffer[:min(int64(len(buffer)), left)]
		if _, err := io.ReadFull(reader, block); err != nil {
			panic(http.ErrAbortHandler)
		}
		hash.Write(block)
		left -= int64(len(block))
		if left == 0 {
			var extra [1]byte
			if n, err := reader.Read(extra[:]); n != 0 || err != io.EOF || hex.EncodeToString(hash.Sum(nil)) != file.SHA256 {
				panic(http.ErrAbortHandler)
			}
		}
		if _, err := w.Write(block); err != nil || left == 0 {
			return
		}
	}
}

func (a *App) receiveFile(w http.ResponseWriter, r *http.Request) {
	var slot uploadSlot
	if err := a.Legacy.Call(r.Context(), "legacy.workspace-files", map[string]any{
		"action": "begin", "file": r.URL.Query().Get("name"), "bytes": r.ContentLength,
	}, &slot); err != nil {
		failed(w, err)
		return
	}
	finished := false
	defer func() {
		if !finished {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_ = a.Legacy.Call(ctx, "legacy.workspace-files", map[string]any{"action": "cancel", "upload_id": slot.UploadID}, nil)
		}
	}()
	if !filepath.IsAbs(slot.Path) || slot.Bytes != r.ContentLength {
		failed(w, errors.New("暂存位置或文件大小无法核对。"))
		return
	}
	out, err := os.OpenFile(slot.Path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if err != nil {
		failed(w, errors.New("无法创建暂存文件，请检查可用空间。"))
		return
	}
	hash := sha256.New()
	n, err := io.CopyBuffer(io.MultiWriter(out, hash), http.MaxBytesReader(w, r.Body, slot.Bytes), make([]byte, 256<<10))
	closeErr := out.Close()
	if err != nil || n != slot.Bytes || closeErr != nil || r.Context().Err() != nil {
		failed(w, errors.New("文件未完整导入，请检查可用空间并重试。"))
		return
	}
	var receipt map[string]any
	if err := a.Legacy.Call(r.Context(), "legacy.workspace-files", map[string]any{
		"action": "finish", "upload_id": slot.UploadID, "file": slot.File, "bytes": n, "sha256": hex.EncodeToString(hash.Sum(nil)),
	}, &receipt); err != nil {
		failed(w, err)
		return
	}
	finished = true
	response(w, 200, receipt)
}

func (file workspaceFile) open() (io.ReadSeeker, func(), error) {
	invalid := errors.New("原件已变化或无法访问，请从原记录重新核对。")
	if file.Path == "" {
		if int64(len(file.Data)) != file.Bytes {
			return nil, nil, invalid
		}
		return bytes.NewReader(file.Data), func() {}, nil
	}
	before, err := os.Lstat(file.Path)
	if err != nil || !before.Mode().IsRegular() || before.Size() != file.Bytes {
		return nil, nil, invalid
	}
	f, err := os.Open(file.Path)
	if err != nil {
		return nil, nil, invalid
	}
	after, err := f.Stat()
	if err != nil || !os.SameFile(before, after) || after.Size() != file.Bytes || after.ModTime() != before.ModTime() ||
		(file.Inode != "" && (file.Modified != after.ModTime().UnixNano() || !file.matchesHandle(f))) {
		f.Close()
		return nil, nil, invalid
	}
	return f, func() { _ = f.Close() }, nil
}

func writeZipEntry(archive *zip.Writer, file workspaceFile, buffer []byte) error {
	if !filepath.IsLocal(file.File) || strings.Contains(file.File, "\\") || path.Clean(file.File) != file.File {
		return errors.New("打包文件名称无效。")
	}
	src, closeFile, err := file.open()
	if err != nil {
		return err
	}
	defer closeFile()
	entry, err := archive.CreateHeader(&zip.FileHeader{Name: file.File, Method: zip.Store})
	if err != nil {
		return err
	}
	digest := sha256.New()
	n, err := io.CopyBuffer(io.MultiWriter(entry, digest), io.LimitReader(src, file.Bytes+1), buffer)
	if err != nil || n != file.Bytes || hex.EncodeToString(digest.Sum(nil)) != file.SHA256 {
		return errors.New("交付目录中的文件已变化。")
	}
	return nil
}

func sendWorkspaceZip(w http.ResponseWriter, r *http.Request, files []workspaceFile) {
	if len(files) == 0 {
		failed(w, errors.New("没有可打包的文件。"))
		return
	}
	if r.Method == http.MethodPost {
		w.Header().Set("Content-Type", "application/octet-stream")
	} else {
		w.Header().Set("Content-Type", "application/zip")
		w.Header().Set("Content-Disposition", mime.FormatMediaType("attachment", map[string]string{"filename": "工作目录.zip"}))
	}
	writer := zip.NewWriter(w)
	buffer := make([]byte, 256<<10)
	for _, file := range files {
		if r.Context().Err() != nil || writeZipEntry(writer, file, buffer) != nil {
			// Stop the download. Closing a partial archive would make it look complete.
			panic(http.ErrAbortHandler)
		}
	}
	if writer.Close() != nil {
		panic(http.ErrAbortHandler)
	}
}
