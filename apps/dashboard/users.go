package main

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"sync"
	"time"
)

// The dashboard has a single account: the admin named by DASH_ADMIN_USER.
// There are no other users and no roles.

var (
	userNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{2,31}$`)

	errUserNotFound = errors.New("user not found")
	errNoUserStore  = errors.New("password change is not configured (DASH_USERS_FILE)")
	errStepUpStale  = errors.New("account changed; repeat the action")
)

const (
	minPasswordLen = 12
	maxPasswordLen = 256
)

func validPassword(p string) bool { return len(p) >= minPasswordLen && len(p) <= maxPasswordLen }

// user is one dashboard login. Hash is a PBKDF2 string (see hashPassword).
type user struct {
	Name     string    `json:"name"`
	Hash     string    `json:"hash"`
	Disabled bool      `json:"disabled,omitempty"`
	Created  time.Time `json:"created"`
	// Gen changes whenever the hash or the disabled flag changes. A step-up
	// proof is the gen observed at verification and is rejected once it moves.
	Gen uint64 `json:"gen,omitempty"`
}

// userView is the safe projection returned to the browser (never the hash).
type userView struct {
	Name     string    `json:"name"`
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
		users: map[string]*user{name: {Name: name, Hash: hash, Created: time.Now()}},
		dummy: hash,
	}
}

// openUsers loads path, or creates it seeded with the admin built from
// seedHash (the DASH_PASSWORD_HASH bootstrap) when it does not exist yet. Only
// the account named seedName is kept; any other entry in an older file is
// ignored and cannot sign in.
func openUsers(path, seedName, seedHash string) (*userStore, error) {
	us := &userStore{path: path, users: map[string]*user{}, dummy: seedHash}
	raw, err := os.ReadFile(path)
	switch {
	case err == nil:
		var list []user
		ignored := map[string]bool{}
		if err := json.Unmarshal(raw, &list); err != nil {
			return nil, fmt.Errorf("users file %s: %w", path, err)
		}
		for i := range list {
			u := list[i]
			if !userNameRe.MatchString(u.Name) {
				return nil, fmt.Errorf("users file: invalid entry %q", u.Name)
			}
			if _, _, _, err := parseHash(u.Hash); err != nil {
				return nil, fmt.Errorf("users file: user %q: %w", u.Name, err)
			}
			if us.users[u.Name] != nil || (u.Name != seedName && ignored[u.Name]) {
				return nil, fmt.Errorf("users file: duplicate user %q", u.Name)
			}
			if u.Name != seedName {
				ignored[u.Name] = true
				slog.Warn("users file: ignoring an account other than the admin", "user", u.Name)
				continue
			}
			us.users[u.Name] = &u
		}
	case errors.Is(err, os.ErrNotExist):
		if !userNameRe.MatchString(seedName) {
			return nil, fmt.Errorf("DASH_ADMIN_USER %q is not a valid user name", seedName)
		}
		us.users[seedName] = &user{Name: seedName, Hash: seedHash, Created: time.Now()}
		if err := us.saveLocked(); err != nil {
			return nil, err
		}
	default:
		return nil, err
	}
	if !us.hasEnabledAdminLocked() {
		return nil, errors.New("users file has no enabled admin account; fix it or remove it to re-seed from DASH_PASSWORD_HASH")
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
		if !u.Disabled {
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

// lookup returns the stored hash for a login attempt. Unknown and
// disabled users yield the dummy hash so the caller's PBKDF2 time is the same.
func (s *userStore) credentials(name string) (hash string, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.users[name]
	if u == nil || u.Disabled {
		return s.dummy, false
	}
	return u.Hash, true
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
	return userView{Name: u.Name, Disabled: u.Disabled, Created: u.Created}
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
	s.bumpCreds(snap)
	if err := s.saveLocked(); err != nil {
		restore()
		return err
	}
	return nil
}

// bumpCreds advances Gen for a new user or for a hash or disabled-flag change.
// Callers hold s.mu. snap is the state from before the mutation.
func (s *userStore) bumpCreds(snap map[string]user) {
	for name, u := range s.users {
		old, ok := snap[name]
		if !ok || old.Hash != u.Hash || old.Disabled != u.Disabled {
			u.Gen++
		}
	}
}

// credentialProof is the hash and generation step-up verifies. Disabled and
// unknown users return the dummy hash and ok false, like credentials.
func (s *userStore) credentialProof(name string) (hash string, gen uint64, ok bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	u := s.users[name]
	if u == nil || u.Disabled {
		return s.dummy, 0, false
	}
	return u.Hash, u.Gen, true
}

// proofOK reports whether actor still has the generation step-up verified.
// Callers hold s.mu.
func (s *userStore) proofOK(actor string, gen uint64) error {
	u := s.users[actor]
	if u == nil || u.Disabled || u.Gen != gen {
		return errStepUpStale
	}
	return nil
}

// whileCurrent runs commit while actor's step-up proof still matches.
// commit must not lock s.mu.
func (s *userStore) whileCurrent(actor string, gen uint64, commit func() error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.proofOK(actor, gen); err != nil {
		return err
	}
	return commit()
}

func (s *userStore) updateAs(actor string, gen uint64, name string, f func(u *user)) error {
	return s.mutate(func() error {
		if err := s.proofOK(actor, gen); err != nil {
			return err
		}
		u := s.users[name]
		if u == nil {
			return errUserNotFound
		}
		f(u)
		return nil
	})
}
