package domain

import (
	"sync"
	"time"
)

// Clock abstracts time so TTL/expiry logic is deterministic in tests.
type Clock interface {
	// Now returns the current time. Implementations should return UTC.
	Now() time.Time
}

// RealClock reads the system wall clock (UTC).
type RealClock struct{}

// Now returns time.Now().UTC().
func (RealClock) Now() time.Time { return time.Now().UTC() }

// NewRealClock returns a Clock backed by the system clock.
func NewRealClock() Clock { return RealClock{} }

// ManualClock is a Clock whose value is controlled by tests.
type ManualClock struct {
	mu  sync.Mutex
	now time.Time
}

// NewManualClock returns a ManualClock set to t (coerced to UTC).
func NewManualClock(t time.Time) *ManualClock {
	return &ManualClock{now: t.UTC()}
}

// Now returns the current manual time.
func (c *ManualClock) Now() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.now
}

// Set replaces the manual time.
func (c *ManualClock) Set(t time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = t.UTC()
}

// Advance moves the manual time forward by d.
func (c *ManualClock) Advance(d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.now = c.now.Add(d)
}
