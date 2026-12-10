package main

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func testHash(t *testing.T) string {
	t.Helper()
	h, err := hashPassword("correct-horse-battery")
	if err != nil {
		t.Fatal(err)
	}
	return h
}

func TestUsersSeedPersistReload(t *testing.T) {
	path := filepath.Join(t.TempDir(), "users.json")
	h := testHash(t)
	us, err := openUsers(path, "admin", h)
	if err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(path); err != nil || fi.Size() == 0 {
		t.Fatalf("seed not persisted: %v", err)
	}
	if err := us.add("sari", h, roleOperator); err != nil {
		t.Fatal(err)
	}
	if err := us.add("sari", h, roleViewer); !errors.Is(err, errUserExists) {
		t.Fatalf("duplicate = %v", err)
	}
	// reload from disk: both users, roles intact, hash never exposed by views
	us2, err := openUsers(path, "ignored", "")
	if err != nil {
		t.Fatal(err)
	}
	if v := us2.list(); len(v) != 2 || v[1].Name != "sari" || v[1].Role != roleOperator {
		t.Fatalf("reload = %+v", v)
	}
	if _, role, ok := us2.credentials("sari"); !ok || role != roleOperator {
		t.Fatalf("credentials = %v %v", role, ok)
	}
}

func TestUsersCredentialsUnknownAndDisabled(t *testing.T) {
	us, err := openUsers(filepath.Join(t.TempDir(), "u.json"), "admin", testHash(t))
	if err != nil {
		t.Fatal(err)
	}
	h := testHash(t)
	_ = us.add("budi", h, roleViewer)
	_ = us.update("budi", func(u *user) { u.Disabled = true })
	for _, n := range []string{"budi", "nobody"} {
		hash, _, ok := us.credentials(n)
		if ok || hash == "" {
			t.Fatalf("%s: ok=%v hash-empty=%v (must return a dummy hash and ok=false)", n, ok, hash == "")
		}
	}
}

func TestUsersLastAdminProtected(t *testing.T) {
	us, _ := openUsers(filepath.Join(t.TempDir(), "u.json"), "admin", testHash(t))
	if err := us.remove("admin"); !errors.Is(err, errLastAdmin) {
		t.Fatalf("remove last admin = %v", err)
	}
	if err := us.update("admin", func(u *user) { u.Disabled = true }); !errors.Is(err, errLastAdmin) {
		t.Fatalf("disable last admin = %v", err)
	}
	if err := us.update("admin", func(u *user) { u.Role = roleViewer }); !errors.Is(err, errLastAdmin) {
		t.Fatalf("demote last admin = %v", err)
	}
	// state must be unchanged after the refused mutations
	if v, _ := us.get("admin"); v.Role != roleAdmin || v.Disabled {
		t.Fatalf("admin changed despite refusal: %+v", v)
	}
	// with a second admin the first can go
	_ = us.add("second", testHash(t), roleAdmin)
	if err := us.remove("admin"); err != nil {
		t.Fatalf("remove with 2 admins: %v", err)
	}
}

func TestStaticUsersRefuseMutation(t *testing.T) {
	us := newStaticUsers("admin", testHash(t))
	if err := us.add("x-user", testHash(t), roleViewer); !errors.Is(err, errNoUserStore) {
		t.Fatalf("static add = %v", err)
	}
	if _, role, ok := us.credentials("admin"); !ok || role != roleAdmin {
		t.Fatal("static admin must authenticate")
	}
}

func TestUsersFileRejectsJunk(t *testing.T) {
	dir := t.TempDir()
	for name, content := range map[string]string{
		"bad json": `{`,
		"bad role": `[{"name":"abc","role":"root","hash":"x"}]`,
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

func TestRolesAndValidation(t *testing.T) {
	if !(roleRank(roleAdmin) > roleRank(roleOperator) && roleRank(roleOperator) > roleRank(roleViewer) && roleRank(roleViewer) > roleRank("")) {
		t.Fatal("role ranks out of order")
	}
	for _, bad := range []string{"", "ab", "Admin", "a b", "-abc", "a/b", "waytoolongusernamewaytoolongusername1"} {
		if userNameRe.MatchString(bad) {
			t.Fatalf("%q must be rejected", bad)
		}
	}
	if validPassword("short") || !validPassword("long-enough-pw!") {
		t.Fatal("password policy")
	}
}
