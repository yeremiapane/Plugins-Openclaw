package main

import (
	"strings"
	"testing"
)

func TestEdgeWriteForwardsTokenOnceAndSignsTheAction(t *testing.T) {
	hub, calls := writeHub(t, 200, `{"status":"pending","peerNote":"tetap"}`)
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	body := `{"mode":"domain","domain":"hub.example.com","token":"abcdEFGH_1234","password":"correct-horse-battery"}`
	w := post(s, "/api/hub/edge", body, csrf, ck, true)
	if w.Code != 200 {
		t.Fatalf("code %d %s", w.Code, w.Body)
	}
	if len(*calls) != 1 {
		t.Fatalf("calls %d", len(*calls))
	}
	c := (*calls)[0]
	if c.method != "PUT" || c.path != "/v1/admin/edge" {
		t.Fatalf("upstream %+v", c)
	}
	if _, ok := c.body["token"]; !ok {
		t.Fatal("token was not forwarded")
	}
	if _, ok := c.body["liveGuard"]; !ok {
		t.Fatal("proof missing")
	}
	if _, ok := c.body["password"]; ok {
		t.Fatal("password was forwarded to the hub")
	}
	if string(c.body["dashboardUser"]) != `"admin"` {
		t.Fatalf("dashboard user = %s", c.body["dashboardUser"])
	}
	if strings.Contains(w.Body.String(), "abcdEFGH_1234") {
		t.Fatal("response echoed the token")
	}
}

func TestEdgeWriteRejectsAWrongPassword(t *testing.T) {
	hub, calls := writeHub(t, 200, `{"status":"pending"}`)
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	w := post(s, "/api/hub/edge", `{"mode":"ngrok","domain":"","token":"","password":"wrong-password-xx"}`, csrf, ck, true)
	if w.Code != 403 {
		t.Fatalf("code %d %s", w.Code, w.Body)
	}
	if len(*calls) != 0 {
		t.Fatal("hub was called")
	}
}

func TestPolicyWriteRejectsANonAdmin(t *testing.T) {
	hub, calls := writeHub(t, 200, `{"status":"ok"}`)
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	s.users.mu.Lock()
	s.users.users["admin"].Role = roleOperator
	s.users.mu.Unlock()
	w := post(s, "/api/hub/policy", `{}`, csrf, ck, true)
	if w.Code != 403 {
		t.Fatalf("code %d %s", w.Code, w.Body)
	}
	if len(*calls) != 0 {
		t.Fatal("hub was called")
	}
}

func TestEdgeWriteRejectsACrossOriginRequest(t *testing.T) {
	hub, calls := writeHub(t, 200, `{"status":"pending"}`)
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	w := post(s, "/api/hub/edge", `{"mode":"ngrok","password":"correct-horse-battery"}`, csrf, ck, false)
	if w.Code != 403 || !strings.Contains(w.Body.String(), "cross-origin") {
		t.Fatalf("code %d %s", w.Code, w.Body)
	}
	if len(*calls) != 0 {
		t.Fatal("hub was called")
	}
}

func TestEdgeWriteSurfacesHubRejection(t *testing.T) {
	body := `{"mode":"ngrok","domain":"","token":"","password":"correct-horse-battery"}`
	hub400, _ := writeHub(t, 400, `{"status":400,"title":"mode must be ngrok or domain"}`)
	s, _ := writeServer(t, hub400.URL)
	ck, csrf := login(t, s)
	w := post(s, "/api/hub/edge", body, csrf, ck, true)
	if w.Code != 400 || !strings.Contains(w.Body.String(), "mode must be ngrok or domain") {
		t.Fatalf("400 passthrough %d %s", w.Code, w.Body)
	}
	hub403, _ := writeHub(t, 403, `{"status":403,"title":"forbidden"}`)
	s, _ = writeServer(t, hub403.URL)
	ck, csrf = login(t, s)
	w = post(s, "/api/hub/edge", body, csrf, ck, true)
	if w.Code != 502 || !strings.Contains(w.Body.String(), "HUB_DASHBOARD_PUBLIC_KEY") {
		t.Fatalf("403 mapping %d %s", w.Code, w.Body)
	}
}

func TestPolicyWriteRejectsAnUnknownField(t *testing.T) {
	hub, calls := writeHub(t, 200, `{"status":"ok"}`)
	s, _ := writeServer(t, hub.URL)
	ck, csrf := login(t, s)
	w := post(s, "/api/hub/policy", `{"logLevel":"info","extra":"x"}`, csrf, ck, true)
	if w.Code != 400 {
		t.Fatalf("code %d", w.Code)
	}
	if len(*calls) != 0 {
		t.Fatal("hub was called")
	}
}
