package app

import (
	"reflect"
	"testing"
	"workdesk/core/internal/components"
)

func TestInstalledPartners(t *testing.T) {
	// Manager.List reports physical availability before release/connection policies.
	releases := []components.Release{{ComponentID: "glm", State: "REMOVED"}, {ComponentID: "codex", State: "MISSING"}, {ComponentID: "unknown", State: "AVAILABLE"}}
	if got := installedPartners(releases); !reflect.DeepEqual(got, []string{}) {
		t.Fatalf("empty directory: %v", got)
	}
	for _, id := range []string{"deepseek", "glm", "deepseek"} {
		releases = append(releases, components.Release{ComponentID: id, State: "AVAILABLE"})
	}
	if got := installedPartners(releases); len(got) != 2 || got[0] == got[1] {
		t.Fatalf("multiple versions: %v", got)
	}
	releases[3].State = "REMOVED"
	if got := installedPartners(releases); len(got) != 2 {
		t.Fatalf("other version still installed: %v", got)
	}
	releases[4].State = "REMOVED"
	if got := installedPartners(releases); !reflect.DeepEqual(got, []string{"deepseek"}) {
		t.Fatalf("removed partner: %v", got)
	}
}
