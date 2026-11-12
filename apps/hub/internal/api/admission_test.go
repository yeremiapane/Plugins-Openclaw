package api

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestAdmissionLimiterRateLimitsPerRemoteIP(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	h := NewAdmissionLimiter(next, AdmissionOptions{QPS: 0.001, Burst: 1, MaxConcurrent: 1})
	request := func(path string) int {
		r := httptest.NewRequest(http.MethodPost, path, nil)
		r.RemoteAddr = "192.0.2.10:1234"
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	if got := request("/v1/enroll/redeem"); got != http.StatusNoContent {
		t.Fatalf("first status = %d", got)
	}
	if got := request("/v1/enroll/redeem"); got != http.StatusTooManyRequests {
		t.Fatalf("second status = %d, want 429", got)
	}
	if got := request("/healthz"); got != http.StatusNoContent {
		t.Fatalf("health status = %d, must bypass admission", got)
	}
}
