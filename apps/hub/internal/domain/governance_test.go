package domain

import (
	"strings"
	"testing"
	"time"
)

func TestGovernanceNormalize(t *testing.T) {
	g, err := Governance{ApprovedSkills: []string{" b ", "a", "A", ""}, ApprovedModels: []string{"claude-x"}, AuditRetentionDays: 30}.Normalize()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(g.ApprovedSkills, ",") != "a,b" {
		t.Fatalf("skills must be trimmed, de-duplicated and sorted: %v", g.ApprovedSkills)
	}
	for _, bad := range []Governance{
		{ApprovedSkills: []string{"has space"}},
		{ApprovedModels: []string{"-lead"}},
		{AuditRetentionDays: 3},
		{MessageRetentionDays: MaxRetentionDays + 1},
		{ApprovedSkills: make([]string, MaxGovernanceListItems+1)},
	} {
		if bad.ApprovedSkills != nil && len(bad.ApprovedSkills) > 100 {
			for i := range bad.ApprovedSkills {
				bad.ApprovedSkills[i] = "s" + strings.Repeat("x", i%7) + string(rune('a'+i%26)) + strings.Repeat("y", i/26+1)
			}
		}
		if _, err := bad.Normalize(); err == nil {
			t.Errorf("must refuse %+v", bad)
		}
	}
}

func TestGovernanceDrift(t *testing.T) {
	agents := []AgentInfo{
		{ID: "main", Runtime: "openclaw", Model: "claude-opus", Skills: []SkillInfo{{Name: "weather"}, {Name: "shell"}}},
		{ID: "side", Model: "gpt-x"},
	}
	if d := (Governance{}).Drift("owner", agents); len(d) != 0 {
		t.Fatalf("nothing approved means nothing enforced: %v", d)
	}
	d := Governance{ApprovedSkills: []string{"Weather"}, ApprovedModels: []string{"claude-opus"}}.Drift("peer_1", agents)
	if len(d) != 2 {
		t.Fatalf("want the shell skill and the gpt-x model, got %+v", d)
	}
	if d[0].Kind != "skill" || d[0].Name != "shell" || d[1].Kind != "model" || d[1].Name != "gpt-x" || d[1].Subject != "peer_1" {
		t.Fatalf("drift: %+v", d)
	}
	if got := (Governance{ApprovedModels: []string{"x"}}).Drift("owner", []AgentInfo{{ID: "u"}}); len(got) != 0 {
		t.Fatal("an agent that reports no model is not flagged")
	}
}

func TestMask(t *testing.T) {
	cases := map[string]string{
		"mail jane.doe@example.com now":            "mail j***@example.com now",
		"call +62 878 9111 8222 please":            "call ***8222 please",
		"key sk_0123456789abcdef0123456789abcdef!": "key sk_0***!",
		"peer_abc conv_xyz 12345":                  "peer_abc conv_xyz 12345",
	}
	for in, want := range cases {
		if got := Mask(in); got != want {
			t.Errorf("Mask(%q) = %q, want %q", in, got, want)
		}
	}
	if got := Mask("a@b.co"); got != "a***@b.co" {
		t.Errorf("short email: %q", got)
	}
}

func TestLinkPolicy(t *testing.T) {
	p, err := LinkPolicy{MaxQuestionBytes: 100, AllowedMimeTypes: []string{"Image/*", "text/plain", "text/plain"}}.Normalize()
	if err != nil {
		t.Fatal(err)
	}
	if !p.AllowsMime("image/png") || !p.AllowsMime("text/plain; charset=utf-8") || p.AllowsMime("application/zip") {
		t.Fatalf("mime matching: %+v", p.AllowedMimeTypes)
	}
	if _, err := (LinkPolicy{MaxQuestionBytes: 5}).Normalize(); err == nil {
		t.Error("a 5 byte question limit is useless and must be refused")
	}
	if _, err := (LinkPolicy{ActiveHours: &ActiveHours{Start: "25:00", End: "10:00", Timezone: "UTC"}}).Normalize(); err == nil {
		t.Error("bad time must be refused")
	}
	if _, err := (LinkPolicy{ActiveHours: &ActiveHours{Start: "08:00", End: "10:00", Timezone: "Nowhere/City"}}).Normalize(); err == nil {
		t.Error("unknown zone must be refused")
	}
	day := LinkPolicy{ActiveHours: &ActiveHours{Start: "09:00", End: "17:00", Timezone: "Asia/Jakarta", Days: []int{1, 2, 3, 4, 5}}}
	mon10 := time.Date(2026, 12, 14, 3, 0, 0, 0, time.UTC) // Monday 10:00 Jakarta
	if !day.ActiveAt(mon10) || day.ActiveAt(mon10.Add(9*time.Hour)) || day.ActiveAt(mon10.Add(5*24*time.Hour)) {
		t.Error("business hours window")
	}
	night := LinkPolicy{ActiveHours: &ActiveHours{Start: "22:00", End: "06:00", Timezone: "UTC", Days: []int{5}}}
	fri23 := time.Date(2026, 12, 18, 23, 0, 0, 0, time.UTC)
	if !night.ActiveAt(fri23) || !night.ActiveAt(fri23.Add(5*time.Hour)) || night.ActiveAt(fri23.Add(24*time.Hour)) {
		t.Error("an overnight window belongs to the day it started on")
	}
	if (LinkPolicy{ActiveHours: &ActiveHours{Start: "09:00", End: "17:00", Timezone: "Bad/Zone"}}).ActiveAt(mon10) {
		t.Error("an unreadable zone fails closed")
	}
}
