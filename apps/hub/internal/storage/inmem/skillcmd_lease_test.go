package inmem

import (
	"context"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestClaimRedeliversALostClaimAfterTheLease(t *testing.T) {
	ctx := context.Background()
	st := New()
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	cmd := domain.SkillCommand{
		ID: "skc_lost", OwnerID: "own", PeerID: "", AgentID: "a", Runtime: "claude",
		Op: domain.SkillOpPut, Skill: "notes", Content: "body", Status: domain.SkillPending,
		CreatedAt: now, UpdatedAt: now,
	}
	if err := st.CreateSkillCommand(ctx, cmd); err != nil {
		t.Fatal(err)
	}
	got, err := st.ClaimSkillCommands(ctx, "own", "", "claude", now)
	if err != nil || len(got) != 1 || got[0].Content != "body" {
		t.Fatalf("first claim = %+v, %v", got, err)
	}
	again, err := st.ClaimSkillCommands(ctx, "own", "", "claude", now.Add(time.Second))
	if err != nil || len(again) != 0 {
		t.Fatalf("fresh claim redelivered %+v, %v", again, err)
	}
	later := now.Add(domain.SkillClaimLease + time.Second)
	redelivered, err := st.ClaimSkillCommands(ctx, "own", "", "claude", later)
	if err != nil || len(redelivered) != 1 || redelivered[0].ID != "skc_lost" || redelivered[0].Content != "body" {
		t.Fatalf("stale claim = %+v, %v", redelivered, err)
	}
}

func TestClaimExpiresAClaimOlderThanTheCommandTTL(t *testing.T) {
	ctx := context.Background()
	st := New()
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	cmd := domain.SkillCommand{
		ID: "skc_old", OwnerID: "own", PeerID: "peer_1", AgentID: "a", Runtime: "hermes",
		Op: domain.SkillOpGet, Skill: "notes", Status: domain.SkillPending,
		CreatedAt: now, UpdatedAt: now,
	}
	if err := st.CreateSkillCommand(ctx, cmd); err != nil {
		t.Fatal(err)
	}
	if _, err := st.ClaimSkillCommands(ctx, "own", "peer_1", "hermes", now); err != nil {
		t.Fatal(err)
	}
	stale := now.Add(domain.SkillCommandTTL + time.Second)
	got, err := st.ClaimSkillCommands(ctx, "own", "peer_1", "hermes", stale)
	if err != nil || len(got) != 0 {
		t.Fatalf("expired claim returned %+v, %v", got, err)
	}
	ok, err := st.FinishSkillCommand(ctx, "own", "peer_1", "skc_old", true, "done", "", stale)
	if err != nil || ok {
		t.Fatalf("expired command still finishable: %v %v", ok, err)
	}
}
