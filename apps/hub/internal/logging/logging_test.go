package logging

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"strings"
	"testing"
)

// secretValue is a value that must never appear verbatim in rendered log
// output when it is attached to a sensitive-looking key.
const secretValue = "s3cr3t-do-not-leak-9f8a7b"

func TestNewDefaultsToJSONAndInfo(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, Options{})

	logger.Debug("should not appear")
	logger.Info("hello", "k", "v")

	out := buf.String()
	if strings.Contains(out, "should not appear") {
		t.Fatalf("default level must be info, debug line leaked: %q", out)
	}
	if !strings.Contains(out, `"msg":"hello"`) {
		t.Fatalf("expected JSON-formatted output, got %q", out)
	}
	var decoded map[string]any
	if err := json.Unmarshal(bytes.TrimSpace(buf.Bytes()), &decoded); err != nil {
		t.Fatalf("default format must be valid JSON lines: %v\noutput: %q", err, out)
	}
}

func TestNewTextFormat(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, Options{Format: "text"})
	logger.Info("hello")

	out := buf.String()
	if strings.HasPrefix(strings.TrimSpace(out), "{") {
		t.Fatalf("text format must not render as JSON, got %q", out)
	}
	if !strings.Contains(out, "msg=hello") {
		t.Fatalf("text format should contain msg=hello, got %q", out)
	}
}

func TestNewFormatCaseInsensitive(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, Options{Format: "TEXT"})
	logger.Info("hello")

	if strings.HasPrefix(strings.TrimSpace(buf.String()), "{") {
		t.Fatalf("format matching must be case-insensitive, got %q", buf.String())
	}
}

func TestNewUnknownFormatDefaultsToJSON(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, Options{Format: "yaml"})
	logger.Info("hello")

	if !strings.HasPrefix(strings.TrimSpace(buf.String()), "{") {
		t.Fatalf("unknown format must default to JSON, got %q", buf.String())
	}
}

func TestParseLevel(t *testing.T) {
	cases := []struct {
		in   string
		want slog.Level
	}{
		{"debug", slog.LevelDebug},
		{"DEBUG", slog.LevelDebug},
		{"warn", slog.LevelWarn},
		{"warning", slog.LevelWarn},
		{"error", slog.LevelError},
		{"info", slog.LevelInfo},
		{"", slog.LevelInfo},
		{"nonsense", slog.LevelInfo},
	}
	for _, tc := range cases {
		t.Run(tc.in, func(t *testing.T) {
			if got := parseLevel(tc.in); got != tc.want {
				t.Fatalf("parseLevel(%q) = %v, want %v", tc.in, got, tc.want)
			}
		})
	}
}

func TestNewLevelGatesDebugAndWarn(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, Options{Level: "warn"})

	logger.Info("info line")
	logger.Warn("warn line")

	out := buf.String()
	if strings.Contains(out, "info line") {
		t.Fatalf("warn level must suppress info lines, got %q", out)
	}
	if !strings.Contains(out, "warn line") {
		t.Fatalf("warn level must allow warn lines, got %q", out)
	}
}

// --- Redaction: the security-critical behavior of this package. ---

func TestRedactAttrRedactsSensitiveKeys(t *testing.T) {
	sensitiveAttrKeys := []string{
		"token", "Token", "access_token", "token_hash",
		"secret", "client_secret",
		"password", "passwd",
		"api_key", "private_key", "public_key", "key",
		"Authorization", "authorization",
		"auth",
		"body", "message_body",
		"payload",
		"signature",
		"signed",
		"credential",
		"invite_url", "inviteUrl", "inviteurl",
		"fingerprint_raw",
	}
	for _, key := range sensitiveAttrKeys {
		t.Run(key, func(t *testing.T) {
			var buf bytes.Buffer
			logger := New(&buf, Options{})
			logger.Info("event", key, secretValue)

			out := buf.String()
			if strings.Contains(out, secretValue) {
				t.Fatalf("secret leaked for key %q: %q", key, out)
			}
			if !strings.Contains(out, redactedValue) {
				t.Fatalf("expected redacted marker for key %q, got %q", key, out)
			}
		})
	}
}

func TestRedactAttrLeavesNonSensitiveKeysAlone(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, Options{})
	logger.Info("event", "peer_id", "peer_123", "status", "ok")

	out := buf.String()
	if !strings.Contains(out, "peer_123") {
		t.Fatalf("non-sensitive value must not be redacted, got %q", out)
	}
	if strings.Contains(out, redactedValue) {
		t.Fatalf("no redaction should have occurred, got %q", out)
	}
}

func TestRedactAttrAppliesToTextFormatToo(t *testing.T) {
	var buf bytes.Buffer
	logger := New(&buf, Options{Format: "text"})
	logger.Info("event", "api_token", secretValue)

	out := buf.String()
	if strings.Contains(out, secretValue) {
		t.Fatalf("secret leaked in text format: %q", out)
	}
}

func TestRedactAttrDirectly(t *testing.T) {
	a := redactAttr(nil, slog.String("owner_password", secretValue))
	if a.Value.String() != redactedValue {
		t.Fatalf("redactAttr value = %q, want %q", a.Value.String(), redactedValue)
	}

	a = redactAttr(nil, slog.String("status", "ok"))
	if a.Value.String() != "ok" {
		t.Fatalf("redactAttr must leave non-sensitive values untouched, got %q", a.Value.String())
	}
}

func TestSwapHandlerAppliesANewLevelAndFormat(t *testing.T) {
	var buf bytes.Buffer
	logger, swap := NewSwap(&buf, Options{Level: "info", Format: "json"})
	logger.Debug("hidden")
	if buf.Len() != 0 {
		t.Fatalf("debug passed at info: %q", buf.String())
	}
	swap.Set("debug", "text")
	logger.Debug("shown", "k", "v")
	out := buf.String()
	if !strings.Contains(out, "shown") || strings.HasPrefix(strings.TrimSpace(out), "{") {
		t.Fatalf("level or format did not change: %q", out)
	}
}
