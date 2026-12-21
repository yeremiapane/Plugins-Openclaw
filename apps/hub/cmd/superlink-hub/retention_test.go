package main

import (
	"context"
	"io"
	"log/slog"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/storage/inmem"
)

func TestApplyRetentionPurgesAndLeavesATrail(t *testing.T) {
	st := inmem.New()
	ctx := context.Background()
	now := time.Now().UTC()
	_ = st.Audit().Append(ctx, domain.AuditEvent{ID: "aud_old", ActorID: "x", Action: "a", Decision: "allow", HappenedAt: now.AddDate(0, 0, -200)})
	_ = st.Audit().Append(ctx, domain.AuditEvent{ID: "aud_new", ActorID: "x", Action: "a", Decision: "allow", HappenedAt: now})
	log := slog.New(slog.NewTextHandler(io.Discard, nil))

	// Nothing is deleted until the owner asks for it.
	ApplyRetention(ctx, st, st, st.Audit(), "own_1", now, log)
	if st.AuditLen() != 2 {
		t.Fatalf("no policy means no deletion, have %d", st.AuditLen())
	}
	_ = st.PutGovernance(ctx, "own_1", domain.Governance{AuditRetentionDays: 90})
	ApplyRetention(ctx, st, st, st.Audit(), "own_1", now, log)
	// The old event is gone and the purge itself left one line.
	evs, _ := st.List(ctx, domain.AuditFilter{Action: "retention.audit"})
	if st.AuditLen() != 2 || len(evs) != 1 {
		t.Fatalf("want aud_new plus a purge line, have %d events, %d purge lines", st.AuditLen(), len(evs))
	}
}

func TestSweepAppliesTheRetentionPolicyAtStartNotAfterAnHour(t *testing.T) {
	st := inmem.New()
	ctx, cancel := context.WithCancel(context.Background())
	now := time.Now().UTC()
	_ = st.Audit().Append(ctx, domain.AuditEvent{ID: "aud_old", ActorID: "x", Action: "a", Decision: "allow", HappenedAt: now.AddDate(0, 0, -200)})
	_ = st.PutGovernance(ctx, "own_1", domain.Governance{AuditRetentionDays: 90})
	done := make(chan struct{})
	go func() {
		runRetentionSweep(ctx, st, st, st.Audit(), st, "own_1", time.Hour, slog.New(slog.NewTextHandler(io.Discard, nil)))
		close(done)
	}()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if evs, _ := st.List(ctx, domain.AuditFilter{Action: "retention.audit"}); len(evs) == 1 {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	<-done
	if evs, _ := st.List(context.Background(), domain.AuditFilter{Action: "retention.audit"}); len(evs) != 1 {
		t.Fatalf("the sweep did not run at start: %d purge lines", len(evs))
	}
}
