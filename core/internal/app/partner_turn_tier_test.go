package app

import "testing"

func TestPartnerTaskTier(t *testing.T) {
	selection := map[string]any{"model": "beta", "tier": "fast"}
	binding := map[string]any{
		"provider": "codex", "route": "account", "model": "beta", "tier": "fast",
		"turn_models": []any{map[string]any{"id": "beta", "tiers": []any{"standard", "fast"}}},
	}
	if got, err := partnerTaskTier(selection, binding); err != nil || got != "fast" {
		t.Fatalf("expected fast, got %q: %v", got, err)
	}
	for key, invalid := range map[string]any{"provider": "deepseek", "model": "alpha", "tier": nil,
		"route": "api", "turn_models": []any{map[string]any{"id": "alpha", "tiers": []any{"fast"}}}} {
		original := binding[key]
		binding[key] = invalid
		if _, err := partnerTaskTier(selection, binding); err == nil {
			t.Errorf("accepted invalid %s", key)
		}
		binding[key] = original
	}
	if got, err := partnerTaskTier(map[string]any{"tier": "standard"}, binding); err != nil || got != "default" {
		t.Errorf("standard must clear inherited fast, got %q: %v", got, err)
	}
	binding["route"] = "api"
	if got, err := partnerTaskTier(map[string]any{}, binding); err != nil || got != "" {
		t.Errorf("unexpected tier for API: %q: %v", got, err)
	}
}
