package main

import (
	"strings"
	"testing"
)

const layoutJSON = `{"positions":{"owner":{"x":10,"y":20},"a:support":{"x":300.5,"y":-40}},"showConvs":true,"top":6,"localAgents":["zz-x"],"showHidden":true}`

func TestLayoutSavedPerAccountAndSurvivesRestart(t *testing.T) {
	hub, _ := writeHub(t, 200, `{}`)
	s, _ := userServer(t, hub.URL, true)
	a, _ := loginAs(t, s, "admin", adminPW)
	if w := do(s, "GET", "/api/me/layout", "", nil, a.ck); w.Code != 200 || !strings.Contains(w.Body.String(), `"saved":false`) {
		t.Fatalf("empty: %d %s", w.Code, w.Body)
	}
	if w := post(s, "/api/me/layout", layoutJSON, a.csrf, a.ck, true); w.Code != 200 {
		t.Fatalf("save: %d %s", w.Code, w.Body)
	}
	// A second login (another browser) of the same account sees it.
	b, _ := loginAs(t, s, "admin", adminPW)
	w := do(s, "GET", "/api/me/layout", "", nil, b.ck)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"a:support":{"x":300.5,"y":-40}`) || !strings.Contains(w.Body.String(), `"showConvs":true`) {
		t.Fatalf("second browser: %d %s", w.Code, w.Body)
	}
	// A restart reloads it from the file.
	var s2 server
	s2.layouts.load(layoutFilePath(s.cfg.UsersFile))
	if v, ok := s2.layouts.get("admin"); !ok || v.Positions["owner"].X != 10 || v.Top != 6 {
		t.Fatalf("after restart: %v %v", v, ok)
	}
	if _, ok := s2.layouts.get("someone-else"); ok {
		t.Fatal("layout leaked to another account")
	}
}

func TestLayoutRejectsBadInput(t *testing.T) {
	hub, _ := writeHub(t, 200, `{}`)
	s, _ := userServer(t, hub.URL, true)
	a, _ := loginAs(t, s, "admin", adminPW)
	for _, body := range []string{
		`{"positions":{"owner":{"x":1e12,"y":0}}}`,
		`{"positions":{"":{"x":1,"y":0}}}`,
		`{"top":99}`,
		`{"localAgents":["Bad Agent"]}`,
		`{"extra":1}`,
	} {
		if w := post(s, "/api/me/layout", body, a.csrf, a.ck, true); w.Code != 400 {
			t.Fatalf("%s: %d", body, w.Code)
		}
	}
	if w := post(s, "/api/me/layout", layoutJSON, a.csrf, a.ck, false); w.Code != 403 {
		t.Fatalf("cross-origin: %d", w.Code)
	}
	if w := post(s, "/api/me/layout", layoutJSON, "wrong", a.ck, true); w.Code != 403 {
		t.Fatalf("bad csrf: %d", w.Code)
	}
}
