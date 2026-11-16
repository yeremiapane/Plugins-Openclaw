package inmem

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// NOTE: AuditLen (the test helper) is already used heavily by
// internal/conversation/service_test.go to assert deny/quota audits were
// recorded. What that leaves uncovered is Append's own direct contract
// (accumulates events, never errors, safe under concurrent use), tested here.

func TestAppendAccumulatesEvents(t *testing.T) {
	st := New()
	ctx := context.Background()
	if got := st.AuditLen(); got != 0 {
		t.Fatalf("AuditLen on fresh store = %d, want 0", got)
	}

	events := []domain.AuditEvent{
		{ID: "aud_1", ActorID: "own_1", Action: "invite.create", Decision: "allow", HappenedAt: time.Now()},
		{ID: "aud_2", ActorID: "own_1", Action: "peer.revoke", Decision: "allow", HappenedAt: time.Now()},
	}
	for _, e := range events {
		if err := st.Audit().Append(ctx, e); err != nil {
			t.Fatalf("append %s: %v", e.ID, err)
		}
	}
	if got := st.AuditLen(); got != len(events) {
		t.Fatalf("AuditLen = %d, want %d", got, len(events))
	}
}

// TestAppendConcurrentNoRace appends from many goroutines concurrently and
// asserts the final count exactly matches the total appended, with no lost
// or duplicated events. Run with -race.
func TestAppendConcurrentNoRace(t *testing.T) {
	st := New()
	ctx := context.Background()
	const n = 100

	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			if err := st.Audit().Append(ctx, domain.AuditEvent{
				ID:         domain.NewID(domain.PrefixAudit),
				ActorID:    "own_1",
				Action:     "test.append",
				Decision:   "allow",
				HappenedAt: time.Now(),
			}); err != nil {
				t.Errorf("append %d: %v", i, err)
			}
		}(i)
	}
	wg.Wait()

	if got := st.AuditLen(); got != n {
		t.Fatalf("AuditLen = %d, want %d", got, n)
	}
}
