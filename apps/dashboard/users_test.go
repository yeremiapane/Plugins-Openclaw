package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func testHash(t *testing.T) string {
	t.Helper()
	h, err := hashPassword("correct-horse-battery")
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func TestStepUpProofRejectsStalePassword(t *testing.T) {
	path := filepath.Join(t.TempDir(), "users.json")
	h := testHash(t)
	us, err := openUsers(path, "admin", h)
	if err != nil {
		t.Fatal(err)
	}
	_, gen, ok := us.credentialProof("admin")
	if !ok {
		t.Fatal("admin proof")
	}
	reset, err := hashPassword("replacement-password")
	if err != nil {
		t.Fatal(err)
	}
	if err := us.mutate(func() error { us.users["admin"].Hash = reset; return nil }); err != nil {
		t.Fatal(err)
	}
	err = us.updateAs("admin", gen, "admin", func(u *user) { u.Hash = h })
	if !errors.Is(err, errStepUpStale) {
		t.Fatalf("stale step-up = %v", err)
	}
	_, now, ok := us.credentialProof("admin")
	if !ok || now == gen {
		t.Fatalf("gen after reset = %d ok=%v", now, ok)
	}
	if err := us.updateAs("admin", now, "sari", func(u *user) { u.Hash = h }); !errors.Is(err, errUserNotFound) {
		t.Fatalf("fresh proof should pass the account check, got %v", err)
	}
}

func TestSetIdleDropsSessionsAlreadyExpired(t *testing.T) {
	s := newSessions(time.Hour, time.Minute, 5, time.Minute)
	start := time.Unix(1_000, 0)
	s.now = func() time.Time { return start }
	cookie, _ := s.create("admin")
	s.now = func() time.Time { return start.Add(2 * time.Minute) }
	s.setIdle(time.Hour)
	if _, _, ok := s.get(cookie); ok {
		t.Fatal("raising the idle limit revived a session that was already idle")
	}
}

func TestStaticUsersRefuseMutation(t *testing.T) {
	us := newStaticUsers("admin", testHash(t))
	if err := us.mutate(func() error { return nil }); !errors.Is(err, errNoUserStore) {
		t.Fatalf("static mutation = %v", err)
	}
	if _, ok := us.credentials("admin"); !ok {
		t.Fatal("static admin must authenticate")
	}
}

func TestUsersFileRejectsJunk(t *testing.T) {
	dir := t.TempDir()
	for name, content := range map[string]string{
		"bad json": `{`,
		"bad hash": `[{"name":"abc","role":"admin","hash":"nope"}]`,
		"bad name": `[{"name":"A B","role":"admin","hash":"x"}]`,
		"no admin": `[]`,
		"all gone": `[{"name":"abc","role":"viewer","hash":"` + testHash(t) + `"}]`,
	} {
		p := filepath.Join(dir, name+".json")
		_ = os.WriteFile(p, []byte(content), 0o600)
		if _, err := openUsers(p, "admin", ""); err == nil {
			t.Fatalf("%s: expected error", name)
		}
	}
}

func TestUsersSeedPersistReloadAndCredentials(t *testing.T) {
	path := filepath.Join(t.TempDir(), "users.json")
	h := testHash(t)
	us, err := openUsers(path, "admin", h)
	if err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(path); err != nil || fi.Size() == 0 {
		t.Fatalf("seed not persisted: %v", err)
	}
	us2, err := openUsers(path, "admin", "")
	if err != nil {
		t.Fatal(err)
	}
	if hash, ok := us2.credentials("admin"); !ok || hash == "" {
		t.Fatal("admin must authenticate after a reload")
	}
	if hash, ok := us.credentials("nobody"); ok || hash == "" {
		t.Fatalf("unknown user: ok=%v hash-empty=%v (must return a dummy hash and ok=false)", ok, hash == "")
	}
}

func TestUserNameAndPasswordValidation(t *testing.T) {
	for _, bad := range []string{"", "ab", "Admin", "a b", "-abc", "a/b", "waytoolongusernamewaytoolongusername1"} {
		if userNameRe.MatchString(bad) {
			t.Fatalf("%q must be rejected", bad)
		}
	}
	if validPassword("short") || !validPassword("long-enough-pw!") {
		t.Fatal("password policy")
	}
}
