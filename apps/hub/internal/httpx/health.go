// Package httpx provides the minimal HTTP surface for the foundation wave:
// liveness and readiness probes. Business routes are added by later waves.
package httpx

import (
	"context"
	"net/http"
	"time"
)

// Pinger is the subset of a Store needed for readiness checks.
type Pinger interface {
	Ping(ctx context.Context) error
}

// Healthz is a liveness probe: it reports that the process is running and does
// not touch the database or leak any sensitive information.
func Healthz() http.HandlerFunc {
	return func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}
}

// Readyz is a readiness probe. If p is nil (degraded/health-only mode) it
// reports 503 with a neutral body. Otherwise it pings the backend with a short
// timeout and returns 200 only when the backend is reachable. No backend error
// detail is exposed to the caller.
func Readyz(p Pinger, timeout time.Duration) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		if p == nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("no datastore"))
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		if err := p.Ping(ctx); err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte("not ready"))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ready"))
	}
}
