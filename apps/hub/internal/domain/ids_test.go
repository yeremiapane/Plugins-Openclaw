package domain

import (
	"strings"
	"testing"
	"time"

	"github.com/oklog/ulid/v2"
)

func TestNewIDHasExpectedPrefixAndFormat(t *testing.T) {
	cases := []string{
		PrefixOwner, PrefixOwnerKey, PrefixInvite, PrefixPeer, PrefixPairing,
		PrefixApproval, PrefixConversation, PrefixTurn, PrefixMessage,
		PrefixDelivery, PrefixAudit, PrefixAttachment,
	}
	for _, prefix := range cases {
		t.Run(prefix, func(t *testing.T) {
			id := NewID(prefix)

			wantPrefix := prefix + "_"
			if !strings.HasPrefix(id, wantPrefix) {
				t.Fatalf("NewID(%q) = %q, want prefix %q", prefix, id, wantPrefix)
			}

			ulidPart := strings.TrimPrefix(id, wantPrefix)
			if _, err := ulid.ParseStrict(ulidPart); err != nil {
				t.Fatalf("NewID(%q) ulid part %q does not parse as a strict ULID: %v", prefix, ulidPart, err)
			}
		})
	}
}

func TestNewIDIsUniqueAcrossCalls(t *testing.T) {
	const n = 1000
	seen := make(map[string]bool, n)
	for i := 0; i < n; i++ {
		id := NewID(PrefixMessage)
		if seen[id] {
			t.Fatalf("NewID produced a duplicate id on call %d: %q", i, id)
		}
		seen[id] = true
	}
}

func TestNewIDTimestampComponentAdvancesOverTime(t *testing.T) {
	// NewID uses crypto/rand (not ulid.Monotonic) for entropy, so two ids
	// minted within the same millisecond are not guaranteed to sort by
	// random bytes alone; only the embedded timestamp is guaranteed
	// non-decreasing. Sleep past a millisecond boundary and compare the
	// decoded timestamps, not the raw strings.
	first := parseULIDPart(t, NewID(PrefixTurn))
	time.Sleep(2 * time.Millisecond)
	second := parseULIDPart(t, NewID(PrefixTurn))

	if second.Time() < first.Time() {
		t.Fatalf("expected non-decreasing embedded timestamps, got %d then %d", first.Time(), second.Time())
	}
}

func parseULIDPart(t *testing.T, id string) ulid.ULID {
	t.Helper()
	idx := strings.IndexByte(id, '_')
	if idx < 0 {
		t.Fatalf("id %q has no prefix separator", id)
	}
	parsed, err := ulid.ParseStrict(id[idx+1:])
	if err != nil {
		t.Fatalf("parse ulid part of %q: %v", id, err)
	}
	return parsed
}

func TestNewIDEmptyPrefix(t *testing.T) {
	// NewID does not validate the prefix; an empty prefix is passed through
	// as documented behavior (not a guess at unimplemented validation).
	id := NewID("")
	if !strings.HasPrefix(id, "_") {
		t.Fatalf("NewID(\"\") = %q, want it to start with the separator underscore", id)
	}
}
