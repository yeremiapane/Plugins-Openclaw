package main

import (
	"context"
	"testing"

	"github.com/openclaw/superlink/hub/internal/admincfg"
	"github.com/openclaw/superlink/hub/internal/config"
	"github.com/openclaw/superlink/hub/internal/enrollment"
)

func TestPanelSettingsRequiresTheDashboardKey(t *testing.T) {
	ctrl := &admincfg.Controller{}
	base := config.Config{DatabaseURL: "postgres://db", AdminBindAddr: "127.0.0.1:9443"}
	if panelSettings(base, ctrl) != nil {
		t.Fatal("settings routes mounted without a dashboard key")
	}
	base.DashboardPublicKey = "not-a-real-key"
	if panelSettings(base, ctrl) != ctrl {
		t.Fatal("settings routes missing")
	}
	if panelSettings(base, nil) != nil {
		t.Fatal("nil controller mounted")
	}
}

func TestDashboardGuardOnlyAllowsDashboardActions(t *testing.T) {
	spy := &spyGuard{}
	g := actionAllowlistGuard{inner: spy}
	for _, act := range []string{"conversation.initiate", "conversation.ask", "clarification.answer", "attachment.upload", "pairing.approve.other", ""} {
		if g.VerifyLiveGuard(context.Background(), "o", "t", enrollment.GuardBinding{Action: act}) {
			t.Fatalf("%q must not be authorisable by the dashboard key", act)
		}
	}
	if spy.calls != 0 {
		t.Fatal("a refused action must not reach the inner guard")
	}
	for _, act := range []string{"invite.revoke", "peer.purge", "peer.revoke", "admin.policy", "admin.edge", "skill.manage"} {
		if !dashboardActions[act] {
			t.Fatalf("%q must be a dashboard action", act)
		}
	}
	for act := range dashboardActions {
		if !g.VerifyLiveGuard(context.Background(), "o", "t", enrollment.GuardBinding{Action: act}) {
			t.Fatalf("%q should pass through", act)
		}
	}
}

type spyGuard struct{ calls int }

func (s *spyGuard) VerifyLiveGuard(context.Context, string, string, enrollment.GuardBinding) bool {
	s.calls++
	return true
}
