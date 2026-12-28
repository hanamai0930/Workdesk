package app

import (
	"strings"
	"testing"

	"workdesk/core/internal/storage"
)

func TestKnowledgeDirectionAndExactTitleStayBoundAcrossLookup(t *testing.T) {
	a := memoryFixture(t)
	write := func(sql string) {
		t.Helper()
		if err := a.write(func(s *storage.Session) error { _, err := s.Execute(sql, nil); return err }); err != nil {
			t.Fatal(err)
		}
	}
	write("CREATE TABLE resource_space_collections(id TEXT PRIMARY KEY,title TEXT)")
	write("CREATE TABLE resource_space_items(id TEXT PRIMARY KEY,revision INTEGER,collection_id TEXT,title TEXT,body TEXT,kind TEXT,tags TEXT,trashed_at REAL)")
	write("INSERT INTO resource_space_collections VALUES ('water','水文试验1228（仅限测试）'), ('other','另一方向')")
	write(`INSERT INTO resource_space_items VALUES
		('other',1,'other','PO 试验结论','其他方向的 PO 测试知识原文。','page','["专业知识"]',NULL),
		('water',1,'water','PO·样本1228水位核对','PO 的测试结论为蓝桨。','page','["专业知识"]',NULL),
		('false',1,'water','POST 与 IPO','测试知识原文及结论。','page','["长期共识"]',NULL),
		('wrong',1,'water','PO','普通页面','page','[]',NULL),
		('removed',1,'water','PO','已失效','page','["专业知识"]',1)`)
	ask := func(text string, lookup map[string]any, refs []map[string]any) map[string]any {
		t.Helper()
		result, err := a.memoryCallback("memory.context", map[string]any{
			"project_id": memoryTestProject, "topic": text, "include_knowledge": true,
			"knowledge_lookup": lookup, "check_knowledge": refs,
		})
		if err != nil {
			t.Fatal(err)
		}
		return result.(map[string]any)
	}
	all := anyRows(ask("PO", nil, nil)["knowledge"])
	if len(all) != 2 {
		t.Fatal("ordinary library-wide recall changed", all)
	}
	const question = "请只在本测试项目的水文试验知识里查一下 PO 那条结论，给我看原文和来源。有多条就先问我。只查测试知识，不要看其他项目，不转发，不执行命令或另外派工。"
	const named = "请查 Workdesk 当前资料库的知识「PO·样本1228水位核对」，逐字给出 PO 测试结论和原例，附上能回查的来源。仅限本测试条目。"
	for _, text := range []string{question, named, "只查水文试验方向的 PO 结论", "查知识方向「水文试验1228（仅限测试）」中的 PO 原文",
		"请在 Workdesk 查共享知识的 PO 原文。知识方向仅限「水文试验1228（仅限测试）」。", "请查 PO，知识方向限定为「水文试验1228（仅限测试）」。"} {
		for _, lookup := range []map[string]any{nil, {"query": "po"}, {"source_id": "water"}} {
			result := ask(text, lookup, all)
			hits := anyRows(result["knowledge"])
			valid := result["valid_knowledge"].([]string)
			if len(hits) != 1 || hits[0]["source_id"] != "water" || !strings.Contains(str(hits[0]["body"]), "蓝桨") ||
				hits[0]["href"] != "#resources/item/water" || len(valid) != 1 || valid[0] != hits[0]["id"] {
				t.Fatalf("query %q lookup %v got %v", text, lookup, result)
			}
		}
		for _, id := range []string{"other", "false", "wrong", "removed"} {
			if got := ask(text, map[string]any{"query": "POST", "source_id": id}, all); len(anyRows(got["knowledge"])) > 0 || len(got["valid_knowledge"].([]string)) > 0 {
				t.Fatalf("source lookup escaped scope: %q %s %v", text, id, got)
			}
		}
	}
	none := func(text string) {
		t.Helper()
		got := ask(text, map[string]any{"query": "PO"}, all)
		if len(anyRows(got["knowledge"])) > 0 || len(got["valid_knowledge"].([]string)) > 0 || str(got["knowledge_notice"]) == "" {
			t.Fatal("must clarify without sending a body", text, got)
		}
	}
	none("只查不存在的方向里的 PO 测试结论")
	none("只查方向「测试」里的 PO 测试结论")
	none("请查 PO。知识方向仅限「不存在」。")
	write("INSERT INTO resource_space_collections VALUES ('alsoWater','水文试验1228（仅限测试）')")
	none("查 PO，知识方向仅限于「水文试验1228（仅限测试）」。")
	write("DELETE FROM resource_space_collections WHERE id='alsoWater'")
	none("请查知识「不存在的 PO 测试结论」")
	write(`INSERT INTO resource_space_items VALUES ('second',1,'water','第二版 PO','另一项测试','page','["专业知识"]',NULL)`)
	none(question)
	if got := ask(question, map[string]any{"source_id": "water"}, all); len(anyRows(got["knowledge"])) != 0 || str(got["knowledge_notice"]) == "" {
		t.Fatalf("partner-selected source bypassed ambiguity: %v", got)
	}
	write("INSERT INTO resource_space_collections VALUES ('other-water','水文试验1230')")
	none(question)
}

func TestMemoryKnowledgeParaphraseAndStatus(t *testing.T) {
	a := memoryFixture(t)
	err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{
			"CREATE TABLE resource_space_collections(id TEXT PRIMARY KEY)",
			"CREATE TABLE resource_space_items(id TEXT PRIMARY KEY,revision INTEGER,collection_id TEXT,title TEXT,body TEXT,kind TEXT,tags TEXT,trashed_at REAL)",
			"INSERT INTO resource_space_collections VALUES ('here')",
			`INSERT INTO resource_space_items VALUES
				('theatre',1,'here','剧本存档流程','装订后交给管理员。','page','["专业知识"]',NULL),
				('box',1,'here','木箱编码','纸箱的左端编号标明批次。','page','["长期共识"]',NULL),
				('hidden',1,'elsewhere','剧团存档流程','先填写登记单。','page','["专业知识"]',NULL),
				('retired',1,'here','木箱侧面','货箱左边编号采用蓝色。','page','["专业知识"]',1)`,
		} {
			if _, err := s.Execute(sql, nil); err != nil {
				return err
			}
		}
		check := func(topic, id string) {
			t.Helper()
			walk := newMemoryWalk(s)
			got := walk.authorizedKnowledge(memoryTestProject, topic)
			if id == "" && len(got) == 0 {
				return
			}
			if id == "" || len(got) != 1 || got[0]["source_id"] != id || !walk.knowledgeAvailable(memoryTestProject, got[0]) {
				t.Errorf("%q expected %q, got %v", topic, id, got)
			}
		}
		const archive = "上次约定的剧作归档步骤是什么？"
		const label = "按以前说好的，把箱子左侧编号补上。"
		check(archive, "theatre")
		check(label, "box")
		if err := putMemoryObject(s, "knowledge_scope_v1", "knowledge_scope_v1:"+memoryTestProject, map[string]any{
			"collection_ids": []string{"here"}, "revision": 1, "authorization_id": ID(), "project_id": memoryTestProject,
		}); err != nil {
			return err
		}
		check(archive, "theatre")
		check("剧作归档步骤是什么？", "theatre")
		check("归档步骤是什么？", "")
		check("展品归档步骤是什么？", "")
		check("剧作归档了吗？", "")
		check(label, "box")
		check("把箱子左侧编号补上。", "")
		check("按以前说好的，把箱子右侧编号补上。", "")
		check("同步一下，木箱编码申请已经提交。", "")
		check("木箱编码申请刚刚签收了。", "")
		check("我只是通知你，剧本存档流程有变。", "")
		check("通知：木箱编码申请已提交。还需要怎么处理？", "box")
		check("通知：木箱编码申请已提交，请核对。", "box")
		check("剧本存档流程是否已经更新", "theatre")
		if _, err := s.Execute("UPDATE resource_space_items SET collection_id='here', trashed_at=NULL", nil); err != nil {
			return err
		}
		check(archive, "")
		check(label, "")
		check("木箱编码怎么写？", "box")
		if _, err := s.Execute(`INSERT INTO resource_space_items VALUES
			('false',1,'here','POST 请求','portfolio IPO MOMENT','page','["专业知识"]',NULL),
            ('private',1,'denied','PO','所属方向已不存在','page','["专业知识"]',NULL),
			('optics',1,'here','物理光学',?,'page','["专业知识"]',NULL),
			('mom',1,'here','MOM','矩量法','page','["专业知识"]',NULL)`,
			[]any{"Post " + strings.Repeat("背景介绍", 400) + "新PO算法与遮挡"}); err != nil {
			return err
		}
		check("PO", "optics")
		check("请问po是什么", "optics")
		check("MOM", "mom")
		walk := newMemoryWalk(s)
		got := walk.lookupKnowledge(memoryTestProject, "旧词", map[string]any{"query": "PO"})
		if len(got) != 1 || !strings.Contains(str(got[0]["body"]), "新PO算法") {
			t.Fatalf("lookup missed the actual term: %v", got)
		}
		for _, id := range []string{"private", "optics"} {
			pages := walk.lookupKnowledge(memoryTestProject, "", map[string]any{"source_id": id})
			if id == "private" && len(pages) != 0 || id == "optics" && (len(pages) != 1 || !walk.knowledgeAvailable(memoryTestProject, pages[0])) {
				t.Fatalf("direct lookup collection: %s %v", id, pages)
			}
		}
		source := memoryRecord{ID: "memory:po", Project: memoryTestProject, Revision: 1, State: "ACTIVE", Body: "新PO算法"}
		origin := map[string]any{"kind": "memory", "href": "#resources/memory?project_id=" + memoryTestProject + "&id=memory%3Apo&revision=1"}
		if err := putMemoryObject(s, "knowledge_origin_v1", "knowledge_origin_v1:optics", origin); err != nil {
			return err
		}
		check("PO", "")
		if err := putMemoryObject(s, memoryKind, source.ID, source); err != nil {
			return err
		}
		check("PO", "optics")
		source.PrivatePartner = "codex"
		if err := putMemoryObject(s, memoryKind, source.ID, source); err != nil {
			return err
		}
		check("PO", "")
		if pages := newMemoryWalk(s).lookupKnowledge(memoryTestProject, "", map[string]any{"source_id": "optics"}); len(pages) > 0 {
			t.Fatal("direct lookup bypassed memory privacy")
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
