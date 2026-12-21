package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

const pbkdf2Iter = 600_000

// hashPassword returns "pbkdf2$<iter>$<salt>$<hash>" (PBKDF2-HMAC-SHA256).
func hashPassword(pw string) (string, error) {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return "", err
	}
	dk, err := pbkdf2.Key(sha256.New, pw, salt, pbkdf2Iter, 32)
	if err != nil {
		return "", err
	}
	e := base64.RawStdEncoding
	return fmt.Sprintf("pbkdf2$%d$%s$%s", pbkdf2Iter, e.EncodeToString(salt), e.EncodeToString(dk)), nil
}

func parseHash(s string) (iter int, salt, want []byte, err error) {
	p := strings.Split(s, "$")
	if len(p) != 4 || p[0] != "pbkdf2" {
		return 0, nil, nil, errors.New("bad hash format")
	}
	iter, err = strconv.Atoi(p[1])
	if err != nil || iter < 100_000 {
		return 0, nil, nil, errors.New("bad iteration count")
	}
	e := base64.RawStdEncoding
	if salt, err = e.DecodeString(p[2]); err != nil || len(salt) < 16 {
		return 0, nil, nil, errors.New("bad salt")
	}
	if want, err = e.DecodeString(p[3]); err != nil || len(want) != 32 {
		return 0, nil, nil, errors.New("bad hash")
	}
	return iter, salt, want, nil
}

func verifyPassword(encoded, pw string) bool {
	iter, salt, want, err := parseHash(encoded)
	if err != nil {
		return false
	}
	got, err := pbkdf2.Key(sha256.New, pw, salt, iter, 32)
	return err == nil && subtle.ConstantTimeCompare(got, want) == 1
}

type session struct {
	created, last time.Time
	csrf          string
	user          string
}

type failure struct {
	n     int
	until time.Time
}

// sessions is an in-memory store keyed by the SHA-256 of the cookie value, so
// a memory dump does not yield usable cookies. It also tracks login failures
// per source for lockout.
type sessions struct {
	mu       sync.Mutex
	m        map[[32]byte]*session
	ttl      time.Duration
	idle     time.Duration
	now      func() time.Time
	failures map[string]*failure
	maxFail  int
	lockout  time.Duration

	// file, when set, keeps live sessions across a dashboard restart. Only the hash of each cookie is stored.
	file      string
	lastSaved time.Time
}

type savedSession struct {
	Key     string    `json:"k"`
	Created time.Time `json:"c"`
	Last    time.Time `json:"l"`
	CSRF    string    `json:"t"`
	User    string    `json:"u"`
}

// persist writes the live sessions to disk. Must be called with s.mu held. Errors are ignored: a session that
// is not saved only costs a re-login after a restart.
func (s *sessions) persist() {
	if s.file == "" {
		return
	}
	now := s.now()
	list := make([]savedSession, 0, len(s.m))
	for k, v := range s.m {
		if !s.expired(v, now) {
			list = append(list, savedSession{Key: hex.EncodeToString(k[:]), Created: v.created, Last: v.last, CSRF: v.csrf, User: v.user})
		}
	}
	raw, err := json.Marshal(list)
	if err != nil {
		return
	}
	tmp := s.file + ".tmp"
	if os.WriteFile(tmp, raw, 0o600) == nil {
		_ = os.Rename(tmp, s.file)
	}
	s.lastSaved = now
}

// restore reloads sessions that are still inside both limits.
func (s *sessions) restore(file string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.file = file
	raw, err := os.ReadFile(file)
	if err != nil {
		return
	}
	var list []savedSession
	if json.Unmarshal(raw, &list) != nil {
		return
	}
	now := s.now()
	for _, e := range list {
		b, err := hex.DecodeString(e.Key)
		if err != nil || len(b) != 32 {
			continue
		}
		v := &session{created: e.Created, last: e.Last, csrf: e.CSRF, user: e.User}
		if s.expired(v, now) {
			continue
		}
		var k [32]byte
		copy(k[:], b)
		s.m[k] = v
	}
}

func newSessions(ttl, idle time.Duration, maxFail int, lockout time.Duration) *sessions {
	return &sessions{m: map[[32]byte]*session{}, failures: map[string]*failure{}, ttl: ttl, idle: idle,
		now: time.Now, maxFail: maxFail, lockout: lockout}
}

func randToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err) // no entropy: refuse to continue
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

// idleTTL and setIdle let an admin change the idle limit while running.
func (s *sessions) idleTTL() time.Duration {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.idle
}

func (s *sessions) setIdle(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for k, v := range s.m {
		if s.expired(v, now) {
			delete(s.m, k)
		}
	}
	s.idle = d
	s.persist()
}

// expired must be called with s.mu held.
func (s *sessions) expired(v *session, now time.Time) bool {
	return now.Sub(v.created) > s.ttl || now.Sub(v.last) > s.idle
}

func (s *sessions) create(user string) (cookie, csrf string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	for k, v := range s.m { // opportunistic purge
		if s.expired(v, now) {
			delete(s.m, k)
		}
	}
	cookie, csrf = randToken(), randToken()
	s.m[sha256.Sum256([]byte(cookie))] = &session{created: now, last: now, csrf: csrf, user: user}
	s.persist()
	return cookie, csrf
}

// get validates a cookie and refreshes its idle timer.
func (s *sessions) get(cookie string) (csrf, user string, ok bool) {
	if cookie == "" {
		return "", "", false
	}
	k := sha256.Sum256([]byte(cookie))
	s.mu.Lock()
	defer s.mu.Unlock()
	v, found := s.m[k]
	if !found {
		return "", "", false
	}
	now := s.now()
	if s.expired(v, now) {
		delete(s.m, k)
		return "", "", false
	}
	v.last = now
	if now.Sub(s.lastSaved) > time.Minute { // keep the saved "last seen" fresh without writing on every request
		s.persist()
	}
	return v.csrf, v.user, true
}

// destroyUser ends every session of a user, except the one whose cookie is
// keep (empty = none). Used on password change.
func (s *sessions) destroyUser(name, keep string) {
	var keepKey [32]byte
	if keep != "" {
		keepKey = sha256.Sum256([]byte(keep))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	for k, v := range s.m {
		if v.user == name && (keep == "" || k != keepKey) {
			delete(s.m, k)
		}
	}
	s.persist()
}

func (s *sessions) destroy(cookie string) {
	s.mu.Lock()
	delete(s.m, sha256.Sum256([]byte(cookie)))
	s.persist()
	s.mu.Unlock()
}

// tryAcquire atomically reserves one login attempt for src. It counts the
// attempt BEFORE the password is verified, so parallel guesses cannot slip
// past the lockout (check-then-act). A successful login clears the counter.
func (s *sessions) tryAcquire(src string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if len(s.failures) > 4096 { // bound memory under spray
		for k, f := range s.failures {
			if now.After(f.until) {
				delete(s.failures, k)
			}
		}
	}
	f := s.failures[src]
	if f == nil || now.After(f.until) {
		f = &failure{}
		s.failures[src] = f
	}
	if f.n >= s.maxFail {
		return false
	}
	f.n++
	f.until = now.Add(s.lockout)
	return true
}

func (s *sessions) clearFailures(src string) {
	s.mu.Lock()
	delete(s.failures, src)
	s.mu.Unlock()
}

// release gives back one reserved attempt (a request that never reached a
// password check, or a success that must not erase other accounts' failures).
func (s *sessions) release(src string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if f := s.failures[src]; f != nil {
		if f.n <= 1 {
			delete(s.failures, src)
		} else {
			f.n--
		}
	}
}
