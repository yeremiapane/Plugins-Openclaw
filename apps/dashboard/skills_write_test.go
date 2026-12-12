package main

import "testing"

// The same vector is asserted by the Hub (api.TestSkillGuardResourceVector);
// if either side changes, every skill write is refused.
func TestSkillGuardResourceVector(t *testing.T) {
	got := skillGuardResource("peer_1", "claude-code", "put", "notes", "hello")
	if got != "81182525449adc262bc53c97491f3c687cd89fade952117f66b0817a1543c52d" {
		t.Fatalf("resource = %s", got)
	}
}

func TestValidConfigPatch(t *testing.T) {
	for p, want := range map[string]bool{`{"model":"a"}`: true, `{"n":5,"b":true}`: true, `{}`: false, `x`: false, `{"a":{"b":1}}`: false, `{"a":["x"]}`: false, "{\"a\":\"x\\ny\"}": false, `{"":"x"}`: false} {
		if got := validConfigPatch(p); got != want {
			t.Errorf("%s: got %v want %v", p, got, want)
		}
	}
}
