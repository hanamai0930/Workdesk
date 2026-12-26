package app

import (
	"encoding/json"
	"net/url"
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

func reviewFixture(t *testing.T) *App {
	t.Helper()
	a := memoryFixture(t)
	if e := a.write(func(s *storage.Session) error {
		for _, ddl := range []string{
			"CREATE TABLE tasks(id TEXT PRIMARY KEY,project_id TEXT,title TEXT,spec TEXT,updated REAL)",
			"CREATE TABLE attempts(id TEXT PRIMARY KEY,task_id TEXT,state TEXT,owner TEXT,result TEXT,baseline TEXT,started REAL,stop_requested INTEGER)",
		} {
			if _, e := s.Execute(ddl, nil); e != nil {
				return e
			}
		}
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	return a
}
func reviewed(t *testing.T, a *App, scope string, extra ...string) []memoryRecord {
	t.Helper()
	q := url.Values{"scope": {scope}}
	if scope == "project" {
		q.Set("project_id", memoryTestProject)
	}
	for i := 0; i < len(extra); i += 2 {
		q.Set(extra[i], extra[i+1])
	}
	page, e := a.readProjectMemory("/api/v2/memories", q)
	if e != nil {
		t.Fatal(e)
	}
	b, _ := json.Marshal(page.(map[string]any)["memories"])
	var rows []memoryRecord
	if e = json.Unmarshal(b, &rows); e != nil {
		t.Fatal(e)
	}
	return rows
}
func reviewMessage(t *testing.T, a *App, channel, author, project, text string, at float64, drafts ...memoryDraft) map[string]any {
	t.Helper()
	id, room, turn := ID(), ID(), ID()
	payload, _ := json.Marshal(memoryReview{Items: drafts})
	if e := a.write(func(s *storage.Session) error {
		if e := putMemoryObject(s, "discussion_room", room, map[string]any{"id": room, "project_id": project, "location": map[string]any{"channel": channel, "chat_id": ID()}, "messages": []any{map[string]any{"id": id, "role": "user", "text": text, "at": at, "revision": 1}}}); e != nil {
			return e
		}
		return putMemoryObject(s, "ui_chat_turn", turn, map[string]any{"id": turn, "state": "COMPLETED", "chat_id": room, "workspace_reply": true, "memory_message_id": id, "provider": author, "memory_review_hash": textMemoryHash(string(payload))})
	}); e != nil {
		t.Fatal(e)
	}
	p := map[string]any{"api_turn_id": turn, "review": string(payload)}
	receipt, e := a.memoryCallback("memory.review", p)
	if e != nil {
		t.Fatal(e)
	}
	if _, e = a.memoryCallback("memory.review", map[string]any{"api_turn_id": turn, "review": "{\"items\":[]}"}); e == nil {
		t.Fatal("altered review accepted")
	}
	return receipt.(map[string]any)
}
func TestV21MemoryWorkOnlyIntegratorAdoptsAdvice(t *testing.T) {
	a := reviewFixture(t)
	item := ID()
	run := func(author, unit, answer string, d memoryDraft) string {
		task, attempt := ID(), ID()
		review, _ := json.Marshal(memoryReview{Items: []memoryDraft{d}})
		spec, _ := json.Marshal(map[string]any{"provider": author, "cooperative": map[string]any{"item_id": item, "workspace_collaboration": map[string]any{"item_id": item, "provider": author, "unit_key": unit}}})
		result, _ := json.Marshal(map[string]any{"task_id": task, "attempt_id": attempt, "owner": "worker", "answer": answer, "memory_review_hash": textMemoryHash(string(review))})
		if e := a.write(func(s *storage.Session) error {
			if e := putMemoryObject(s, "workspace_collaboration", "workspace-collaboration:"+item, map[string]any{"item_id": item, "project_id": memoryTestProject, "strategy": "leader", "bindings": []map[string]any{{"provider": "codex"}, {"provider": "claude"}}}); e != nil {
				return e
			}
			if _, e := s.Execute("INSERT INTO tasks VALUES(?,?,?,?,?)", []any{task, memoryTestProject, "定稿", string(spec), now()}); e != nil {
				return e
			}
			_, e := s.Execute("INSERT INTO attempts VALUES(?,?,?,?,?,?,?,0)", []any{attempt, task, "COMPLETED", "worker", string(result), "{}", now()})
			return e
		}); e != nil {
			t.Fatal(e)
		}
		p := map[string]any{"attempt_id": attempt, "review": string(review)}
		for i := 0; i < 2; i++ {
			if _, e := a.memoryCallback("memory.review", p); e != nil {
				t.Fatal(e)
			}
		}
		return attempt
	}
	advice := memoryDraft{Title: "图例核对", Body: "复核发现图例挡住峰值。", Category: "project", Status: "tried"}
	source := run("claude", "review", "图例挡住峰值", advice)
	if len(reviewed(t, a, "project")) != 0 {
		t.Fatal("guest published memory")
	}
	advice.Body = "图例移至图外，已复核通过。"
	advice.Adopt = []string{source}
	advice.Status = "verified"
	run("codex", "deliver", "图例已移至图外，复核通过。", advice)
	result := reviewed(t, a, "project")
	if len(result) != 1 || result[0].Author != "codex" || result[0].Revision != 1 || len(result[0].Sources) != 2 || result[0].Sources[1].ID != source {
		t.Fatalf("delivery %+v", result)
	}
	if e := a.write(func(s *storage.Session) error {
		return putMemoryObject(s, "discussion_room", "receipt", map[string]any{"id": "receipt", "project_id": memoryTestProject, "messages": []any{map[string]any{"id": "return", "role": "assistant", "text": advice.Body, "source": map[string]any{"work_id": item}}}})
	}); e != nil {
		t.Fatal(e)
	}
	if _, e := a.memoryCallback("memory.ingest", map[string]any{"room_id": "receipt", "message_id": "return"}); e != nil {
		t.Fatal(e)
	}
	if len(reviewed(t, a, "project")) != 1 {
		t.Fatal("duplicated delivery")
	}
}

func TestV21MemoryRetentionSuppressionAndTime(t *testing.T) {
	a := reviewFixture(t)
	at := now()
	paper := memoryDraft{Title: "稀疏采样", Body: "你让伙伴读过这篇论文。", Detail: "峰值可能漏采。", Status: "reference", Category: "recent"}
	reviewMessage(t, a, "group", "claude", "", "请读论文", at-8*86400, paper)
	rows := reviewed(t, a, "personal")
	if len(rows) != 1 || !rows[0].Faded || rows[0].Detail != "" {
		t.Fatal(rows)
	}
	paper.Title = "无需跟进"
	paper.Body = "你问过采样率。"
	reviewMessage(t, a, "group", "claude", "", "采样率是什么", at-31*86400, paper)
	paper.Title = "明确待办"
	paper.Status = "pending"
	paper.Body = "你还要选出一个样本。"
	reviewMessage(t, a, "group", "codex", "", "之后选样本", at-31*86400, paper)
	paper.Title = "重要论文"
	paper.Status = "reference"
	paper.Body = "你保留了抽样误差的推导。"
	reviewMessage(t, a, "group", "codex", "", "这篇值得留。", at-60*86400, paper)
	rows = reviewed(t, a, "personal")
	if len(rows) != 3 || !rows[0].Retained || len(reviewed(t, a, "personal", "history", "true")) != 1 {
		t.Fatal(rows)
	}
	paper.Body = "更早的暂定说法。"
	reviewMessage(t, a, "group", "claude", "", "前一次的想法", at-75*86400, paper)
	if reviewed(t, a, "personal")[0].Revision != 1 {
		t.Fatal("old event replaced latest")
	}
	selected := rows[0]
	preview := memoryPrepared(t, a, "memory.delete", map[string]any{"scope": "personal", "id": selected.ID, "revision": 1})
	memoryConfirmed(t, a, preview)
	if e := a.write(func(s *storage.Session) error {
		ref := selected.Sources[0]
		if !blockedMemorySource(s, ref) {
			t.Fatal("suppression lost")
		}
		room, err := memoryJSON(s, "discussion_room", ref.Room)
		if err != nil {
			return err
		}
		o := reviewOrigin{Partner: "codex", Room: ref.Room, Message: ref.ID, RoomData: room, Channel: "group"}
		if _, e := o.source(s, paper, false); e == nil {
			t.Fatal("withdrawal bypassed")
		}
		if _, e := resolveLocalMemorySource(s, "", ref); e != nil {
			t.Fatal("original destroyed", e)
		}
		return nil
	}); e != nil {
		t.Fatal(e)
	}
	if len(reviewed(t, a, "personal")) != 2 {
		t.Fatal("deleted entry returned")
	}
}

func TestV21MemoryRelationsTopicsAndUnansweredQuestion(t *testing.T) {
	a := reviewFixture(t)
	pref := memoryDraft{Category: "preference", Title: "日常进度", Body: "日常进度你想先看阻碍。", Relation: true}
	reviewMessage(t, a, "group", "codex", "", "以后和我说日常进度先讲阻碍。", now(), pref)
	pref.Body = "复盘时你更喜欢听清依据。"
	reviewMessage(t, a, "group", "claude", "", "你复盘时要说明依据。", now(), pref)
	seen := reviewed(t, a, "personal")
	if len(seen) != 2 || seen[0].AppliesTo == seen[1].AppliesTo {
		t.Fatal(seen)
	}
	shared := memoryContextTest(t, a, url.Values{"topic": {"日常进度"}, "partner_id": {"gemini"}})
	if len(shared) != 2 {
		t.Fatal("applicability confused with audience")
	}
	pref.Proposal = true
	pref.Body = "以后验收都先列异常吗？"
	reviewMessage(t, a, "codex", "codex", "", "赶工，只看异常", now(), pref)
	if len(reviewed(t, a, "personal")) != 2 {
		t.Fatal("unanswered preference applied")
	}
	topic := memoryDraft{Category: "topic", Title: "长夜", Body: "你在构思小说《长夜》。"}
	reviewMessage(t, a, "group", "codex", "", "经常聊长夜。", now(), topic)
	if len(reviewed(t, a, "personal")) != 2 {
		t.Fatal("topic started without user")
	}
	reviewMessage(t, a, "group", "codex", "", "请把长夜设为长期话题。", now(), topic)
	topic.TopicID = reviewed(t, a, "personal")[0].ID
	topic.Title = "长夜的结尾"
	topic.Status = "idea" // The two contributors classify their alternatives.
	for name, body := range map[string]string{"claude": "备选结尾是团聚。", "codex": "备选结尾是分别。"} {
		topic.Body = body
		reviewMessage(t, a, "group", name, "", "两个都是备选，没定。", now(), topic)
	}
	rows := reviewed(t, a, "personal")
	if len(rows) != 5 || rows[0].Status != "idea" || rows[1].Status != "idea" || rows[0].Author == rows[1].Author {
		t.Fatal(rows)
	}
}

func TestV21MemoryPrivateAndMissingArtifact(t *testing.T) {
	a := reviewFixture(t)
	private := memoryCmd(t, a, "memory.save", map[string]any{"category": "project", "title": "笔名", "body": "蓝猫", "scope": "project", "project_id": memoryTestProject, "private_partner": "claude", "area": "note"}, memoryUIAccess)
	if len(reviewed(t, a, "project", "shared_only", "1")) != 0 {
		t.Fatal("private list")
	}
	q := url.Values{"project_id": {memoryTestProject}, "topic": {"笔名"}, "pair": {"claude"}, "partner_id": {"claude"}}
	if len(memoryContextTest(t, a, q)) > 0 {
		t.Fatal("query granted access")
	}
	ref := memorySource{Kind: "memory", ID: str(private["memory_id"]), Revision: 1}
	for _, kind := range []string{"project.handoff-create", "memory.observe"} {
		p := map[string]any{"scope": "project", "project_id": memoryTestProject, "sources": []memorySource{ref}, "area": "note", "title": "copy", "body": "copy"}
		if _, e := a.toolCommandMemoryAccess(map[string]any{"id": ID(), "kind": kind, "payload": p}, 0); e == nil {
			t.Fatal(kind)
		}
	}
	var missing memoryRecord
	if e := a.write(func(s *storage.Session) error {
		missing = memoryRecord{ID: "memory:" + ID(), State: "ACTIVE", Project: memoryTestProject, Title: "对照图", Body: "上次复核过图例。", Area: "note", Category: "project", Sources: []memorySource{{Kind: "material", Version: &projectVersion{Kind: "result", Source: "gone", Entry: "final.png", SHA256: strings.Repeat("0", 64)}}}}
		return writeMemory(s, &missing, ID())
	}); e != nil {
		t.Fatal(e)
	}
	ctx, e := a.memoryCallback("memory.context", map[string]any{"project_id": memoryTestProject, "topic": "对照图", "partner_id": "claude"})
	if e != nil {
		t.Fatal(e)
	}
	hits := ctx.(map[string]any)["memories"].([]memoryRecord)
	if len(hits) != 1 || !hits[0].Sources[0].Unavailable || hits[0].Sources[0].Excerpt != "" {
		t.Fatal(hits)
	}
	if len(reviewed(t, a, "project")) != 2 {
		t.Fatal("missing file erased account")
	}
}

func TestV21MemoryLegacyPrivateTranscriptAndWithdrawal(t *testing.T) {
	a := reviewFixture(t)
	if err := a.write(func(s *storage.Session) error {
		chat := map[string]any{"provider": "openai", "title": "旧笔名", "messages": []any{
			map[string]any{"id": "p", "role": "human", "content": "旧笔名只给你看", "attachment_ids": []any{"file"}},
			map[string]any{"id": "r", "role": "assistant", "content": "好的，旧笔名。"},
			map[string]any{"id": "n", "role": "human", "content": "公开交稿日期"},
		}}
		for _, m := range []string{"p", "r", "n"} {
			copies, err := selectedChatCopies(s, chat, map[string]any{"message_ids": []any{m}, "attachment_ids": []any{}})
			if m != "n" && err != errRestricted {
				t.Fatalf("private message or reply passed to Work: %s, %v", m, err)
			}
			if m == "n" && (err != nil || len(copies) != 1 || strings.Contains(string(copies[0].bytes), "笔名") || strings.Contains(str(chat["title"]), "笔名")) {
				t.Fatal("unsafe or missing public part", err)
			}
		}
		if _, err := selectedChatCopies(s, chat, map[string]any{"message_ids": []any{}, "attachment_ids": []any{"file"}}); err != errRestricted {
			t.Fatal("protected attachment", err)
		}
		room := map[string]any{"id": "legacy", "title": "旧笔名", "messages": []any{
			map[string]any{"id": "question", "role": "user", "text": "旧笔名不共享"},
			map[string]any{"id": "answer", "role": "assistant", "text": "写旧笔名"},
		}}
		if e := putMemoryObject(s, "discussion_room", "legacy", room); e != nil {
			return e
		}
		if _, e := resolveLocalMemorySource(s, "", memorySource{Kind: "discussion_message", Room: "legacy", ID: "answer", Revision: 1, Hash: textMemoryHash("写旧笔名")}); e != errRestricted {
			t.Fatal("legacy reply accessible", e)
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	d := memoryDraft{Title: "截止日期", Body: "周五交稿。", Category: "recent", Status: "pending"}
	question := memoryDraft{Title: "提醒时间", Body: "总要提前一天提醒吗？", Category: "preference", Proposal: true}
	reviewMessage(t, a, "codex", "codex", "", "周五交稿，提前一天提醒", now(), d, question)
	row := reviewed(t, a, "personal")[0]
	check := func(n int) {
		if err := a.write(func(s *storage.Session) error {
			r, e := s.Execute("SELECT id FROM collaboration WHERE kind='memory_question'", nil)
			if e != nil {
				return e
			}
			if len(r.Rows) != n {
				t.Errorf("proposal count %d, want %d", len(r.Rows), n)
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
	check(1)
	memoryConfirmed(t, a, memoryPrepared(t, a, "memory.delete", map[string]any{"id": row.ID, "scope": "personal", "revision": 1}))
	check(0)
}

func TestV21MemoryPartnerMeaningWithUserSource(t *testing.T) {
	a := reviewFixture(t)
	for _, draft := range []memoryDraft{
		{Category: "project", Title: "方案选定", Body: "最终采用乙。", Status: "decided"},
		{Category: "project", Title: "旧路线", Body: "甲路线不再继续。", Lifecycle: "abandoned"},
		{Category: "experience", Title: "图像尺寸", Body: "实际尺寸与预期相符。", Status: "verified"},
	} {
		original := map[string]string{"方案选定": "考虑过甲乙两个方案，最终确定用乙。", "旧路线": "甲这条路线到此为止。",
			"图像尺寸": "我实际量过，边长确实是十厘米。"}[draft.Title]
		reviewMessage(t, a, "group", "codex", memoryTestProject, original, now(), draft)
		var saved memoryRecord
		for _, row := range reviewed(t, a, "project") {
			if row.Title == draft.Title {
				saved = row
			}
		}
		if saved.Body != draft.Body || saved.Status != draft.Status || draft.Lifecycle != "" && saved.Lifecycle != draft.Lifecycle ||
			saved.Author != "codex" || len(saved.Sources) == 0 || saved.Sources[0].Role != "user" {
			t.Errorf("lost the original classification or attribution: %+v", saved)
		}
	}
}

func TestV21MemoryWorkMayReviseItsOwnBaseline(t *testing.T) {
	a := reviewFixture(t)
	d := memoryDraft{Category: "experience", Title: "对照图", Body: "这次要再看图例。", Status: "pending"}
	reviewMessage(t, a, "group", "codex", memoryTestProject, "再看图例", now()-20, d)
	row := reviewed(t, a, "project")[0]
	err := a.write(func(s *storage.Session) error {
		task, attempt := ID(), ID()
		if _, e := s.Execute("INSERT INTO tasks VALUES(?,?,?,?,?)", []any{task, memoryTestProject, "再看图例", "{}", now()}); e != nil {
			return e
		}
		base, _ := json.Marshal(map[string]any{"memory_context": map[string]any{"memories": []map[string]any{{"id": row.ID, "revision": 1, "project_id": row.Project}}}})
		if _, e := s.Execute("INSERT INTO attempts VALUES(?,?,?,?,?,?,?,0)", []any{attempt, task, "COMPLETED", "worker", "{\"answer\":\"已复核通过\"}", string(base), now()}); e != nil {
			return e
		}
		o := reviewOrigin{Work: task, Project: row.Project, Partner: "codex", Evidence: memorySource{Kind: "task_reply", ID: attempt, Room: task, Revision: 1, Hash: textMemoryHash("已复核通过")}}
		ref, e := o.source(s, d, false)
		if e != nil {
			return e
		}
		d.ID, d.Revision, d.Body, d.Status = row.ID, 1, "你关心的图例已复核通过。", "verified"
		status, e := o.maintain(s, d, ref, ID(), memoryPolicy{Automatic: true})
		if e != nil || status != "saved" {
			t.Errorf("Work update %s, %v", status, e)
		}
		if memoryDerivedAncestry(s, task, attempt, 0) == nil {
			t.Fatal("stale baseline accepted as an unrelated new source")
		}
		return e
	})
	if err != nil {
		t.Fatal(err)
	}
	rows := reviewed(t, a, "project")
	if len(rows) != 1 || rows[0].Revision != 2 || rows[0].Body != d.Body || rows[0].Status != "reference" {
		t.Fatalf("update disappeared: %+v", rows)
	}
}

func TestV21MemorySixMonthsAndPrivateFollowup(t *testing.T) {
	a := reviewFixture(t)
	old := now() - 183*86400
	d := memoryDraft{Category: "project", Title: "绘图比较", Body: "当时没有绘图软件，换设备后再核实。", Lifecycle: "deferred", Status: "pending"}
	reviewMessage(t, a, "group", "codex", memoryTestProject, "缺少绘图软件，等换设备再试。", old, d)
	if err := a.write(func(s *storage.Session) error {
		_, err := s.Execute("INSERT INTO projects(id,root,name) VALUES(?,?,?)", []any{"unrelated", a.Profile.DataRoot, "论文选题"})
		return err
	}); err != nil {
		t.Fatal(err)
	}
	d.Title, d.Body = "草稿版本", "另一项目的私下准备。"
	reviewMessage(t, a, "group", "claude", "unrelated", "下周改稿。", old+1, d)
	ctx, err := a.memoryCallback("memory.context", map[string]any{"partner_id": "claude", "topic": "隔离记忆项目早先停在哪？已经换了设备。"})
	if err != nil {
		t.Fatal(err)
	}
	records := ctx.(map[string]any)["memories"].([]memoryRecord)
	if len(records) != 1 || records[0].Lifecycle != "deferred" || records[0].Occurred != old || records[0].Sources[0].Excerpt != "缺少绘图软件，等换设备再试。" {
		t.Fatal(records)
	}
	ask := memoryDraft{Category: "preference", Title: "验收异常", Body: "以后验收都先列异常吗？", Proposal: true}
	receipt := reviewMessage(t, a, "codex", "codex", "", "赶时间，只列验收异常。", now(), ask)
	if receipt["proposed"] != 1 {
		t.Fatal(receipt)
	}
	room := ""
	if err := a.write(func(s *storage.Session) error {
		q, err := s.Execute("SELECT json_extract(data,'$.source.room_id') FROM collaboration WHERE kind='memory_question'", nil)
		if err != nil {
			return err
		}
		room = str(q.Rows[0][0])
		rows, err := s.Execute("SELECT id FROM tasks", nil)
		if err == nil && len(rows.Rows) != 0 {
			t.Error("recall resumed work")
		}
		return err
	}); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		text, partner   string
		multi, eligible bool
	}{
		{"赶时间，列出验收异常", "codex", false, false},
		{"复盘验收异常", "claude", false, false},
		{"复盘验收异常", "codex", true, false},
		{"复盘验收异常", "codex", false, true},
	} {
		out, e := a.memoryCallback("memory.context", map[string]any{"room_id": room, "topic": tc.text, "partner_id": tc.partner, "multi": tc.multi})
		if e != nil {
			t.Fatal(e)
		}
		result := out.(map[string]any)
		if (result["question"] == ask.Body) != tc.eligible || len(result["memories"].([]memoryRecord)) != 0 {
			t.Errorf("unexpected followup %+v: %+v", tc, result)
		}
	}
	if len(reviewed(t, a, "personal")) > 0 {
		t.Fatal("silence accepted proposal")
	}
}
