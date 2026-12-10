package domain

import (
	"crypto/rand"
	"time"

	"github.com/oklog/ulid/v2"
)

// ID prefixes keep identifiers self-describing in logs and audit records.
const (
	PrefixOwner        = "own"
	PrefixOwnerKey     = "ownk"
	PrefixInvite       = "inv"
	PrefixPeer         = "peer"
	PrefixPairing      = "pair"
	PrefixApproval     = "appr"
	PrefixConversation = "conv"
	PrefixTurn         = "turn"
	PrefixMessage      = "msg"
	PrefixDelivery     = "del"
	PrefixAudit        = "aud"
	PrefixAttachment   = "att"
	PrefixBinding      = "bind"
)

// NewID returns a prefixed, lexicographically sortable ULID-based identifier,
// e.g. "conv_01J...". crypto/rand is used for entropy and is safe for
// concurrent use.
func NewID(prefix string) string {
	id := ulid.MustNew(ulid.Timestamp(time.Now()), rand.Reader)
	return prefix + "_" + id.String()
}
