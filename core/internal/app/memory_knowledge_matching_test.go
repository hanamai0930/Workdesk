package app

import (
	"testing"

	"workdesk/core/internal/storage"
)

func TestMemoryKnowledgeParaphraseAndStatus(t *testing.T) {
	a := memoryFixture(t)
	err := a.write(func(s *storage.Session) error {
		for _, sql := range []string{
			"CREATE TABLE resource_space_collections(id TEXT PRIMARY KEY)",
			"CREATE TABLE resource_space_items(id TEXT PRIMARY KEY,revision INTEGER,collection_id TEXT,title TEXT,body TEXT,kind TEXT,tags TEXT,trashed_at REAL)",
			"INSERT INTO resource_space_collections VALUES ('here'), ('elsewhere')",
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
		check(archive, "")
		check(label, "")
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
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
