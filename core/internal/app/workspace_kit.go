package app

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"regexp"
	"strconv"
	"strings"

	"workdesk/core/internal/storage"
)

const workspaceKitKey = "workspace_kit/1"

type kitLink struct {
	Route string `json:"route"`
	Key   string `json:"key"`
}
type kitField struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}
type kitPanel struct {
	Fields    []kitField `json:"fields,omitempty"`
	Formula   []string   `json:"formula,omitempty"`
	ID        string     `json:"id"`
	Title     string     `json:"title"`
	Operation string     `json:"operation"`
	Enabled   bool       `json:"enabled"`
}
type workspaceKit struct {
	Format  string     `json:"format"`
	Font    string     `json:"font"`
	Size    int        `json:"size"`
	Density string     `json:"density"`
	Links   []kitLink  `json:"links"`
	Panels  []kitPanel `json:"panels"`
}
type kitRecord struct {
	Revision int64        `json:"revision"`
	Package  workspaceKit `json:"package"`
}

var kitRoutes = map[string]bool{"#chat": true, "#work": true, "#projects": true, "#records": true, "#resources": true, "#planning": true, "#monitor": true, "#extensions/plugins": true, "#extensions/scenes": true, "#settings": true, "#settings/extensions": true}
var kitID = regexp.MustCompile("^[a-z][a-z0-9-]{0,47}$")

func defaultKit() kitRecord {
	return kitRecord{Package: workspaceKit{"workdesk-ui-kit/1", "system", 16, "normal", []kitLink{}, []kitPanel{}}}
}
func readKit(s *storage.Session) (kitRecord, error) {
	v := defaultKit()
	_, err := budgetRow(s, workspaceKitKey, &v)
	return v, err
}
func validateKit(raw any) (workspaceKit, error) {
	var kit workspaceKit
	b, e := json.Marshal(raw)
	if e != nil || len(b) > 32768 {
		return kit, errors.New("配置包超过 32 KiB 或格式无效")
	}
	d := json.NewDecoder(bytes.NewReader(b))
	d.DisallowUnknownFields()
	if e = d.Decode(&kit); e != nil {
		return kit, fmt.Errorf("配置包格式不符: %w", e)
	}
	if kit.Format != "workdesk-ui-kit/1" || (kit.Font != "system" && kit.Font != "serif" && kit.Font != "mono") || kit.Size < 12 || kit.Size > 24 || (kit.Density != "normal" && kit.Density != "compact") || kit.Links == nil || len(kit.Links) > 10 || kit.Panels == nil || len(kit.Panels) > 24 {
		return kit, errors.New("配置版本、字体、字号、密度或项目数量无效")
	}
	routes, keys, ids := map[string]bool{}, map[string]bool{}, map[string]bool{}
	for _, v := range kit.Links {
		if !kitRoutes[v.Route] || routes[v.Route] || v.Key != "" && (len(v.Key) != 1 || v.Key[0] < '0' || v.Key[0] > '9' || keys[v.Key]) {
			return kit, errors.New("入口或快捷键无效或重复")
		}
		routes[v.Route] = true
		keys[v.Key] = true
	}
	for _, v := range kit.Panels {
		if !kitID.MatchString(v.ID) || ids[v.ID] || strings.TrimSpace(v.Title) == "" || len([]rune(v.Title)) > 48 || strings.ContainsAny(v.Title, "\r\n\t") || (v.Operation != "text-count" && v.Operation != "number-total" && v.Operation != "deduplicate-lines" && v.Operation != "formula") {
			return kit, errors.New("面板标识、标题或操作无效或重复")
		}
		if err := checkKitFormula(v); err != nil {
			return kit, err
		}
		ids[v.ID] = true
	}
	return kit, nil
}
func (a *App) workspaceKitView(version string) (any, error) {
	s, e := a.DB.OpenSession(false)
	if e != nil {
		return nil, e
	}
	defer s.Rollback()
	v, e := readKit(s)
	if e != nil || version == "" {
		return v, e
	}
	n, e := budgetInteger(version)
	if e != nil || n == nil || *n < 0 || *n > v.Revision {
		return nil, errors.New("配置修订不存在")
	}
	if *n == 0 {
		return defaultKit(), nil
	}
	var row kitRecord
	ok, e := budgetRow(s, fmt.Sprintf("%s/%d", workspaceKitKey, *n), &row)
	if e != nil {
		return nil, e
	}
	if !ok {
		return nil, errors.New("找不到配置修订")
	}
	return row, nil
}
func applyWorkspaceKit(s *storage.Session, p map[string]any) (map[string]any, error) {
	old, e := readKit(s)
	if e != nil {
		return nil, e
	}
	n, e := budgetInteger(p["revision"])
	if n == nil || e != nil || *n != old.Revision {
		return nil, errors.New("配置已变化，请刷新后重新预览")
	}
	kit, e := validateKit(p["package"])
	if e != nil {
		return nil, e
	}
	v := kitRecord{old.Revision + 1, kit}
	if e = putBudgetRow(s, fmt.Sprintf("%s/%d", workspaceKitKey, v.Revision), v); e != nil {
		return nil, e
	}
	if e = putBudgetRow(s, workspaceKitKey, v); e != nil {
		return nil, e
	}
	return map[string]any{"revision": v.Revision, "state": "APPLIED"}, nil
}

func checkKitFormula(p kitPanel) error {
	if p.Operation != "formula" {
		if len(p.Fields)+len(p.Formula) != 0 {
			return errors.New("只有公式面板支持字段与表达式")
		}
		return nil
	}
	if len(p.Fields) < 1 || len(p.Fields) > 16 || len(p.Formula) < 1 || len(p.Formula) > 80 {
		return errors.New("公式面板需要 1–16 个字段和 1–80 项表达式")
	}
	fields := map[string]bool{}
	for _, f := range p.Fields {
		if !kitID.MatchString(f.ID) || fields[f.ID] || f.Label == "" || len([]rune(f.Label)) > 48 {
			return errors.New("字段名称或标识无效或重复")
		}
		fields[f.ID] = true
	}
	depth := 0
	for _, op := range p.Formula {
		switch op {
		case "+", "-", "*", "/", "min", "max":
			if depth < 2 {
				return errors.New("公式缺少操作数")
			}
			depth--
		default:
			if !fields[op] {
				val, err := strconv.ParseFloat(op, 64)
				if err != nil || math.IsNaN(val) || math.IsInf(val, 0) {
					return errors.New("公式引用未声明的字段或运算")
				}
			}
			depth++
		}
	}
	if depth != 1 {
		return errors.New("公式须得到一个结果")
	}
	return nil
}
