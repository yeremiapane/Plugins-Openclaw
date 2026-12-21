package domain

import (
	"context"
	"encoding/json"
	"regexp"
	"strings"
	"time"

	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// Skill command operations and states.
const (
	SkillOpPut    = "put"
	SkillOpDelete = "delete"
	SkillOpGet    = "get"
	// SkillOpInstall asks the machine to download a skill (a folder, any size) from a URL.
	SkillOpInstall = "install"
	// SkillOpInspect asks the machine to download a source and list the skills in it.
	SkillOpInspect = "inspect"
	// SkillOpConfigGet / SkillOpConfigPut read and change the machine's agent settings (the skill name is always "config").
	SkillOpConfigGet = "config-get"
	SkillOpConfigPut = "config-put"
	// SkillOpConfigModels lists providers (no content) or the models of one provider (content {"provider":id}).
	SkillOpConfigModels = "config-models"
	// SkillOpConfigRawGet / SkillOpConfigRawPut read and replace the whole settings file (secrets masked on read).
	SkillOpConfigRawGet = "config-raw-get"
	SkillOpConfigRawPut = "config-raw-put"
	// SkillOpSecretKey asks the machine for the public key that credentials are sealed to.
	SkillOpSecretKey = "secret-key"
	// SkillOpModelInstall hands the machine a sealed provider credential to register.
	SkillOpModelInstall = "model-install"
	// SkillOpModelLogin starts (or polls) an OAuth device login with the provider; it returns the URL and code to approve.
	SkillOpModelLogin = "model-login"
	// SkillOpAgentAdd / SkillOpAgentUpdate / SkillOpAgentDelete add, rename and delete an agent of the local gateway
	// (the skill name is always "agent"; for update and delete the addressed agent is the target).
	SkillOpAgentAdd    = "agent-add"
	SkillOpAgentUpdate = "agent-update"
	SkillOpAgentDelete = "agent-delete"
	// SkillOpExtGet reads tools and plugins (list, search, info, setup form); SkillOpExtAct changes them
	// (install, remove, enable, settings, credentials, OAuth login). Both return a result; the skill name is "ext".
	SkillOpExtGet = "ext-get"
	SkillOpExtAct = "ext-act"
	// SkillExtName is the fixed "skill" of a tools/plugins command.
	SkillExtName = "ext"
	// SkillConfigName is the fixed "skill" of a config command.
	SkillConfigName = "config"
	// SkillAgentName is the fixed "skill" of an agent-management command.
	SkillAgentName = "agent"

	SkillPending = "pending"
	SkillClaimed = "claimed"
	SkillDone    = "done"
	SkillFailed  = "failed"
	SkillExpired = "expired"

	MaxSkillContent = 16 << 10
	// SkillCommandTTL is how long a command may wait for its executor.
	SkillCommandTTL = 10 * time.Minute
	// SkillClaimLease is how long a claimed command stays invisible. A lost
	// response can be claimed again after this; a fresh claim cannot.
	SkillClaimLease = 45 * time.Second
	// SkillResultTTL is how long a read result stays retrievable.
	SkillResultTTL = 10 * time.Minute
	PrefixSkillCmd = "skc"
)

var skillNameRe = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,63}$`)

// ValidSkillName allows lowercase letters, digits and dashes only, so a name
// can never be a path ("..", "/", "\\", ".").
func ValidSkillName(s string) bool { return skillNameRe.MatchString(s) }

// ValidSkillContent requires a SKILL.md with front matter naming the skill
// and a bounded size; control characters other than whitespace are refused.
func ValidSkillContent(name, content string) bool {
	if len(content) == 0 || len(content) > MaxSkillContent || !strings.HasPrefix(content, "---\n") {
		return false
	}
	end := strings.Index(content[4:], "\n---")
	if end < 0 || !strings.Contains(content[4:4+end], "name: "+name) {
		return false
	}
	for _, r := range content {
		if r < 0x20 && r != '\n' && r != '\t' && r != '\r' {
			return false
		}
	}
	return true
}

// SkillOpReturnsResult reports whether the op hands a result body back (kept briefly).
func SkillOpReturnsResult(op string) bool {
	return op == SkillOpGet || op == SkillOpInspect || op == SkillOpConfigGet || op == SkillOpConfigModels || op == SkillOpConfigRawGet || op == SkillOpSecretKey || op == SkillOpModelLogin || op == SkillOpExtGet || op == SkillOpExtAct
}

// MaxConfigRaw bounds a whole settings file sent to or returned from a machine.
const MaxConfigRaw = 1 << 20

// ValidConfigRaw bounds a replacement settings file: non-empty text without NUL bytes.
func ValidConfigRaw(s string) bool {
	return len(s) > 0 && len(s) <= MaxConfigRaw && !strings.ContainsRune(s, 0)
}

// ValidConfigPatch accepts a small JSON object of setting names to scalar values. The executor
// validates each name and value against the runtime's own list; this only bounds what is queued.
func ValidConfigPatch(s string) bool {
	if len(s) < 2 || len(s) > MaxSkillContent {
		return false
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil || len(m) == 0 || len(m) > 32 {
		return false
	}
	for k, v := range m {
		if k == "" || len(k) > 64 {
			return false
		}
		switch x := v.(type) {
		case string:
			// A sealed credential is ciphertext, longer than an ordinary setting.
			limit := 512
			if k == "sealed" {
				limit = 1024
			}
			if len(x) > limit || strings.ContainsAny(x, "\x00\r\n") {
				return false
			}
		case float64, bool:
		default:
			return false
		}
	}
	return true
}

var modelProviderRe = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

// ValidModelInstall accepts only a sealed credential. A plaintext apiKey is refused
// so the queue never stores a provider secret.
func ValidModelInstall(s string) bool {
	if !ValidConfigPatch(s) {
		return false
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		return false
	}
	if _, ok := m["apiKey"]; ok {
		return false
	}
	sealed, ok := m["sealed"].(string)
	if !ok || len(sealed) < 16 {
		return false
	}
	provider, ok := m["provider"].(string)
	if !ok || !modelProviderRe.MatchString(provider) {
		return false
	}
	return true
}

// MaxSkillSource bounds the source URL of an install.
const MaxSkillSource = 2048

// ValidSkillSource accepts an https URL or "npm:<package>[@version]". The
// source can be anywhere on purpose; the dashboard warns the operator.
func ValidSkillSource(s string) bool {
	if strings.HasPrefix(s, SkillSourcePackagePrefix) {
		return protocolv1.ValidPackageSource(s)
	}
	if len(s) < 8 || len(s) > MaxSkillSource {
		return false
	}
	if !strings.HasPrefix(s, "https://") && !strings.HasPrefix(s, "npm:") {
		return false
	}
	for _, r := range s {
		if r <= 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

// SkillCommand asks one runtime to write or delete one skill. PeerID is empty
// for the owner's own runtimes.
type SkillCommand struct {
	ID        string    `json:"id"`
	OwnerID   string    `json:"-"`
	PeerID    string    `json:"peerId,omitempty"`
	AgentID   string    `json:"agentId"`
	Runtime   string    `json:"runtime"`
	Op        string    `json:"op"`
	Skill     string    `json:"skill"`
	Content   string    `json:"content,omitempty"`
	Status    string    `json:"status"`
	Message   string    `json:"message,omitempty"`
	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// SkillCommandRepo is the queue behind remote skill management.
type SkillCommandRepo interface {
	CreateSkillCommand(ctx context.Context, c SkillCommand) error
	// ClaimSkillCommands moves pending, unexpired commands for one target to
	// claimed and returns them (with content). Expired ones are marked expired.
	ClaimSkillCommands(ctx context.Context, owner, peer, runtime string, now time.Time) ([]SkillCommand, error)
	// FinishSkillCommand records the executor's outcome for a claimed command.
	// It reports false when the command is not claimed by that target.
	// For a "get" command, result carries the skill body and is kept briefly.
	FinishSkillCommand(ctx context.Context, owner, peer, id string, ok bool, message, result string, now time.Time) (bool, error)
	// ListSkillCommands returns recent commands without content, newest first.
	ListSkillCommands(ctx context.Context, owner string, limit int) ([]SkillCommand, error)
	// ExpireSkillCommands marks every pending or claimed command older than
	// SkillCommandTTL as expired and blanks its content. It does not depend on
	// the target peer polling.
	ExpireSkillCommands(ctx context.Context, now time.Time) (int, error)
}
