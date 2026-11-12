package v1

// Shared Go/TypeScript vectors keep ACL and envelope validation in sync.

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// Field names mirror the shared kinds-acl.json contract.
type kindsACLVectors struct {
	KnownKinds        []string         `json:"knownKinds"`
	UnknownKinds      []string         `json:"unknownKinds"`
	OwnerAllowed      []string         `json:"ownerAllowed"`
	PeerAllowed       []string         `json:"peerAllowed"`
	HubAllowed        []string         `json:"hubAllowed"`
	RejectedFromPeer  []string         `json:"rejectedFromPeer"`
	ConversationBound map[string]bool  `json:"conversationBound"`
	StructuralCases   []structuralCase `json:"structuralCases"`
}

type structuralCase struct {
	Name     string          `json:"name"`
	Envelope json.RawMessage `json:"envelope"`
	Valid    bool            `json:"valid"`
}

func contractRepoRoot(t *testing.T) string {
	t.Helper()
	dir, err := os.Getwd()
	if err != nil {
		t.Fatalf("getwd: %v", err)
	}
	for {
		if _, err := os.Stat(filepath.Join(dir, "go.work")); err == nil {
			return dir
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			t.Fatalf("go.work not found walking up from %s", dir)
		}
		dir = parent
	}
}

func contractVectorsDir(t *testing.T) string {
	t.Helper()
	return filepath.Join(contractRepoRoot(t), "tests", "contract", "vectors")
}

func loadKindsACLVectors(t *testing.T) kindsACLVectors {
	t.Helper()
	path := filepath.Join(contractVectorsDir(t), "kinds-acl.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v (run `go test -tags contractgen -run TestGenerateContractVectors ./v1` to regenerate)", path, err)
	}
	var v kindsACLVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("unmarshal %s: %v", path, err)
	}
	return v
}

func writeContractVectorFile(t *testing.T, path string, v any) {
	t.Helper()
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatalf("mkdir: %v", err)
	}
	if err := os.WriteFile(path, append(b, '\n'), 0o644); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}

// TestKindsACLContractVectors validates Go behavior against shared vectors.
func TestKindsACLContractVectors(t *testing.T) {
	v := loadKindsACLVectors(t)

	for _, k := range v.KnownKinds {
		kind := MessageKind(k)
		if !IsKnownKind(kind) {
			t.Fatalf("IsKnownKind(%s) = false, want true", k)
		}
		if got := AllowedFromOwner(kind); got != contains(v.OwnerAllowed, k) {
			t.Fatalf("AllowedFromOwner(%s) = %v, want %v", k, got, contains(v.OwnerAllowed, k))
		}
		if got := AllowedFromPeer(kind); got != contains(v.PeerAllowed, k) {
			t.Fatalf("AllowedFromPeer(%s) = %v, want %v", k, got, contains(v.PeerAllowed, k))
		}
		if got := AllowedFromHub(kind); got != contains(v.HubAllowed, k) {
			t.Fatalf("AllowedFromHub(%s) = %v, want %v", k, got, contains(v.HubAllowed, k))
		}
		if got := ExplicitlyRejectedFromPeer(kind); got != contains(v.RejectedFromPeer, k) {
			t.Fatalf("ExplicitlyRejectedFromPeer(%s) = %v, want %v", k, got, contains(v.RejectedFromPeer, k))
		}
		wantBound, ok := v.ConversationBound[k]
		if !ok {
			t.Fatalf("vector missing conversationBound entry for %s", k)
		}
		if got := IsConversationBound(kind); got != wantBound {
			t.Fatalf("IsConversationBound(%s) = %v, want %v", k, got, wantBound)
		}
	}

	for _, k := range v.UnknownKinds {
		if IsKnownKind(MessageKind(k)) {
			t.Fatalf("IsKnownKind(%s) = true, want false", k)
		}
	}

	for _, c := range v.StructuralCases {
		c := c
		t.Run(c.Name, func(t *testing.T) {
			var env Envelope
			unmarshalErr := json.Unmarshal(c.Envelope, &env)
			var validateErr error
			if unmarshalErr == nil {
				validateErr = Validate(env, 0)
			}
			got := unmarshalErr == nil && validateErr == nil
			if got != c.Valid {
				t.Fatalf("case %q: valid = %v (unmarshalErr=%v validateErr=%v), want %v",
					c.Name, got, unmarshalErr, validateErr, c.Valid)
			}
		})
	}
}
