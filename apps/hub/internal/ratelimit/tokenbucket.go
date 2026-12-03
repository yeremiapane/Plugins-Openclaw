// Package ratelimit provides a minimal, concurrency-safe token-bucket limiter
// shared by the WSS pre-handshake accept limiter (internal/wsslimit) and the
// per-peer inbound frame limiter (internal/router).
//
// Why hand-rolled: golang.org/x/time/rate is NOT a declared dependency of this
// module (absent from go.mod/go.work). Adding an external dependency is out of
// scope for the C3 composition wave, so a tiny bucket is implemented here. Its
// behaviour (lazy refill based on elapsed wall-clock time, capped at burst) is
// sufficient for the two coarse limiters that use it.
package ratelimit

import (
	"sync"
	"time"
)

// TokenBucket is a classic lazy-refill token bucket. Allow() is O(1) time and
// each bucket is O(1) space. It is safe for concurrent callers.
type TokenBucket struct {
	mu     sync.Mutex
	tokens float64
	burst  float64
	rate   float64 // sustained tokens per second
	last   time.Time
	now    func() time.Time
}

// New returns a bucket that refills at qps tokens/second up to burst, starting
// full. A non-positive burst yields a bucket that always denies (fail-closed).
func New(qps float64, burst int) *TokenBucket {
	return NewWithClock(qps, burst, time.Now)
}

// NewWithClock is New with an injectable clock for deterministic tests.
func NewWithClock(qps float64, burst int, now func() time.Time) *TokenBucket {
	if now == nil {
		now = time.Now
	}
	b := float64(burst)
	if b < 0 {
		b = 0
	}
	return &TokenBucket{tokens: b, burst: b, rate: qps, last: now(), now: now}
}

// SetLimits replaces the refill rate and burst. Tokens already accrued stay,
// capped at the new burst, so the next Allow uses the new limits.
func (b *TokenBucket) SetLimits(qps float64, burst int) {
	if b == nil {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.refillLocked()
	if qps < 0 {
		qps = 0
	}
	b.rate = qps
	if burst < 1 {
		b.burst = 0
		b.tokens = 0
		return
	}
	b.burst = float64(burst)
	if b.tokens > b.burst {
		b.tokens = b.burst
	}
}

// Allow consumes one token, returning true if one was available. Tokens accrued
// since the last call are added first (capped at burst).
func (b *TokenBucket) Allow() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.refillLocked()
	if b.tokens >= 1 {
		b.tokens--
		return true
	}
	return false
}

// Full reports whether the bucket has refilled to its burst capacity, i.e. it is
// indistinguishable from a freshly-constructed bucket. Callers use this to know
// when a per-key bucket can be evicted without losing any rate state.
func (b *TokenBucket) Full() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.refillLocked()
	return b.tokens >= b.burst
}

// refillLocked credits tokens accrued since the last observation (capped at
// burst). The caller must hold b.mu.
func (b *TokenBucket) refillLocked() {
	now := b.now()
	if elapsed := now.Sub(b.last).Seconds(); elapsed > 0 {
		b.tokens += elapsed * b.rate
		if b.tokens > b.burst {
			b.tokens = b.burst
		}
		b.last = now
	}
}
