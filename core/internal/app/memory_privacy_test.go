package app

import "testing"

func TestMemoryDirectiveFallback(t *testing.T) {
	for _, text := range []string{
		"这件事只有你和我知道，代号月帆。",
		"代号月帆，不要告诉其他伙伴。",
		"代号月帆，不对外公开。",
		"仅限我们两人可读：代号月帆。",
	} {
		parts, limited := sourceSegments(nil, text, "kimi")
		if !limited || len(parts) != 1 || parts["pair:kimi"] != text {
			t.Fatalf("unexpected pair fallback for %q: %v", text, parts)
		}
		if parts, _ := sourceSegments(nil, text, "group"); len(parts) != 0 {
			t.Fatalf("group cannot claim private source: %v", parts)
		}
	}
	for _, text := range []string{"代号雪原，不要把这段写进记忆。", "不要存到记忆里。", "上一条不准记。"} {
		if parts, limited := sourceSegments(nil, text, "kimi"); !limited || len(parts) != 0 {
			t.Fatalf("forbidden source escaped: %v", parts)
		}
	}
	if _, limited := sourceSegments(nil, "分别记录两份保密协议的页数。", "group"); limited {
		t.Fatal("ordinary discussion of documents should remain available")
	}
}

func TestMemoryDirectiveLegacyBlockAndManualScope(t *testing.T) {
	text := "仅两人可读：\n小白。\n代号月帆。"
	header := map[string]any{"start": 0, "end": 6, "mode": "private"}
	old := map[string]any{"partner_id": "kimi", "spans": []any{header}}
	if parts, limited := sourceSegments(map[string]any{"memory_privacy": old}, text, "kimi"); !limited || len(parts) != 0 {
		t.Fatalf("old partial offset exposed the following lines: %v", parts)
	}
	msg := map[string]any{"memory_privacy": map[string]any{"partner_id": "kimi"}}
	if parts, _ := sourceSegments(msg, "月帆", "kimi"); len(parts) != 1 || parts["pair:kimi"] != "月帆" {
		t.Fatalf("manual scope lost: %v", parts)
	}
	if parts, _ := sourceSegments(msg, "月帆", "claude"); len(parts) != 0 {
		t.Fatalf("wrong recipient: %v", parts)
	}
	if parts, _ := sourceSegments(msg, "不要把这段写进记忆。", "kimi"); len(parts) != 0 {
		t.Fatalf("manual scope cannot override a ban: %v", parts)
	}
}
