package api

import (
	"bufio"
	"errors"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/openclaw/superlink/hub/internal/ratelimit"
	"github.com/openclaw/superlink/hub/internal/sourceaddr"
)

// AdmissionOptions bounds unauthenticated and owner REST traffic before JSON,
// database, or signature work. The bucket is the TCP peer, unless that peer
// is a loopback or private proxy. Then the client is taken from X-Forwarded-For.
type AdmissionOptions struct {
	QPS           float64
	Burst         int
	MaxConcurrent int
}

type admissionClient struct {
	bucket   *ratelimit.TokenBucket
	lastSeen time.Time
}

type admissionLimiter struct {
	next      http.Handler
	opts      AdmissionOptions
	mu        sync.Mutex
	clients   map[string]*admissionClient
	sem       chan struct{}
	lastSweep time.Time
}

// NewAdmissionLimiter wraps the REST API with per-source rate and global
// concurrency limits. Health probes remain available during abusive traffic.
func NewAdmissionLimiter(next http.Handler, opts AdmissionOptions) http.Handler {
	if opts.QPS <= 0 || opts.Burst <= 0 || opts.MaxConcurrent <= 0 {
		panic("api: admission limits must be positive")
	}
	return &admissionLimiter{
		next: next, opts: opts, clients: map[string]*admissionClient{},
		sem: make(chan struct{}, opts.MaxConcurrent), lastSweep: time.Now(),
	}
}

func (l *admissionLimiter) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	// /readyz checks the database, so it keeps the same admission limits as other
	// routes. /healthz stays exempt: it returns a fixed body and touches no pool.
	if r.URL.Path == "/healthz" {
		l.next.ServeHTTP(w, r)
		return
	}
	if !l.allow(sourceaddr.Key(r), time.Now()) {
		writeProblem(w, http.StatusTooManyRequests)
		return
	}
	select {
	case l.sem <- struct{}{}:
		var once sync.Once
		release := func() { once.Do(func() { <-l.sem }) }
		defer release()
		// A hijacked WebSocket stays inside this handler for its whole life.
		// Returning the slot at hijack keeps the handshake and the subscription
		// off the shared REST semaphore.
		w = &hijackRelease{ResponseWriter: w, release: release}
	default:
		writeProblem(w, http.StatusTooManyRequests)
		return
	}
	l.next.ServeHTTP(w, r)
}

func (l *admissionLimiter) allow(ip string, now time.Time) bool {
	l.mu.Lock()
	if now.Sub(l.lastSweep) >= time.Minute {
		for key, client := range l.clients {
			if now.Sub(client.lastSeen) > 10*time.Minute {
				delete(l.clients, key)
			}
		}
		l.lastSweep = now
	}
	client := l.clients[ip]
	if client == nil {
		client = &admissionClient{bucket: ratelimit.New(l.opts.QPS, l.opts.Burst)}
		l.clients[ip] = client
	}
	client.lastSeen = now
	l.mu.Unlock()
	return client.bucket.Allow()
}

// hijackRelease returns the admission slot when the connection is hijacked.
// coder/websocket prefers a writer that implements Hijacker over Unwrap, so
// this wrapper's Hijack runs instead of the underlying one.
type hijackRelease struct {
	http.ResponseWriter
	release func()
}

func (h *hijackRelease) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := h.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errors.New("admission: response writer cannot be hijacked")
	}
	conn, rw, err := hj.Hijack()
	if err == nil && h.release != nil {
		h.release()
		h.release = nil
	}
	return conn, rw, err
}

func (h *hijackRelease) Unwrap() http.ResponseWriter { return h.ResponseWriter }
