//go:build integration

package postgres

import (
	"context"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestSkillCommandQueue(t *testing.T) {
	store := openTestStore(t)
	ctx := context.Background()
	owner := mustCreateOwner(t, ctx, store)
	t.Cleanup(func() {
		_, _ = store.q.Exec(context.Background(), `DELETE FROM skill_commands WHERE owner_id=$1`, owner.ID)
	})
	now := time.Now().UTC()
	mk := func(id string, age time.Duration) domain.SkillCommand {
		return domain.SkillCommand{ID: id, OwnerID: owner.ID, AgentID: "claude-code", Runtime: "claude", Op: "put", Skill: "notes", Content: "---\nname: notes\n---", CreatedAt: now.Add(-age)}
	}
	for _, c := range []domain.SkillCommand{mk("skc_fresh", 0), mk("skc_old", 2*domain.SkillCommandTTL)} {
		if err := store.CreateSkillCommand(ctx, c); err != nil {
			t.Fatal(err)
		}
	}
	if got, _ := store.ClaimSkillCommands(ctx, owner.ID, "", "codex", now); len(got) != 0 {
		t.Fatalf("other runtime claimed %v", got)
	}
	got, err := store.ClaimSkillCommands(ctx, owner.ID, "", "claude", now)
	if err != nil || len(got) != 1 || got[0].ID != "skc_fresh" || got[0].Content == "" {
		t.Fatalf("claim = %v, %v", got, err)
	}
	if again, _ := store.ClaimSkillCommands(ctx, owner.ID, "", "claude", now); len(again) != 0 {
		t.Fatal("claimed twice")
	}
	if ok, _ := store.FinishSkillCommand(ctx, owner.ID, "other_peer", "skc_fresh", true, "x", "", now); ok {
		t.Fatal("wrong target finished a command")
	}
	if ok, err := store.FinishSkillCommand(ctx, owner.ID, "", "skc_fresh", true, "written", "", now); !ok || err != nil {
		t.Fatalf("finish = %v, %v", ok, err)
	}
	list, _ := store.ListSkillCommands(ctx, owner.ID, 10)
	byID := map[string]domain.SkillCommand{}
	for _, c := range list {
		byID[c.ID] = c
	}
	if byID["skc_fresh"].Status != "done" || byID["skc_old"].Status != "expired" || byID["skc_fresh"].Content != "" {
		t.Fatalf("list = %+v", byID)
	}
}
