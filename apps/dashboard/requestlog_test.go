package main

import (
	"bytes"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func captureLog(t *testing.T) *bytes.Buffer {
	t.Helper()
	var buf bytes.Buffer
	old := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&buf, nil)))
	t.Cleanup(func() { slog.SetDefault(old) })
	return &buf
}

func TestLogRequestsRecordsFailuresOnly(t *testing.T) {
	buf := captureLog(t)
	h := logRequests(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/ok":
			w.WriteHeader(http.StatusOK)
		case "/api/denied":
			http.Error(w, "no", http.StatusForbidden)
		default:
			http.Error(w, "boom", http.StatusBadGateway)
		}
	}))
	for _, p := range []string{"/api/ok?secret=1", "/api/denied?token=abc", "/api/down", "/index.html"} {
		h.ServeHTTP(httptest.NewRecorder(), httptest.NewRequest("POST", p, strings.NewReader(`{"password":"x"}`)))
	}
	out := buf.String()
	if strings.Contains(out, "/api/ok") || strings.Contains(out, "index.html") {
		t.Fatalf("a good call or a static file was logged:\n%s", out)
	}
	for _, want := range []string{"path=/api/denied", "status=403", "path=/api/down", "status=502", "level=WARN"} {
		if !strings.Contains(out, want) {
			t.Fatalf("missing %q in:\n%s", want, out)
		}
	}
	for _, secret := range []string{"token=abc", "secret=1", "password"} {
		if strings.Contains(out, secret) {
			t.Fatalf("the log carries %q:\n%s", secret, out)
		}
	}
}

func TestLogRequestsKeepsFlushForEventStreams(t *testing.T) {
	buf := captureLog(t)
	rec := httptest.NewRecorder()
	logRequests(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f, ok := w.(http.Flusher)
		if !ok {
			t.Fatal("the wrapped writer lost Flush")
		}
		_, _ = w.Write([]byte("event: x\n\n"))
		f.Flush()
	})).ServeHTTP(rec, httptest.NewRequest("GET", "/api/hub/skills/abc/events", nil))
	if !rec.Flushed || buf.Len() != 0 {
		t.Fatalf("flushed=%v log=%q", rec.Flushed, buf.String())
	}
}
