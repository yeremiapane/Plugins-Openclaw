// Package wsslimit is the PRE-handshake admission guard in front of the WSS
// peer-connect handler. The registry cap (HUB_WSS_MAX_CONNECTIONS) is
// post-handshake only; the real unbounded vector is pre-auth sockets lingering
// up to the handshake timeout. This middleware bounds that vector two ways,
// both keyed per remote IP and both applied before the request reaches the
// upgrade:
//
//   - a per-IP concurrent-connection cap (429 when exceeded), and
//   - a per-IP accept-rate limiter (503 when exceeded).
//
// Keying the accept rate per IP (rather than one global bucket) is deliberate:
// a single noisy IP can only drain its own bucket, so it can never starve
// upgrade admission for every other peer fleet-wide, and a post-restart
// reconnect storm from many distinct IPs recovers at the aggregate of their
// individual rates instead of one shared trickle.
//
// Complexity: each request is O(1) time (one map lookup + two bucket ops).
// Space is O(active-or-recently-seen IPs): an IP's state is created lazily on
// first contact and carries both its live socket count and its accept bucket.
// State is evicted the moment it is indistinguishable from never having existed
// — no live sockets (count == 0) AND the accept bucket has refilled to full
// (dropping it then loses zero rate state, since a fresh bucket starts full).
// Eviction happens inline when a connection closes (release) and, for IPs that
// only ever hit the rate limit and so never hold a socket, via the periodic
// Cleanup sweep driven by RunJanitor. The map therefore cannot grow without
// bound.
//
// It never logs tokens or keys; a rejection logs only the remote IP and a
// generic reason.
//
// Phase 1 trusts RemoteAddr for the client IP. X-Forwarded-For is deliberately
// NOT consulted: without a trusted-proxy allow-list it is attacker-spoofable and
// would let a single origin evade the per-IP cap. Note the corollary: behind a
// single-IP reverse proxy or an ngrok-style tunnel, every peer arrives with the
// same RemoteAddr, so BOTH the per-IP concurrency cap and the per-IP accept rate
// collapse to effectively global limits for that deployment. The
// HUB_WSS_MAX_CONNECTIONS registry cap remains the backstop in that case; a
// trusted-proxy allow-list (to recover the true client IP) is future hardening.
package wsslimit

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/openclaw/superlink/hub/internal/metrics"
	"github.com/openclaw/superlink/hub/internal/ratelimit"
)

// Options configures a Limiter. MaxPerIP and the accept-rate parameters come
// from config at the composition root.
type Options struct {
	MaxPerIP    int              // concurrent pre-handshake sockets per remote IP (>0)
	AcceptQPS   float64          // sustained per-IP upgrade-accept rate (<=0 disables the rate check)
	AcceptBurst int              // per-IP accept burst
	Logger      *slog.Logger     // generic rejection logs; never carries secrets
	Now         func() time.Time // injectable clock for tests; nil => time.Now
}

// ipState holds everything tracked for one remote IP: its live pre-handshake
// socket count and its lazily-created per-IP accept bucket.
type ipState struct {
	conns  int
	bucket *ratelimit.TokenBucket // nil when the accept-rate check is disabled
}

// Limiter wraps the WSS handler with the pre-handshake admission checks.
type Limiter struct {
	next        http.Handler
	maxPerIP    int
	acceptQPS   float64
	acceptBurst int
	now         func() time.Time
	log         *slog.Logger

	mu    sync.Mutex
	perIP map[string]*ipState // per-IP state; evicted when idle AND rate-bucket full
}

// admission outcomes.
const (
	admitted   = iota
	rejectRate // per-IP accept rate exceeded -> 503
	rejectConc // per-IP concurrency cap exceeded -> 429
)

// New wraps next with the configured admission guard.
func New(next http.Handler, opts Options) *Limiter {
	log := opts.Logger
	if log == nil {
		log = slog.Default()
	}
	now := opts.Now
	if now == nil {
		now = time.Now
	}
	return &Limiter{
		next:        next,
		maxPerIP:    opts.MaxPerIP,
		acceptQPS:   opts.AcceptQPS,
		acceptBurst: opts.AcceptBurst,
		now:         now,
		log:         log,
		perIP:       make(map[string]*ipState),
	}
}

// SetAdmission replaces the per-IP cap and accept rate. Idle IP state is
// dropped so the next attempt builds a bucket with the new rate. An IP that
// still holds a socket keeps its current bucket until it goes idle.
func (l *Limiter) SetAdmission(maxPerIP int, qps float64, burst int) {
	if l == nil {
		return
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	l.maxPerIP = maxPerIP
	l.acceptQPS = qps
	l.acceptBurst = burst
	for ip, st := range l.perIP {
		if st.conns == 0 {
			delete(l.perIP, ip)
		}
	}
}

// ServeHTTP enforces the per-IP concurrency cap and the per-IP accept rate
// before delegating to the wrapped handler. The per-IP slot is released when the
// (long-lived) handler returns, i.e. when the connection closes.
func (l *Limiter) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	ip := clientIP(r.RemoteAddr)

	switch l.admit(ip) {
	case rejectConc:
		metrics.WSSConnectionsRejectedTotal.WithLabelValues(metrics.ReasonPerIPCapacity).Inc()
		l.log.Warn("wss upgrade rejected: per-ip cap", "remote_ip", ip)
		http.Error(w, "too many connections", http.StatusTooManyRequests)
		return
	case rejectRate:
		metrics.WSSConnectionsRejectedTotal.WithLabelValues(metrics.ReasonAcceptRateLimited).Inc()
		l.log.Warn("wss upgrade rejected: accept rate", "remote_ip", ip)
		http.Error(w, "service temporarily unavailable", http.StatusServiceUnavailable)
		return
	}
	defer l.release(ip)

	l.next.ServeHTTP(w, r)
}

// admit applies the per-IP concurrency cap and then the per-IP accept rate,
// reserving a socket slot on success. O(1) time; O(active-or-recent IPs) space.
//
// Order matters: the concurrency cap is checked first so that an IP already at
// its simultaneous-socket limit is rejected without draining its accept bucket.
func (l *Limiter) admit(ip string) int {
	l.mu.Lock()
	defer l.mu.Unlock()

	st := l.perIP[ip]
	if st == nil {
		st = &ipState{bucket: l.newBucket()}
		l.perIP[ip] = st
	}

	if l.maxPerIP > 0 && st.conns >= l.maxPerIP {
		return rejectConc
	}
	if st.bucket != nil && !st.bucket.Allow() {
		// Rate-limited. The (drained) bucket is retained so the limit keeps
		// applying to this IP's subsequent requests; it is reclaimed later by
		// release/Cleanup once it has refilled to full.
		l.maybeEvictLocked(ip, st)
		return rejectRate
	}
	st.conns++
	return admitted
}

// release returns one per-IP slot and evicts the IP's state if it is now
// reclaimable.
func (l *Limiter) release(ip string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	st := l.perIP[ip]
	if st == nil {
		return
	}
	if st.conns > 0 {
		st.conns--
	}
	l.maybeEvictLocked(ip, st)
}

// Cleanup evicts every IP whose state is reclaimable (no live sockets and a
// full/absent accept bucket). It is the sweep that reclaims IPs which only ever
// hit the rate limit and so never pass through release. O(tracked IPs) and runs
// off the request path. Safe to call concurrently with request handling.
func (l *Limiter) Cleanup() {
	l.mu.Lock()
	defer l.mu.Unlock()
	for ip, st := range l.perIP {
		l.maybeEvictLocked(ip, st)
	}
}

// RunJanitor periodically runs Cleanup until ctx is cancelled. A non-positive
// interval disables the sweep (release-time eviction still applies). The cadence
// only affects how quickly memory for silent, fully-refilled IPs is reclaimed —
// never correctness or the enforced rate — so it is an internal housekeeping
// constant at the call site rather than an operator knob.
func (l *Limiter) RunJanitor(ctx context.Context, interval time.Duration) {
	if interval <= 0 {
		return
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			l.Cleanup()
		}
	}
}

// maybeEvictLocked drops an IP's state when it has no live sockets and its
// accept bucket has fully refilled (or is absent). At that point the state is
// identical to never having existed, so eviction loses no rate information. The
// caller must hold l.mu.
func (l *Limiter) maybeEvictLocked(ip string, st *ipState) {
	if st.conns == 0 && (st.bucket == nil || st.bucket.Full()) {
		delete(l.perIP, ip)
	}
}

// newBucket builds a per-IP accept bucket, or nil when the accept-rate check is
// disabled (AcceptQPS <= 0). Each IP gets its own bucket sharing the Limiter's
// clock.
func (l *Limiter) newBucket() *ratelimit.TokenBucket {
	if l.acceptQPS <= 0 {
		return nil
	}
	return ratelimit.NewWithClock(l.acceptQPS, l.acceptBurst, l.now)
}

// clientIP strips the port from RemoteAddr. A value without a port (or an
// unparseable one) is returned as-is so the cap still groups by whatever
// identity is present (fail-closed: never a wildcard key).
func clientIP(remoteAddr string) string {
	host, _, err := net.SplitHostPort(remoteAddr)
	if err != nil {
		return remoteAddr
	}
	return host
}
