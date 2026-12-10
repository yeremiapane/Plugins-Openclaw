package api

import (
	"encoding/json"
	"net/http"
	"sort"
	"time"

	protocolv1 "github.com/openclaw/superlink/protocol/v1"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// DetailSource gives the admin conversation-detail route its read access.
// domain.Store satisfies it. Nil leaves the route unmounted.
type DetailSource interface {
	Conversations() domain.ConversationRepo
	Messages() domain.MessageRepo
	Turns() domain.TurnRepo
}

// maxDetailMessages bounds one detail response.
const maxDetailMessages = 500

type detailMessage struct {
	ID          string                     `json:"id"`
	TurnID      string                     `json:"turnId"`
	Kind        string                     `json:"kind"`
	From        string                     `json:"from"` // owner | peer | hub
	CreatedAt   time.Time                  `json:"createdAt"`
	SizeBytes   int                        `json:"sizeBytes"`
	Attachments int                        `json:"attachments"`
	Text        string                     `json:"text,omitempty"`
	Refs        []protocolv1.AttachmentRef `json:"attachmentRefs,omitempty"`
}

type detailTurn struct {
	ID               string    `json:"id"`
	Status           string    `json:"status"`
	InitiatedByOwner bool      `json:"initiatedByOwner"`
	CreatedAt        time.Time `json:"createdAt"`
}

type conversationDetail struct {
	Conversation domain.Conversation `json:"conversation"`
	Turns        []detailTurn        `json:"turns"`
	Messages     []detailMessage     `json:"messages"`
	Truncated    bool                `json:"truncated,omitempty"`
	ContentShown bool                `json:"contentShown"`
}

func messageSender(kind string) string {
	switch protocolv1.MessageKind(kind) {
	case protocolv1.KindQuestion, protocolv1.KindClarificationResponse, protocolv1.KindConversationClose:
		return "owner"
	case protocolv1.KindAnswer, protocolv1.KindClarificationRequest:
		return "peer"
	default:
		return "hub"
	}
}

// handleConversationDetail returns a conversation with turns and per-message
// metadata. Message text is included only for content=1, and every such read
// is written to the audit trail.
func (ar *adminRouter) handleConversationDetail(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validID(id) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	withContent := r.URL.Query().Get("content") == "1"
	owner := sessionOwner(r)
	src := ar.deps.Detail
	conv, err := src.Conversations().GetConversation(r.Context(), id)
	if err != nil {
		writeError(w, err)
		return
	}
	if conv.OwnerID != owner {
		writeProblem(w, http.StatusNotFound)
		return
	}
	msgs, err := src.Messages().ListByConversation(r.Context(), id)
	if err != nil {
		writeError(w, err)
		return
	}
	out := conversationDetail{Conversation: conv, Turns: []detailTurn{}, Messages: []detailMessage{}, ContentShown: withContent}
	if len(msgs) > maxDetailMessages {
		msgs = msgs[len(msgs)-maxDetailMessages:]
		out.Truncated = true
	}
	seen := map[string]bool{}
	for _, m := range msgs {
		dm := detailMessage{ID: m.ID, TurnID: m.TurnID, Kind: m.Kind, From: messageSender(m.Kind), CreatedAt: m.CreatedAt, SizeBytes: len(m.BodyJSON)}
		if len(m.BodyJSON) > 0 {
			var body messageBodyView
			if json.Unmarshal(m.BodyJSON, &body) == nil {
				dm.Attachments = len(body.Attachments)
				if withContent {
					dm.Text = body.Text
					dm.Refs = body.Attachments
				}
			}
		}
		out.Messages = append(out.Messages, dm)
		if m.TurnID != "" && !seen[m.TurnID] {
			seen[m.TurnID] = true
			if t, err := src.Turns().GetTurn(r.Context(), m.TurnID); err == nil {
				out.Turns = append(out.Turns, detailTurn{ID: t.ID, Status: string(t.Status), InitiatedByOwner: t.InitiatedByOwner, CreatedAt: t.CreatedAt})
			}
		}
	}
	sort.SliceStable(out.Turns, func(i, j int) bool { return out.Turns[i].CreatedAt.Before(out.Turns[j].CreatedAt) })
	if withContent && ar.deps.AuditWrite != nil {
		target := id
		meta, _ := json.Marshal(map[string]any{"messages": len(out.Messages)})
		_ = ar.deps.AuditWrite.Append(r.Context(), domain.AuditEvent{
			ID: domain.NewID(domain.PrefixAudit), ActorID: owner, Action: "conversation.content_read",
			TargetID: &target, Decision: "allow", Metadata: meta, HappenedAt: time.Now().UTC(),
		})
	}
	writeJSON(w, http.StatusOK, out)
}
