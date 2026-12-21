package inmem

import (
	"context"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestHealthStaysInsideTheOwner(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	own := []domain.HealthIssue{{Key: "gateway", Kind: domain.HealthKindService, Severity: domain.HealthError, Subject: "gateway", Code: "down", Message: "stopped"}}
	other := []domain.HealthIssue{{Key: "gateway", Kind: domain.HealthKindService, Severity: domain.HealthWarn, Subject: "gateway", Code: "slow", Message: "slow"}}
	if err := st.ReplaceHealth(ctx, "own_a", "", own, now); err != nil {
		t.Fatal(err)
	}
	if err := st.ReplaceHealth(ctx, "own_b", "", other, now); err != nil {
		t.Fatal(err)
	}

	// A later empty snapshot from A resolves A's owner-machine issue only.
	if err := st.ReplaceHealth(ctx, "own_a", "", nil, now.Add(time.Minute)); err != nil {
		t.Fatal(err)
	}
	b, err := st.ListHealth(ctx, "own_b", now.Add(-time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if len(b) != 1 || b[0].ResolvedAt != nil || b[0].Message != "slow" {
		t.Fatalf("owner B was affected by owner A's snapshot: %+v", b)
	}
	a, err := st.ListHealth(ctx, "own_a", now.Add(-time.Hour))
	if err != nil || len(a) != 1 || a[0].ResolvedAt == nil {
		t.Fatalf("owner A's missing issue should be resolved: %+v %v", a, err)
	}

	if _, err := st.AckHealth(ctx, "own_a", b[0].ID, now); err != domain.ErrNotFound {
		t.Fatalf("ack across owners: %v", err)
	}
	acked, err := st.AckHealth(ctx, "own_b", b[0].ID, now)
	if err != nil || acked.AckedAt == nil {
		t.Fatalf("ack own issue: %+v %v", acked, err)
	}

	old := now.Add(-time.Hour)
	a[0].ResolvedAt = &old
	st.health[a[0].ID] = healthRow{owner: "own_a", issue: a[0]}
	if err := st.PruneHealth(ctx, "own_b", now); err != nil {
		t.Fatal(err)
	}
	if _, ok := st.health[a[0].ID]; !ok {
		t.Fatal("pruning B deleted A's resolved issue")
	}
	if err := st.PruneHealth(ctx, "own_a", now); err != nil {
		t.Fatal(err)
	}
	if _, ok := st.health[a[0].ID]; ok {
		t.Fatal("A's resolved issue should be pruned")
	}
	if _, ok := st.health[b[0].ID]; !ok {
		t.Fatal("B's open issue should remain")
	}
}
