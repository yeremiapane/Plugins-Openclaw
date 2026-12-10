package main

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"sync"
	"time"
)

// Roles, lowest to highest privilege.
//
//	viewer   read everything (including per-peer logs), change nothing
//	operator viewer + invite / revoke / edit peer profile / decline pairing
//	admin    operator + approve pairings + manage dashboard users
const (
	roleViewer   = "viewer"
	roleOperator = "operator"
	roleAdmin    = "admin"
)

func roleRank(r string) int {
	switch r {
	case roleViewer:
		return 1
	case roleOperator:
		return 2
	case roleAdmin:
		return 3
	}
	return 0
}

func validRole(r string) bool { return roleRank(r) > 0 }

var (
	userNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,31}$`)

	errUserExists   = errors.New("user already exists")
	errUserNotFound = errors.New("user not found")
	errLastAdmin    = errors.New("at least one enabled admin must remain")
	errNoUserStore  = errors.New("user management is not configured (DASH_USERS_FILE)")
)

const (
	minPasswordLen = 12
	maxPasswordLen = 256
)

func validPassword(p string) bool { return len(p) >= minPasswordLen && len(p) <= maxPasswordLen }

// user is one dashboard login. Hash is a PBKDF2 string (see hashPassword).
type user struct {
	Name     string    `json:"name"`
	Role     string    `json:"role"`
	Hash     string    `json:"hash"`
	Disabled bool      `json:"disabled,omitempty"`
	Created  time.Time `json:"created"`
}

// userView is the safe projection returned to the browser (never the hash).
type userView struct {
	Name     string    `json:"name"`
	Role     string    `json:"role"`
	Disabled bool      `json:"disabled"`
	Created  time.Time `json:"created"`
}

// userStore keeps the dashboard's logins. With a file it persists atomically
// (0600, temp file + rename); without one it is a fixed in-memory set and all
// mutations are refused (legacy single-password mode).
type userStore struct {
	mu    sync.Mutex
	path  string
	users map[string]*user
	dummy string // verified against when the user is unknown (timing equaliser)
}

// newStaticUsers is the legacy mode: one admin from DASH_PASSWORD_HASH.
func newStaticUsers(name, hash string) *userStore {
	return &userStore{
		users: map[string]*user{name: {Name: name, Role: roleAdmin, Hash: hash, Created: time.Now()}},
		dummy: hash,
	}
}

// openUsers loads path, or creates it seeded with one admin built from
// seedHash (the DASH_PASSWORD_HASH bootstrap) when it does not exist yet.
func openUsers(path, seedName, seedHash string) (*userStore, error) {
	us := &userStore{path: path, users: map[string]*user{}, dummy: seedHash}
	raw, err := os.ReadFile(path)
	switch {
	case err == nil:
		var list []user
		if err := json.Unmarshal(raw, &list); err != nil {
			return nil, fmt.Errorf("users file %s: %w", path, err)
		}
		for i := range list {
			u := list[i]
			if !userNameRe.MatchString(u.Name) || !validRole(u.Role) {
				return nil, fmt.Errorf("users file: invalid entry %q", u.Name)
			}
			if _, _, _, err := parseHash(u.Hash); err != nil {
				return nil, fmt.Errorf("users file: user %q: %w", u.Name, err)
			}
			if us.users[u.Name] != nil {
				return nil, fmt.Errorf("users file: duplicate user %q", u.Name)
			}
			us.users[u.Name] = &u
		}
	case errors.Is(err, os.ErrNotExist):
		if !userNameRe.MatchString(seedName) {
			return nil, fmt.Errorf("DASH_ADMIN_USER %q is not a valid user name", seedName)
		}
		us.users[seedName] = &user{Name: seedName, Role: roleAdmin, Hash: seedHash, Created: time.Now()}
		if err := us.saveLocked(); err != nil {
			return nil, err
		}
	default:
		return nil, err
	}
	if !us.hasEnabledAdminLocked() {
		return nil, errors.New("users file has no enabled admin; fix it or remove it to re-seed from DASH_PASSWORD_HASH")
	}
	if us.dummy == "" {
		for _, u := range us.users {
			us.dummy = u.Hash
			break
		}
	}
	return us, nil
}

func (s *userStore) managed() bool { return s.path != "" }

func (s *userStore) hasEnabledAdminLocked() bool {
	for _, u := range s.users {
		if u.Role == roleAdmin && !u.Disabled {
			return true
		}
	}
	return false
}

// saveLocked writes the file atomically. Callers hold s.mu.
func (s *userStore) saveLocked() error {
	if s.path == "" {
		return errNoUserStore
	}
	list := make([]user, 0, len(s.users))
	for _, u := range s.users {
		list = append(list, *u)
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Name < list[j].Name })
	raw, err := json.MarshalIndent(list, "", "  ")
	if err != nil {
		return err
	}
	dir := filepath.Dir(s.path)
	tmp := filepath.Join(dir, fmt.Sprintf(".users-%x.tmp", randBytes(6)))
	f, err := os.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return err
	}
	_, werr := f.Write(raw)
	if werr == nil {
		werr = f.Sync() // durable before the rename replaces the old file
	}
	if cerr := f.Close(); werr == nil {
		werr = cerr
	}
	if werr != nil {
		_ = os.Remove(tmp)
		return werr
	}
	if err := os.Rename(tmp, s.path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func randBytes(n int) []byte {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return b
}

// lookup returns the stored hash and role for a login attempt. Unknown and
// disabled users yield the dummy hash so the caller's PBKDF2 time is the same.
func (s *userStore) credentials(name string) (hash, role string, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.users[name]
	if u == nil || u.Disabled {
		return s.dummy, "", false
	}
	return u.Hash, u.Role, true
}

func (s *userStore) get(name string) (userView, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.users[name]
	if u == nil {
		return userView{}, false
	}
	return viewOf(u), true
}

func viewOf(u *user) userView {
	return userView{Name: u.Name, Role: u.Role, Disabled: u.Disabled, Created: u.Created}
}

func (s *userStore) list() []userView {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]userView, 0, len(s.users))
	for _, u := range s.users {
		out = append(out, viewOf(u))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

// mutate runs f on a copy-on-fail basis: if f or the save fails, the previous
// state is restored so memory never diverges from the file.
func (s *userStore) mutate(f func() error) error {
	if !s.managed() {
		return errNoUserStore
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	snap := make(map[string]user, len(s.users))
	for k, v := range s.users {
		snap[k] = *v
	}
	restore := func() {
		s.users = make(map[string]*user, len(snap))
		for k, v := range snap {
			v := v
			s.users[k] = &v
		}
	}
	if err := f(); err != nil {
		restore()
		return err
	}
	if !s.hasEnabledAdminLocked() {
		restore()
		return errLastAdmin
	}
	if err := s.saveLocked(); err != nil {
		restore()
		return err
	}
	return nil
}

func (s *userStore) add(name, hash, role string) error {
	return s.mutate(func() error {
		if s.users[name] != nil {
			return errUserExists
		}
		s.users[name] = &user{Name: name, Role: role, Hash: hash, Created: time.Now()}
		return nil
	})
}

func (s *userStore) update(name string, f func(u *user)) error {
	return s.mutate(func() error {
		u := s.users[name]
		if u == nil {
			return errUserNotFound
		}
		f(u)
		return nil
	})
}

func (s *userStore) remove(name string) error {
	return s.mutate(func() error {
		if s.users[name] == nil {
			return errUserNotFound
		}
		delete(s.users, name)
		return nil
	})
}
