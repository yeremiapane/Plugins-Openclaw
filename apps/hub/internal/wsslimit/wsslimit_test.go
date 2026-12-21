package wsslimit

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// okHandler is a next-handler stub that admits immediately and writes
// nothing (relying on httptest.ResponseRecorder's default 200 status).
var okHandler = http.HandlerFunc(func(http.ResponseWriter, *http.Request) {})

// ipTracked reports whether ip currently has tracked per-IP state. It takes
// the lock itself so it is safe to call concurrently with request handling
// or a running janitor.
func ipTracked(l *Limiter, ip string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	_, ok := l.perIP[ip]
	return ok
}

func TestAdmitAllowsUpToMaxPerIPThenRejectsConcurrency(t *testing.T) {
	l := New(okHandler, Options{MaxPerIP: 2})
	const ip = "10.0.0.1"

	if got := l.admit(ip); got != admitted {
		t.Fatalf("admit() #1 = %d, want admitted", got)
	}
	if got := l.admit(ip); got != admitted {
		t.Fatalf("admit() #2 = %d, want admitted", got)
	}
	if got := l.admit(ip); got != rejectConc {
		t.Fatalf("admit() #3 (at cap) = %d, want rejectConc", got)
	}

	// Freeing a slot must let a subsequent admission through again.
	l.release(ip)
	if got := l.admit(ip); got != admitted {
		t.Fatalf("admit() after release = %d, want admitted", got)
	}
}

func TestAdmitZeroMaxPerIPIsUnlimitedConcurrency(t *testing.T) {
	l := New(okHandler, Options{MaxPerIP: 0})
	const ip = "10.0.0.2"
	for i := 0; i < 100; i++ {
		if got := l.admit(ip); got != admitted {
			t.Fatalf("admit() #%d with MaxPerIP=0 = %d, want admitted (unlimited)", i+1, got)
		}
	}
}

func TestAdmitRateLimitingWithInjectedClock(t *testing.T) {
	clock := domain.NewManualClock(time.Now())
	l := New(okHandler, Options{MaxPerIP: 0, AcceptQPS: 1, AcceptBurst: 1, Now: clock.Now})
	const ip = "10.0.0.3"

	if got := l.admit(ip); got != admitted {
		t.Fatalf("admit() #1 (consumes the only burst token) = %d, want admitted", got)
	}
	if got := l.admit(ip); got != rejectRate {
		t.Fatalf("admit() #2 (bucket drained) = %d, want rejectRate", got)
	}

	clock.Advance(1 * time.Second) // refills exactly one token at 1 qps.
	if got := l.admit(ip); got != admitted {
		t.Fatalf("admit() after 1s refill = %d, want admitted", got)
	}
}

func TestAdmitDisabledRateCheckNeverRejectsOnRate(t *testing.T) {
	// AcceptQPS <= 0 disables the rate check entirely (nil bucket).
	l := New(okHandler, Options{MaxPerIP: 0, AcceptQPS: 0})
	const ip = "10.0.0.4"
	for i := 0; i < 50; i++ {
		if got := l.admit(ip); got != admitted {
			t.Fatalf("admit() #%d with rate check disabled = %d, want admitted", i+1, got)
		}
	}
}

func TestAdmitConcurrencyCapIsCheckedBeforeRate(t *testing.T) {
	// Build a state where BOTH the concurrency cap and the accept bucket are
	// exhausted, and assert the concurrency rejection wins (admit's doc:
	// "the concurrency cap is checked first").
	clock := domain.NewManualClock(time.Now())
	l := New(okHandler, Options{MaxPerIP: 1, AcceptQPS: 1, AcceptBurst: 1, Now: clock.Now})
	const ip = "10.0.0.5"

	if got := l.admit(ip); got != admitted {
		t.Fatalf("admit() #1 = %d, want admitted", got)
	}
	// conns is now 1 (== MaxPerIP) AND the burst-1 bucket is drained: both
	// checks would reject on their own.
	if got := l.admit(ip); got != rejectConc {
		t.Fatalf("admit() #2 = %d, want rejectConc (concurrency must be checked first)", got)
	}
}

func TestReleaseEvictsIdleFullyRefilledIPImmediately(t *testing.T) {
	l := New(okHandler, Options{MaxPerIP: 1}) // rate check disabled => bucket is nil (trivially "full").
	const ip = "10.0.0.6"

	l.admit(ip)
	if !ipTracked(l, ip) {
		t.Fatalf("expected per-IP state to exist right after admit()")
	}
	l.release(ip)
	if ipTracked(l, ip) {
		t.Fatalf("release() left stale state for an IP with no live sockets and no rate bucket")
	}
}

func TestReleaseRetainsStateUntilBucketRefillsThenCleanupEvicts(t *testing.T) {
	clock := domain.NewManualClock(time.Now())
	l := New(okHandler, Options{MaxPerIP: 1, AcceptQPS: 1, AcceptBurst: 1, Now: clock.Now})
	const ip = "10.0.0.7"

	if got := l.admit(ip); got != admitted {
		t.Fatalf("admit() = %d, want admitted", got)
	}
	l.release(ip) // conns -> 0, but the bucket (drained to 0/1) is not yet full.
	if !ipTracked(l, ip) {
		t.Fatalf("release() evicted state whose accept bucket has not refilled to full; it should be retained")
	}

	l.Cleanup() // still not full: must not evict yet.
	if !ipTracked(l, ip) {
		t.Fatalf("Cleanup() evicted state before its bucket refilled to full")
	}

	clock.Advance(1 * time.Second) // refills the burst-1 bucket to full.
	l.Cleanup()
	if ipTracked(l, ip) {
		t.Fatalf("Cleanup() did not evict state once its bucket refilled to full")
	}
}

func TestCleanupRetainsIPsWithLiveSockets(t *testing.T) {
	l := New(okHandler, Options{MaxPerIP: 0}) // rate check disabled.
	const ip = "10.0.0.8"

	l.admit(ip) // conns -> 1, never released.
	l.Cleanup()
	if !ipTracked(l, ip) {
		t.Fatalf("Cleanup() evicted an IP with a live (unreleased) socket")
	}
}

func TestRunJanitorNonPositiveIntervalReturnsImmediately(t *testing.T) {
	l := New(okHandler, Options{})
	done := make(chan struct{})
	go func() {
		l.RunJanitor(context.Background(), 0)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(200 * time.Millisecond):
		t.Fatalf("RunJanitor with a non-positive interval did not return promptly")
	}
}

func TestRunJanitorSweepsReclaimableIPsPeriodically(t *testing.T) {
	// RunJanitor's ticker runs on the real wall clock (it is not
	// clock-injectable), so this uses a short real interval with a generous
	// polling tolerance rather than an exact-timing assertion.
	clock := domain.NewManualClock(time.Now())
	l := New(okHandler, Options{MaxPerIP: 1, AcceptQPS: 1, AcceptBurst: 1, Now: clock.Now})
	const ip = "10.0.0.9"

	l.admit(ip)
	l.release(ip) // retained: conns==0 but bucket not yet full.
	if !ipTracked(l, ip) {
		t.Fatalf("expected retained (not-yet-full) per-IP state before the janitor runs")
	}
	clock.Advance(1 * time.Second) // now reclaimable, but nothing has swept it yet.

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go l.RunJanitor(ctx, 5*time.Millisecond)

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if !ipTracked(l, ip) {
			return // swept: success.
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("RunJanitor did not sweep a reclaimable IP within the polling deadline")
}

func TestServeHTTPSharesAnIPv6PrefixAndSplitsForwardedClients(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	l := New(next, Options{MaxPerIP: 4, AcceptQPS: 0.001, AcceptBurst: 1})
	status := func(remote, forwarded string) int {
		req := httptest.NewRequest(http.MethodGet, "/v1/peer/connect", nil)
		req.RemoteAddr = remote
		if forwarded != "" {
			req.Header.Set("X-Forwarded-For", forwarded)
		}
		rec := httptest.NewRecorder()
		l.ServeHTTP(rec, req)
		return rec.Code
	}
	if got := status("[2001:db8:1:2::1]:1", ""); got != http.StatusNoContent {
		t.Fatalf("first ipv6 = %d", got)
	}
	if got := status("[2001:db8:1:2::abcd]:2", ""); got != http.StatusServiceUnavailable {
		t.Fatalf("same /64 = %d, want 503", got)
	}
	if got := status("[2001:db8:1:3::1]:3", ""); got != http.StatusNoContent {
		t.Fatalf("other /64 = %d", got)
	}
	if got := status("172.18.0.2:5000", "203.0.113.10"); got != http.StatusNoContent {
		t.Fatalf("forwarded client = %d", got)
	}
	if got := status("172.18.0.2:5000", "203.0.113.11"); got != http.StatusNoContent {
		t.Fatalf("other forwarded client = %d", got)
	}
	if got := status("192.0.2.20:9", "203.0.113.50"); got != http.StatusNoContent {
		t.Fatalf("public peer = %d", got)
	}
	if got := status("192.0.2.20:9", "203.0.113.51"); got != http.StatusServiceUnavailable {
		t.Fatalf("public peer with a different forwarded header = %d, want 503", got)
	}
}

func TestServeHTTPRejectsPerIPConcurrencyCapAndRecoversOnRelease(t *testing.T) {
	const ip = "203.0.113.9:1111"
	started := make(chan struct{})
	release := make(chan struct{})
	var firstCall atomic.Bool
	// Only the very first invocation blocks (simulating a held connection);
	// the later request made after the slot is released must pass straight
	// through so the test can assert on it.
	blocking := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if firstCall.CompareAndSwap(false, true) {
			close(started)
			<-release
		}
	})
	l := New(blocking, Options{MaxPerIP: 1})

	var wg sync.WaitGroup
	wg.Add(1)
	rec1 := httptest.NewRecorder()
	req1 := httptest.NewRequest(http.MethodGet, "/v1/peer/connect", nil)
	req1.RemoteAddr = ip
	go func() {
		defer wg.Done()
		l.ServeHTTP(rec1, req1)
	}()

	<-started // the first "connection" now holds the only per-IP slot.

	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodGet, "/v1/peer/connect", nil)
	req2.RemoteAddr = ip
	l.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusTooManyRequests {
		t.Fatalf("second concurrent request status = %d, want %d", rec2.Code, http.StatusTooManyRequests)
	}

	close(release) // let the first handler (and its slot) go.
	wg.Wait()

	rec3 := httptest.NewRecorder()
	req3 := httptest.NewRequest(http.MethodGet, "/v1/peer/connect", nil)
	req3.RemoteAddr = ip
	l.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusOK {
		t.Fatalf("request after the slot is released status = %d, want %d", rec3.Code, http.StatusOK)
	}
}

func TestServeHTTPRejectsAcceptRateAndRecoversAfterRefill(t *testing.T) {
	const ip = "203.0.113.10:2222"
	clock := domain.NewManualClock(time.Now())
	l := New(okHandler, Options{MaxPerIP: 0, AcceptQPS: 1, AcceptBurst: 1, Now: clock.Now})

	rec1 := httptest.NewRecorder()
	req1 := httptest.NewRequest(http.MethodGet, "/v1/peer/connect", nil)
	req1.RemoteAddr = ip
	l.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("first request status = %d, want %d", rec1.Code, http.StatusOK)
	}

	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodGet, "/v1/peer/connect", nil)
	req2.RemoteAddr = ip
	l.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusServiceUnavailable {
		t.Fatalf("rate-limited request status = %d, want %d", rec2.Code, http.StatusServiceUnavailable)
	}

	clock.Advance(1 * time.Second)
	rec3 := httptest.NewRecorder()
	req3 := httptest.NewRequest(http.MethodGet, "/v1/peer/connect", nil)
	req3.RemoteAddr = ip
	l.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusOK {
		t.Fatalf("request after refill status = %d, want %d", rec3.Code, http.StatusOK)
	}
}

func TestServeHTTPDistinctIPsHaveIndependentConcurrencyCaps(t *testing.T) {
	// A noisy IP at its cap must not affect a distinct IP (package doc:
	// per-IP keying so one IP can never starve admission fleet-wide).
	const heldIP = "203.0.113.20:1"
	started := make(chan struct{})
	release := make(chan struct{})
	// Only the held IP's request blocks; a different IP must pass straight
	// through, proving the two IPs' caps are independent.
	blocking := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.RemoteAddr == heldIP {
			close(started)
			<-release
		}
	})
	l := New(blocking, Options{MaxPerIP: 1})

	var wg sync.WaitGroup
	wg.Add(1)
	rec1 := httptest.NewRecorder()
	req1 := httptest.NewRequest(http.MethodGet, "/v1/peer/connect", nil)
	req1.RemoteAddr = heldIP
	go func() {
		defer wg.Done()
		l.ServeHTTP(rec1, req1)
	}()
	<-started
	defer func() {
		close(release)
		wg.Wait()
	}()

	rec2 := httptest.NewRecorder()
	req2 := httptest.NewRequest(http.MethodGet, "/v1/peer/connect", nil)
	req2.RemoteAddr = "203.0.113.21:1"
	l.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("a distinct IP's request status = %d, want %d (must not be blocked by another IP's cap)", rec2.Code, http.StatusOK)
	}
}

func TestSetAdmissionChangesThePerIPCapLive(t *testing.T) {
	l := New(okHandler, Options{MaxPerIP: 1})
	const ip = "10.0.0.9"
	if got := l.admit(ip); got != admitted {
		t.Fatalf("first admit = %d", got)
	}
	if got := l.admit(ip); got != rejectConc {
		t.Fatalf("second admit = %d, want rejectConc", got)
	}
	l.SetAdmission(2, 0, 0)
	if got := l.admit(ip); got != admitted {
		t.Fatalf("admit after raising the cap = %d, want admitted", got)
	}
}
