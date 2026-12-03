// Package logging configures structured slog logging with secret redaction.
// It never logs tokens, private keys, raw invite URLs, or message bodies.
package logging

import (
	"context"
	"io"
	"log/slog"
	"strings"
	"sync"
)

// redactedValue replaces any sensitive attribute value.
const redactedValue = "[REDACTED]"

// sensitiveKeys are attribute key substrings whose values are always redacted.
// Matching is case-insensitive and substring-based so e.g. "token_hash",
// "authorization", "private_key", "message_body" are all caught.
var sensitiveKeys = []string{
	"token",
	"secret",
	"password",
	"passwd",
	"key", // public_key, private_key, api_key, ...
	"authorization",
	"auth",
	"body",
	"payload",
	"signature",
	"signed",
	"credential",
	"invite_url",
	"inviteurl",
	"fingerprint_raw",
}

// redactAttr is a slog.ReplaceAttr that redacts sensitive attribute values.
func redactAttr(_ []string, a slog.Attr) slog.Attr {
	lower := strings.ToLower(a.Key)
	for _, s := range sensitiveKeys {
		if strings.Contains(lower, s) {
			a.Value = slog.StringValue(redactedValue)
			return a
		}
	}
	return a
}

// Options configure logger construction.
type Options struct {
	// Level is debug|info|warn|error (defaults to info on unknown input).
	Level string
	// Format is json|text (defaults to json on unknown input).
	Format string
}

// New returns a redacting slog.Logger writing to w.
func New(w io.Writer, opts Options) *slog.Logger {
	handlerOpts := &slog.HandlerOptions{
		Level:       parseLevel(opts.Level),
		ReplaceAttr: redactAttr,
	}
	var h slog.Handler
	if strings.EqualFold(opts.Format, "text") {
		h = slog.NewTextHandler(w, handlerOpts)
	} else {
		h = slog.NewJSONHandler(w, handlerOpts)
	}
	return slog.New(h)
}

// SwapHandler is a slog.Handler whose level and format can be replaced.
type SwapHandler struct {
	mu sync.RWMutex
	w  io.Writer
	h  slog.Handler
}

// NewSwap returns a logger whose level and format follow Set.
func NewSwap(w io.Writer, opts Options) (*slog.Logger, *SwapHandler) {
	s := &SwapHandler{w: w}
	s.Set(opts.Level, opts.Format)
	return slog.New(s), s
}

// Set replaces the handler. Later records use the new level and format.
func (s *SwapHandler) Set(level, format string) {
	h := buildHandler(s.w, Options{Level: level, Format: format})
	s.mu.Lock()
	s.h = h
	s.mu.Unlock()
}

func (s *SwapHandler) Enabled(ctx context.Context, level slog.Level) bool {
	s.mu.RLock()
	h := s.h
	s.mu.RUnlock()
	return h.Enabled(ctx, level)
}

func (s *SwapHandler) Handle(ctx context.Context, r slog.Record) error {
	s.mu.RLock()
	h := s.h
	s.mu.RUnlock()
	return h.Handle(ctx, r)
}

func (s *SwapHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	s.mu.RLock()
	h := s.h
	s.mu.RUnlock()
	return h.WithAttrs(attrs)
}

func (s *SwapHandler) WithGroup(name string) slog.Handler {
	s.mu.RLock()
	h := s.h
	s.mu.RUnlock()
	return h.WithGroup(name)
}

func buildHandler(w io.Writer, opts Options) slog.Handler {
	handlerOpts := &slog.HandlerOptions{
		Level:       parseLevel(opts.Level),
		ReplaceAttr: redactAttr,
	}
	if strings.EqualFold(opts.Format, "text") {
		return slog.NewTextHandler(w, handlerOpts)
	}
	return slog.NewJSONHandler(w, handlerOpts)
}

// parseLevel maps a string level to slog.Level, defaulting to Info.
func parseLevel(level string) slog.Level {
	switch strings.ToLower(level) {
	case "debug":
		return slog.LevelDebug
	case "warn", "warning":
		return slog.LevelWarn
	case "error":
		return slog.LevelError
	default:
		return slog.LevelInfo
	}
}
