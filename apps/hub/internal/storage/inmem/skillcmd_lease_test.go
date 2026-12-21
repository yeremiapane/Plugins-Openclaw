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

func TestExpireSkillCommandsBlanksContentWithoutAClaim(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Date(2026, 12, 12, 12, 0, 0, 0, time.UTC)
	fresh := domain.SkillCommand{
		ID: "skc_new", OwnerID: "own", PeerID: "p", Runtime: "hermes", Op: "config-raw-put", Skill: "s",
		Content: "token=live", Status: domain.SkillPending, CreatedAt: now, UpdatedAt: now,
	}
	old := fresh
	old.ID = "skc_old"
	old.Content = "api_key=secret"
	old.CreatedAt = now.Add(-domain.SkillCommandTTL - time.Second)
	if err := st.CreateSkillCommand(ctx, fresh); err != nil {
		t.Fatal(err)
	}
	if err := st.CreateSkillCommand(ctx, old); err != nil {
		t.Fatal(err)
	}
	n, err := st.ExpireSkillCommands(ctx, now)
	if err != nil || n != 1 {
		t.Fatalf("expired %d %v", n, err)
	}
	if st.skillCmds["skc_old"].Status != domain.SkillExpired || st.skillCmds["skc_old"].Content != "" {
		t.Fatalf("old command %+v", st.skillCmds["skc_old"])
	}
	if st.skillCmds["skc_new"].Content != "token=live" || st.skillCmds["skc_new"].Status != domain.SkillPending {
		t.Fatalf("fresh command %+v", st.skillCmds["skc_new"])
	}
}
