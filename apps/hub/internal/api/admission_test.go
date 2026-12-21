package api

import (
	"bufio"
	"net"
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
	if got := request("/readyz"); got != http.StatusTooManyRequests {
		t.Fatalf("readyz status = %d, want 429; readiness pings must not bypass admission", got)
	}
}

func TestAdmissionLimiterUsesForwardedClientOnlyBehindAPrivatePeer(t *testing.T) {
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
	h := NewAdmissionLimiter(next, AdmissionOptions{QPS: 0.001, Burst: 1, MaxConcurrent: 8})
	request := func(remote, forwarded string) int {
		r := httptest.NewRequest(http.MethodPost, "/v1/enroll/redeem", nil)
		r.RemoteAddr = remote
		if forwarded != "" {
			r.Header.Set("X-Forwarded-For", forwarded)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	if got := request("172.18.0.2:1234", "203.0.113.10"); got != http.StatusNoContent {
		t.Fatalf("first forwarded client = %d", got)
	}
	if got := request("172.18.0.2:1234", "203.0.113.10"); got != http.StatusTooManyRequests {
		t.Fatalf("same forwarded client = %d, want 429", got)
	}
	if got := request("172.18.0.2:1234", "203.0.113.11"); got != http.StatusNoContent {
		t.Fatalf("other forwarded client = %d", got)
	}
	if got := request("[2001:db8:4:4::1]:1", ""); got != http.StatusNoContent {
		t.Fatalf("first ipv6 = %d", got)
	}
	if got := request("[2001:db8:4:4::ffff]:1", ""); got != http.StatusTooManyRequests {
		t.Fatalf("same /64 = %d, want 429", got)
	}
	if got := request("192.0.2.30:9", "198.51.100.1"); got != http.StatusNoContent {
		t.Fatalf("public peer = %d", got)
	}
	if got := request("192.0.2.30:9", "198.51.100.2"); got != http.StatusTooManyRequests {
		t.Fatalf("public peer ignored the forwarded header, status = %d, want 429", got)
	}
}

type pipeHijacker struct {
	http.ResponseWriter
	conn net.Conn
}

func (p pipeHijacker) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	return p.conn, bufio.NewReadWriter(bufio.NewReader(p.conn), bufio.NewWriter(p.conn)), nil
}

func TestAdmissionReleasesTheSlotWhenTheConnectionIsHijacked(t *testing.T) {
	started := make(chan struct{})
	hold := make(chan struct{})
	var calls int
	var hijackErr error
	next := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls++
		if calls == 1 {
			if _, _, err := w.(http.Hijacker).Hijack(); err != nil {
				hijackErr = err
			}
			close(started)
			<-hold
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	h := NewAdmissionLimiter(next, AdmissionOptions{QPS: 100, Burst: 10, MaxConcurrent: 1})
	serverConn, clientConn := net.Pipe()
	defer serverConn.Close()
	defer clientConn.Close()
	go func() {
		r := httptest.NewRequest(http.MethodGet, "/v1/conversations/conv_1/subscribe", nil)
		r.RemoteAddr = "192.0.2.40:1"
		h.ServeHTTP(pipeHijacker{ResponseWriter: httptest.NewRecorder(), conn: serverConn}, r)
	}()
	<-started
	if hijackErr != nil {
		t.Fatalf("hijack: %v", hijackErr)
	}
	r := httptest.NewRequest(http.MethodPost, "/v1/enroll/redeem", nil)
	r.RemoteAddr = "192.0.2.41:1"
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != http.StatusNoContent {
		t.Fatalf("request during a hijacked handler = %d, want 204", w.Code)
	}
	close(hold)
}
