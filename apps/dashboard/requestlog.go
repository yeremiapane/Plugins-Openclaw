package main

import (
	"log/slog"
	"net/http"
	"strings"
	"time"
)

// statusWriter remembers the status a handler sent. It forwards Flush and Unwrap, so the event stream
// (server-sent events) and http.ResponseController keep working through it.
type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) {
	if w.status == 0 {
		w.status = code
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(b)
}

func (w *statusWriter) Flush() {
	if f, ok := w.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

func (w *statusWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

// logRequests writes one line for an API call that failed (status 400 and up) or that the browser gave up on
// before the answer was sent. A request that never arrives leaves no line, which says the trouble is on the
// way to the dashboard. It records the method, the path without the query, the status, the time taken and the
// Host header; never a body, a cookie, a token or the query string.
func logRequests(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			next.ServeHTTP(w, r)
			return
		}
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w}
		next.ServeHTTP(sw, r)
		aborted := r.Context().Err() != nil
		if sw.status < 400 && !aborted {
			return
		}
		level := slog.LevelWarn
		if sw.status < 500 && !aborted {
			level = slog.LevelInfo
		}
		slog.Log(r.Context(), level, "dashboard request failed",
			"method", r.Method, "path", r.URL.Path, "status", sw.status, "ms", time.Since(start).Milliseconds(),
			"aborted", aborted, "host", r.Host)
	})
}
