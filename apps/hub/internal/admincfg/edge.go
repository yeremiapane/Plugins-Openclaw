package admincfg

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

// Edge modes. Ngrok is the helper tunnel. Domain is the operator's own name,
// served by the edge proxy with its own certificate.
const (
	ModeNgrok  = "ngrok"
	ModeDomain = "domain"
)

// hostnameRe accepts a DNS name the edge can be given. It rejects schemes,
// paths, spaces, and shell metacharacters so the value can be written into
// the supervisor's files. validHostname also caps the length and the TLD.
var hostnameRe = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)

func validHostname(host string) bool {
	if len(host) > 253 || !hostnameRe.MatchString(host) {
		return false
	}
	tld := host[strings.LastIndex(host, ".")+1:]
	if len(tld) < 2 {
		return false
	}
	for _, c := range tld {
		if c < 'a' || c > 'z' {
			return false
		}
	}
	return true
}

// tokenRe is the ngrok authtoken alphabet. The supervisor exports the file
// contents; anything outside this set is refused before it is written.
var tokenRe = regexp.MustCompile(`^[A-Za-z0-9_-]{8,255}$`)

// Edge is the panel's view of the public edge. The authtoken itself is never
// stored here. Good* is the last desired state the supervisor proved, and is
// what a failed change rolls back to.
type Edge struct {
	Mode            string    `json:"mode"`
	Domain          string    `json:"domain"`
	TokenConfigured bool      `json:"tokenConfigured"`
	PublicURL       string    `json:"publicUrl"`
	Status          string    `json:"status"`
	Detail          string    `json:"detail"`
	Reachable       bool      `json:"reachable"`
	PeerNote        string    `json:"peerNote"`
	Revision        int64     `json:"revision"`
	GoodMode        string    `json:"goodMode,omitempty"`
	GoodDomain      string    `json:"goodDomain,omitempty"`
	GoodURL         string    `json:"goodUrl,omitempty"`
	PendingSince    time.Time `json:"pendingSince,omitempty"`
	RolledBack      bool      `json:"rolledBack,omitempty"`
}

// PeerNote is shown after every edge change. Already-paired peers pin the URL
// they enrolled with and will not follow a panel change.
const PeerNote = "Peer yang sudah terpasang tetap mengunci URL lama. URL baru berlaku untuk undangan dan peer yang dipasang sesudah pergantian."

// EdgeInput is an admin request. An empty Token keeps the token already on disk.
type EdgeInput struct {
	Mode   string
	Domain string
	Token  string
}

// ValidateEdge checks mode, domain, and an optional replacement token.
func ValidateEdge(in EdgeInput) (EdgeInput, error) {
	in.Mode = strings.TrimSpace(in.Mode)
	in.Domain = strings.ToLower(strings.TrimSpace(in.Domain))
	in.Token = strings.TrimSpace(in.Token)
	switch in.Mode {
	case ModeNgrok, ModeDomain:
	default:
		return EdgeInput{}, rejectf("mode must be ngrok or domain")
	}
	if in.Mode == ModeDomain && in.Domain == "" {
		return EdgeInput{}, rejectf("domain is required for domain mode")
	}
	if in.Domain != "" && !validHostname(in.Domain) {
		return EdgeInput{}, rejectf("domain must be a DNS name without a scheme, port, or path")
	}
	if in.Token != "" && !tokenRe.MatchString(in.Token) {
		return EdgeInput{}, rejectf("token must be 8 to 255 characters of letters, digits, underscore, or hyphen")
	}
	return in, nil
}

// Files is the split edge directory. Dir is writable by the Hub (desired
// state and the token). StatusDir is writable by the supervisor. When
// StatusDir is empty both roles share Dir, which the tests use.
type Files struct {
	Dir       string
	StatusDir string
}

func (f Files) enabled() bool { return strings.TrimSpace(f.Dir) != "" }

func (f Files) statusDir() string {
	if strings.TrimSpace(f.StatusDir) != "" {
		return f.StatusDir
	}
	return f.Dir
}

func (f Files) desiredPath() string { return filepath.Join(f.Dir, "desired.json") }
func (f Files) tokenPath() string   { return filepath.Join(f.Dir, "ngrok.token") }
func (f Files) statusPath() string  { return filepath.Join(f.statusDir(), "status.json") }

// desired is the non-secret file the supervisor watches. Revision binds a
// status report to the request that produced it.
type desired struct {
	Mode     string `json:"mode"`
	Domain   string `json:"domain"`
	Revision int64  `json:"revision"`
}

// StatusFile is written by the supervisor once it has evidence the edge is up.
// Mode, domain, and revision must match the desired file or the Hub ignores it.
type StatusFile struct {
	Ready     bool   `json:"ready"`
	PublicURL string `json:"publicUrl"`
	Detail    string `json:"detail"`
	Mode      string `json:"mode"`
	Domain    string `json:"domain"`
	Revision  int64  `json:"revision"`
}

// WriteDesired atomically publishes the mode and domain. It does not touch the token.
func (f Files) WriteDesired(mode, domain string, revision int64) error {
	if !f.enabled() {
		return errors.New("edge directory is not configured")
	}
	if err := os.MkdirAll(f.Dir, 0o750); err != nil {
		return err
	}
	body, err := json.Marshal(desired{Mode: mode, Domain: domain, Revision: revision})
	if err != nil {
		return err
	}
	return writeAtomic(f.desiredPath(), append(body, '\n'), 0o640)
}

// WriteToken stores a replacement authtoken. The file is the only copy.
func (f Files) WriteToken(token string) error {
	if !f.enabled() {
		return errors.New("edge directory is not configured")
	}
	if !tokenRe.MatchString(token) {
		return errors.New("token must be 8 to 255 characters of letters, digits, underscore, or hyphen")
	}
	if err := os.MkdirAll(f.Dir, 0o750); err != nil {
		return err
	}
	return writeAtomic(f.tokenPath(), []byte(token), 0o600)
}

// TokenConfigured reports whether a regular token file with some content exists.
// A symlink is ignored so a planted link is not treated as a configured token.
func (f Files) TokenConfigured() bool {
	if !f.enabled() {
		return false
	}
	st, err := os.Lstat(f.tokenPath())
	return err == nil && st.Mode().IsRegular() && st.Size() > 0
}

// statusMaxBytes bounds a supervisor report. A larger file is ignored so a
// filled volume cannot make the Hub read without limit.
const statusMaxBytes int64 = 64 << 10

// ReadStatus returns the supervisor's last report. A missing file is not an error.
// A symlink is an error so the report cannot be redirected outside the volume.
func (f Files) ReadStatus() (StatusFile, error) {
	var st StatusFile
	if !f.enabled() && strings.TrimSpace(f.StatusDir) == "" {
		return st, nil
	}
	path := f.statusPath()
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return st, nil
		}
		return st, err
	}
	if !info.Mode().IsRegular() {
		return st, errors.New("edge status file is not a regular file")
	}
	if info.Size() > statusMaxBytes {
		return st, errors.New("edge status file is too large")
	}
	fh, err := os.Open(path)
	if err != nil {
		return st, err
	}
	defer fh.Close()
	b, err := io.ReadAll(io.LimitReader(fh, statusMaxBytes+1))
	if err != nil {
		return st, err
	}
	if int64(len(b)) > statusMaxBytes {
		return st, errors.New("edge status file is too large")
	}
	if err := json.Unmarshal(b, &st); err != nil {
		return StatusFile{}, fmt.Errorf("edge status file: %w", err)
	}
	return st, nil
}

func writeAtomic(path string, body []byte, mode os.FileMode) error {
	dir := filepath.Dir(path)
	parent, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if !parent.IsDir() || parent.Mode()&os.ModeSymlink != 0 {
		return errors.New("edge directory is not a real directory")
	}
	f, err := os.CreateTemp(dir, ".edge-*")
	if err != nil {
		return err
	}
	tmp := f.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmp)
		}
	}()
	if _, err := f.Write(body); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Chmod(mode); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if info, err := os.Lstat(path); err == nil && !info.Mode().IsRegular() {
		if err := os.Remove(path); err != nil {
			return err
		}
	}
	if err := os.Rename(tmp, path); err != nil {
		// Windows cannot rename onto an existing file.
		if rem := os.Remove(path); rem != nil && !errors.Is(rem, os.ErrNotExist) {
			return err
		}
		if err := os.Rename(tmp, path); err != nil {
			return err
		}
	}
	cleanup = false
	return nil
}

// PublicOrigin reports whether raw is an origin the Hub may advertise.
// Credentials, paths, and plain http except on loopback are refused.
func PublicOrigin(raw string) bool {
	raw = strings.TrimSpace(raw)
	if raw == "" || strings.ContainsAny(raw, " \t\r\n") {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" || (u.Path != "" && u.Path != "/") {
		return false
	}
	ip := net.ParseIP(u.Hostname())
	loopback := strings.EqualFold(u.Hostname(), "localhost") || (ip != nil && ip.IsLoopback())
	if u.Scheme == "https" {
		return true
	}
	return u.Scheme == "http" && loopback
}
