// Package logging configures structured slog logging with secret redaction.
// It never logs tokens, private keys, raw invite URLs, or message bodies.
package logging

import (
	"io"
	"log/slog"
	"strings"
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
