package conversation

import (
	"errors"
	"fmt"
	"sync"
	"time"
)

// Quota reason codes. These are stable, non-sensitive strings recorded in audit
// metadata and returned to callers so the transport layer can surface a precise
// COST-01 denial without leaking internal state.
const (
	ReasonRateLimited   = "rate_limited"
	ReasonMaxConcurrent = "max_concurrent_turns"
	ReasonDailyCap      = "daily_request_cap"
)

// ErrQuotaExceeded is the sentinel every quota denial wraps. Callers match it
// with errors.Is; the concrete *QuotaError carries the specific reason code.
var ErrQuotaExceeded = errors.New("quota exceeded")

// QuotaError is the typed quota denial. It carries a stable Reason code (one of
// the Reason* constants) and reports as ErrQuotaExceeded for errors.Is.
type QuotaError struct {
	Reason string
}

func (e *QuotaError) Error() string { return fmt.Sprintf("%s: %s", ErrQuotaExceeded, e.Reason) }

// Is lets errors.Is(err, ErrQuotaExceeded) succeed for any QuotaError.
func (e *QuotaError) Is(target error) bool { return target == ErrQuotaExceeded }

// Limiter guards per-peer quota before a turn (native inference) is created.
// Implementations must be safe for concurrent use and deterministic under an
// injected clock (now is always supplied by the caller, never read directly).
type Limiter interface {
	// Acquire checks the sustained rate (token bucket), the in-flight turn
	// concurrency cap and the daily request cap for peerID at now. If all pass
	// it reserves one request slot (consumes a rate token, increments the daily
	// counter and the in-flight turn counter) and returns nil. On exhaustion it
	// reserves nothing and returns a *QuotaError with the offending reason code.
	Acquire(peerID string, now time.Time) error
	// Release returns one in-flight turn slot. It is called when a turn
	// terminates (answered, closed or expired) so concurrency accounting stays
	// balanced. Releasing an already-empty peer is a no-op.
	Release(peerID string, now time.Time)
}

// QuotaLimiter is the default in-process Limiter. It models a per-peer token
// bucket (sustained QPS + burst), an in-flight turn counter and a per-UTC-day
// request counter. Every value is injected (from config); nothing is hardcoded.
type QuotaLimiter struct {
	mu sync.Mutex

	qps           float64 // sustained tokens added per second
	burst         float64 // bucket capacity
	maxConcurrent int     // cap on simultaneous in-flight turns (<=0 disables)
	dailyCap      int     // cap on requests per UTC day (<=0 disables)

	peers map[string]*peerQuota
}

type peerQuota struct {
	tokens     float64
	lastRefill time.Time
	day        string // UTC date key "2006-01-02"
	dayCount   int
	inflight   int
}

// NewQuotaLimiter builds a Limiter from explicit, configurable limits.
func NewQuotaLimiter(qps float64, burst, maxConcurrent, dailyCap int) *QuotaLimiter {
	return &QuotaLimiter{
		qps:           qps,
		burst:         float64(burst),
		maxConcurrent: maxConcurrent,
		dailyCap:      dailyCap,
		peers:         map[string]*peerQuota{},
	}
}

// SetLimits replaces the quota knobs. Existing reservations stay; the next
// acquire refills and caps against the new values.
func (q *QuotaLimiter) SetLimits(qps float64, burst, maxConcurrent, dailyCap int) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.qps = qps
	q.burst = float64(burst)
	q.maxConcurrent = maxConcurrent
	q.dailyCap = dailyCap
	for _, pq := range q.peers {
		if pq.tokens > q.burst {
			pq.tokens = q.burst
		}
	}
}

// Acquire implements Limiter.
func (q *QuotaLimiter) Acquire(peerID string, now time.Time) error {
	q.mu.Lock()
	defer q.mu.Unlock()

	pq := q.peers[peerID]
	if pq == nil {
		pq = &peerQuota{tokens: q.burst, lastRefill: now, day: dayKey(now)}
		q.peers[peerID] = pq
	}

	// Refill the token bucket based on elapsed time since the last refill.
	if elapsed := now.Sub(pq.lastRefill); elapsed > 0 {
		pq.tokens += elapsed.Seconds() * q.qps
		if pq.tokens > q.burst {
			pq.tokens = q.burst
		}
		pq.lastRefill = now
	}

	// Roll the daily counter when the UTC day changes.
	if d := dayKey(now); pq.day != d {
		pq.day = d
		pq.dayCount = 0
	}

	// Evaluate every cap BEFORE reserving so a denial reserves nothing.
	if q.maxConcurrent > 0 && pq.inflight >= q.maxConcurrent {
		return &QuotaError{Reason: ReasonMaxConcurrent}
	}
	if q.dailyCap > 0 && pq.dayCount >= q.dailyCap {
		return &QuotaError{Reason: ReasonDailyCap}
	}
	if pq.tokens < 1 {
		return &QuotaError{Reason: ReasonRateLimited}
	}

	pq.tokens--
	pq.dayCount++
	pq.inflight++
	return nil
}

// Release implements Limiter.
func (q *QuotaLimiter) Release(peerID string, _ time.Time) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if pq := q.peers[peerID]; pq != nil && pq.inflight > 0 {
		pq.inflight--
	}
}

func dayKey(t time.Time) string { return t.UTC().Format("2006-01-02") }
