package inmem

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

func TestGovernanceRoundTrip(t *testing.T) {
	st := New()
	ctx := context.Background()
	g, err := st.GetGovernance(ctx, "own_1")
	if err != nil || len(g.ApprovedSkills) != 0 || g.MaskExports {
		t.Fatalf("a fresh owner enforces nothing: %+v %v", g, err)
	}
	want := domain.Governance{ApprovedSkills: []string{"a"}, AuditRetentionDays: 30, MaskExports: true}
	if err := st.PutGovernance(ctx, "own_1", want); err != nil {
		t.Fatal(err)
	}
	got, _ := st.GetGovernance(ctx, "own_1")
	if got.AuditRetentionDays != 30 || !got.MaskExports || got.ApprovedSkills[0] != "a" {
		t.Fatalf("round trip: %+v", got)
	}
	if other, _ := st.GetGovernance(ctx, "own_2"); other.MaskExports {
		t.Fatal("one owner's policy must not leak to another")
	}
}

func TestLinkPolicyStoredAndKeptOnReSet(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now().UTC()
	l, ok := domain.NewPeerLink("own_1", "peer_a", "peer_b", domain.LinkBoth, now)
	if !ok {
		t.Fatal("link")
	}
	if _, err := st.PutLink(ctx, "own_1", l); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SetLinkPolicy(ctx, "own_1", l.ID, domain.LinkPolicy{MaxMessagesPerHour: 4}); err != nil {
		t.Fatal(err)
	}
	// Changing who may start must not wipe the limits the admin set.
	again, _ := domain.NewPeerLink("own_1", "peer_a", "peer_b", domain.LinkAToB, now)
	saved, err := st.PutLink(ctx, "own_1", again)
	if err != nil || saved.Policy.MaxMessagesPerHour != 4 {
		t.Fatalf("policy must survive a direction change: %+v %v", saved.Policy, err)
	}
	if _, err := st.SetLinkPolicy(ctx, "own_1", "link_nope", domain.LinkPolicy{}); err == nil {
		t.Fatal("unknown link")
	}
	if _, err := st.SetLinkPolicy(ctx, "own_2", l.ID, domain.LinkPolicy{}); err == nil {
		t.Fatal("another owner's link looks missing")
	}
}

func TestRetentionPurgeAndRedact(t *testing.T) {
	st := New()
	ctx := context.Background()
	now := time.Now().UTC()
	old, fresh := now.AddDate(0, 0, -100), now.AddDate(0, 0, -1)
	for _, e := range []domain.AuditEvent{
		{ID: "aud_old", ActorID: "x", Action: "a", Decision: "allow", HappenedAt: old},
		{ID: "aud_new", ActorID: "x", Action: "a", Decision: "deny", HappenedAt: fresh},
	} {
		_ = st.Audit().Append(ctx, e)
	}
	n, err := st.PurgeAuditBefore(ctx, now.AddDate(0, 0, -30))
	if err != nil || n != 1 || st.AuditLen() != 1 {
		t.Fatalf("purge: %d %v len=%d", n, err, st.AuditLen())
	}

	st.conversations["c_closed"] = domain.Conversation{ID: "c_closed", OwnerID: "own_1", Status: domain.ConversationClosed, TopicKey: "where is the spare key"}
	st.conversations["c_open"] = domain.Conversation{ID: "c_open", OwnerID: "own_1", Status: domain.ConversationActive}
	st.conversations["c_other"] = domain.Conversation{ID: "c_other", OwnerID: "own_2", Status: domain.ConversationClosed}
	body := json.RawMessage(`{"text":"secret","attachments":[]}`)
	for id, c := range map[string]string{"m_old": "c_closed", "m_active": "c_open", "m_other": "c_other", "m_fresh": "c_closed"} {
		at := old
		if id == "m_fresh" {
			at = fresh
		}
		st.messages[id] = domain.Message{ID: id, ConversationID: c, BodyJSON: body, CreatedAt: at}
	}
	cut := now.AddDate(0, 0, -30)
	n, err = st.RedactMessagesBefore(ctx, "own_1", cut)
	if err != nil || n != 1 {
		t.Fatalf("redact: %d %v", n, err)
	}
	if !strings.Contains(string(st.messages["m_old"].BodyJSON), domain.RetentionMarker) || strings.Contains(string(st.messages["m_old"].BodyJSON), "secret") {
		t.Fatalf("old message must lose its text: %s", st.messages["m_old"].BodyJSON)
	}
	if st.conversations["c_closed"].TopicKey != domain.RetentionMarker {
		t.Fatalf("topic = %q", st.conversations["c_closed"].TopicKey)
	}
	for _, id := range []string{"m_active", "m_other", "m_fresh"} {
		if !strings.Contains(string(st.messages[id].BodyJSON), "secret") {
			t.Errorf("%s must be untouched", id)
		}
	}
	if n, _ := st.RedactMessagesBefore(ctx, "own_1", cut); n != 0 {
		t.Fatalf("running twice must not recount: %d", n)
	}
}

func TestAuditFilterDecisionAndTarget(t *testing.T) {
	st := New()
	ctx := context.Background()
	t1, t2 := "t1", "t2"
	now := time.Now().UTC()
	for i, e := range []domain.AuditEvent{
		{ID: "a1", ActorID: "x", Action: "link.ask", TargetID: &t1, Decision: "allow", HappenedAt: now},
		{ID: "a2", ActorID: "x", Action: "link.ask", TargetID: &t2, Decision: "deny", HappenedAt: now.Add(time.Second)},
	} {
		_ = i
		_ = st.Audit().Append(ctx, e)
	}
	got, _ := st.List(ctx, domain.AuditFilter{Decision: "deny"})
	if len(got) != 1 || got[0].ID != "a2" {
		t.Fatalf("decision filter: %+v", got)
	}
	got, _ = st.List(ctx, domain.AuditFilter{Target: "t1"})
	if len(got) != 1 || got[0].ID != "a1" {
		t.Fatalf("target filter: %+v", got)
	}
}
