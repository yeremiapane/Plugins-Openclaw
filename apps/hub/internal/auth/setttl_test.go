package auth

import (
	"testing"
	"time"
)

func TestSetTTLReplacesFreshness(t *testing.T) {
	g := NewLiveGuard(nil, nil, nil, 2*time.Minute)
	if g.freshness() != 2*time.Minute {
		t.Fatalf("initial %s", g.freshness())
	}
	g.SetTTL(10 * time.Minute)
	if g.freshness() != 10*time.Minute {
		t.Fatalf("updated %s", g.freshness())
	}
}
