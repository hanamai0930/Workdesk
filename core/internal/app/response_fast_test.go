package app

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"testing"
)

func TestReadResponseKeepsEscapingAndBinaryColumns(t *testing.T) {
	rows := wire([][]any{{"a", 1, nil, []byte{0, 255}}, {"b", 2, "", "<>&\u2028\u2029"}})
	if rows[0][3].(map[string]any)["$bytes"] != "AP8=" {
		t.Fatal(rows)
	}
	raw, err := json.Marshal(rows)
	if err != nil {
		t.Fatal(err)
	}
	raw = bytes.ReplaceAll(raw, []byte("\u005cu003c"), []byte("<"))
	for _, body := range []json.RawMessage{nil, raw, json.RawMessage("null")} {
		before, after := httptest.NewRecorder(), httptest.NewRecorder()
		response(before, 207, body)
		response(after, 207, validatedBody(body))
		if before.Code != after.Code || before.Body.String() != after.Body.String() ||
			after.Header().Get("X-Content-Type-Options") != "nosniff" {
			t.Fatal(after.Body)
		}
	}
}
