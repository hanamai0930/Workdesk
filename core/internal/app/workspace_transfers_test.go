package app

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

func TestWorkspaceFilePackChecksEachEntry(t *testing.T) {
	root := t.TempDir()
	var files []workspaceFile
	for _, name := range []string{"图.svg", "源文件/图.drawio"} {
		content := []byte(name)
		file := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(file), 0700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(file, content, 0600); err != nil {
			t.Fatal(err)
		}
		hash := sha256.Sum256(content)
		files = append(files, workspaceFile{File: name, Path: file, Bytes: int64(len(content)), SHA256: hex.EncodeToString(hash[:])})
	}
	w := httptest.NewRecorder()
	sendWorkspaceZip(w, httptest.NewRequest(http.MethodGet, "/", nil), files)
	z, err := zip.NewReader(bytes.NewReader(w.Body.Bytes()), int64(w.Body.Len()))
	if err != nil || len(z.File) != 2 {
		t.Fatalf("archive: %v", err)
	}
	for _, entry := range z.File {
		r, err := entry.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, err := io.ReadAll(r)
		r.Close()
		if err != nil || string(data) != entry.Name {
			t.Fatalf("entry: %v", err)
		}
	}
	bad := files[0]
	bad.SHA256 = files[1].SHA256
	if writeZipEntry(zip.NewWriter(io.Discard), bad, nil) == nil {
		t.Fatal("accepted changed bytes")
	}
	bad = files[1]
	bad.File = "../outside"
	if writeZipEntry(zip.NewWriter(io.Discard), bad, nil) == nil {
		t.Fatal("accepted unsafe entry")
	}
}

func TestWorkspaceFileFlowRequiresLocalUI(t *testing.T) {
	for _, route := range []string{"/api/v1/workspace-file-pack", "/api/v1/workspace-file-stream", "/api/v1/workspace-upload"} {
		a := &App{}
		req := httptest.NewRequest(http.MethodGet, route+"?ref={}", nil)
		w := httptest.NewRecorder()
		a.api(w, req, route)
		if w.Code != http.StatusForbidden {
			t.Fatalf("viewer route %q: %d", route, w.Code)
		}
	}
}

func TestWorkspaceFileExplicitSave(t *testing.T) {
	request := func(raw []byte) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/api/v1/workspace-file-stream", bytes.NewReader(raw))
		r.Header.Set("Content-Type", "application/json")
		return r
	}
	raw := []byte(`{"source":"project","file":"原件.zip"}`)
	if ref, ok := transferReference(request(raw)); !ok || ref["file"] != "原件.zip" {
		t.Fatal("lost body reference")
	}
	for _, bad := range [][]byte{[]byte("{}"), append(raw, bytes.Repeat([]byte(" "), 8192)...)} {
		if _, ok := transferReference(request(bad)); ok {
			t.Fatal("bad reference")
		}
	}
	content := bytes.Repeat([]byte("1234"), 80000)
	hash := sha256.Sum256(content)
	file := workspaceFile{File: "原件.zip", Bytes: int64(len(content)), SHA256: hex.EncodeToString(hash[:])}
	w := httptest.NewRecorder()
	sendWorkspaceContents(w, bytes.NewReader(content), file)
	if w.Header().Get("Content-Disposition") != "" || !bytes.Equal(w.Body.Bytes(), content) {
		t.Fatal("unexpected save response")
	}
	test := func(t *testing.T, data []byte) {
		w := httptest.NewRecorder()
		defer func() {
			if recover() != http.ErrAbortHandler || w.Body.Len() >= len(content) {
				t.Fatal("changed file could be saved")
			}
		}()
		sendWorkspaceContents(w, bytes.NewReader(data), file)
	}
	test(t, content[:len(content)-1])
	test(t, append(content, 0))
	content[0]++
	test(t, content)
}
