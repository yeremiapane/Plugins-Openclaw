package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/openclaw/superlink/hub/internal/attachment"
	"github.com/openclaw/superlink/hub/internal/auth"
	"github.com/openclaw/superlink/hub/internal/domain"
	"github.com/openclaw/superlink/hub/internal/enrollment"
	protocolv1 "github.com/openclaw/superlink/protocol/v1"
)

// Peer links let the admin allow two peers of one owner to talk through the
// Hub, and choose who may start. The Hub relays every question as if the
// owner had asked it, so the receiving peer's plugin needs no change. A link
// is flow control only: it never lets a peer write or update anything.

const (
	actionLinkSet    = "link.set"
	actionLinkRemove = "link.remove"

	maxLinkNameLen = 64
	// A peer lists at most this many of its own started conversations.
	maxLinkConversationList = 50
)

// LinkPairBinding is the live-guard resource id of a link.set proof: the two
// peer ids in canonical order. Dashboard and Hub must build it identically.
func LinkPairBinding(x, y string) string {
	if x > y {
		x, y = y, x
	}
	return x + ":" + y
}

type setLinkRequest struct {
	PeerA     string               `json:"peerA"`
	PeerB     string               `json:"peerB"`
	Direction domain.LinkDirection `json:"direction"`
	Reason    string               `json:"reason"`
	LiveGuard auth.GuardProof      `json:"liveGuard"`
}

func (rt *Router) auditLink(ctx context.Context, actor, action, target, decision string, meta map[string]string) {
	if rt.auditLog == nil {
		return
	}
	raw, _ := json.Marshal(meta)
	_ = rt.auditLog.Append(ctx, domain.AuditEvent{
		ID: domain.NewID(domain.PrefixAudit), ActorID: actor, Action: action,
		TargetID: &target, Decision: decision, Metadata: raw, HappenedAt: time.Now().UTC(),
	})
}

func (rt *Router) handleListLinks(w http.ResponseWriter, r *http.Request) {
	list, err := rt.links.ListLinks(r.Context(), sessionOwner(r))
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"links": list})
}

// activeOwnedPeer returns the peer when it belongs to owner and is active.
func (rt *Router) activeOwnedPeer(ctx context.Context, owner, id string) (domain.Peer, error) {
	p, err := rt.peers.GetPeer(ctx, id)
	if err != nil {
		return domain.Peer{}, err
	}
	if p.OwnerID != owner {
		return domain.Peer{}, domain.ErrNotFound // never reveal another owner's peer
	}
	if p.Status != domain.PeerActive {
		return domain.Peer{}, domain.ErrInvalidState
	}
	return p, nil
}

func (rt *Router) handleSetLink(w http.ResponseWriter, r *http.Request) {
	var req setLinkRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	if !validID(req.PeerA) || !validID(req.PeerB) || req.PeerA == req.PeerB || !domain.ValidLinkDirection(req.Direction) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionLinkSet, PairingID: LinkPairBinding(req.PeerA, req.PeerB)}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	for _, id := range []string{req.PeerA, req.PeerB} {
		if _, err := rt.activeOwnedPeer(r.Context(), owner, id); err != nil {
			writeError(w, err)
			return
		}
	}
	link, ok := domain.NewPeerLink(owner, req.PeerA, req.PeerB, req.Direction, time.Now().UTC())
	if !ok {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	saved, err := rt.links.PutLink(r.Context(), owner, link)
	if err != nil {
		writeError(w, err)
		return
	}
	rt.auditLink(r.Context(), owner, actionLinkSet, saved.ID, "allow", map[string]string{
		"peerA": saved.PeerA, "peerB": saved.PeerB, "direction": string(saved.Direction),
	})
	writeJSON(w, http.StatusOK, saved)
}

func (rt *Router) handleRemoveLink(w http.ResponseWriter, r *http.Request) {
	var req reasonRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	id := r.PathValue("id")
	if !domain.ValidLinkID(id) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	token := auth.EncodeGuardToken(req.LiveGuard)
	if !rt.guard.VerifyLiveGuard(r.Context(), owner, token, enrollment.GuardBinding{Action: actionLinkRemove, PairingID: id}) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	link, removed, err := rt.links.DeleteLink(r.Context(), owner, id)
	if err != nil {
		writeError(w, err)
		return
	}
	if !removed {
		writeProblem(w, http.StatusNotFound)
		return
	}
	rt.auditLink(r.Context(), owner, actionLinkRemove, id, "allow", map[string]string{"peerA": link.PeerA, "peerB": link.PeerB})
	writeJSON(w, http.StatusOK, map[string]string{"status": "removed"})
}

// --- peer side ---

// linkName is how the receiving peer's agent sees the sender: the admin's
// display name, else the peer's own label, else its id. It is trimmed to one
// short line with no brackets so it cannot forge the "[From peer ...]" frame.
func linkName(p domain.Peer) string {
	name := p.ID
	switch {
	case p.DisplayName != nil && strings.TrimSpace(*p.DisplayName) != "":
		name = *p.DisplayName
	case strings.TrimSpace(p.Label) != "":
		name = p.Label
	}
	var b strings.Builder
	for _, c := range name {
		switch {
		case c == '[' || c == ']' || unicode.IsControl(c) || unicode.Is(unicode.Cf, c):
			b.WriteRune(' ')
		default:
			b.WriteRune(c)
		}
	}
	out := strings.Join(strings.Fields(b.String()), " ")
	if utf8.RuneCountInString(out) > maxLinkNameLen {
		out = string([]rune(out)[:maxLinkNameLen])
	}
	if out == "" {
		out = p.ID
	}
	return out
}

func framedQuestion(from domain.Peer, question string) string {
	return framedAgentQuestion(from, question, "", "")
}

// framedAgentQuestion also tells the receiving side which agent asked and which
// agent was meant. Agent ids are validated (no brackets or spaces), so they
// cannot break out of the frame.
func framedAgentQuestion(from domain.Peer, question, fromAgent, toAgent string) string {
	head := "[From peer " + linkName(from)
	if fromAgent != "" {
		head += ", agent " + fromAgent
	}
	if toAgent != "" {
		head += ", for agent " + toAgent
	}
	return head + "] " + question
}

// checkAgentNames refuses a malformed agent id before anything else looks at it.
func checkAgentNames(fromAgent, toAgent string) bool {
	return (fromAgent == "" || domain.ValidAgentRef(fromAgent)) && (toAgent == "" || domain.ValidAgentRef(toAgent))
}

// allowedAgents applies the link's agent rules to the asker's (fromAgent ->
// toAgent). No rules means the whole peer is linked. When a rule names the
// asking agent, that id must be one the peer has published. A refusal is audited.
func (rt *Router) allowedAgents(w http.ResponseWriter, r *http.Request, me domain.Peer, link domain.PeerLink, to, action, fromAgent, toAgent string) bool {
	if link.Policy.AllowsAgents(me.ID, fromAgent, toAgent) && rt.reportedFromAgent(r, me, link, fromAgent) {
		return true
	}
	rt.auditLink(r.Context(), me.ID, action, to, "deny", map[string]string{"from": me.ID, "to": to, "linkId": link.ID, "fromAgent": fromAgent, "toAgent": toAgent, "policy": reasonAgents})
	writePolicyProblem(w, http.StatusForbidden, reasonAgents)
	return false
}

// reportedFromAgent is true when the claim does not need a directory check, or
// the peer's published list contains that id. A lookup error fails closed.
func (rt *Router) reportedFromAgent(r *http.Request, me domain.Peer, link domain.PeerLink, fromAgent string) bool {
	if fromAgent == "" || !link.Policy.RequiresReportedFrom(me.ID) {
		return true
	}
	if rt.agents == nil {
		return false
	}
	byPeer, err := rt.agents.ListPeerAgents(r.Context(), me.OwnerID)
	if err != nil {
		return false
	}
	for _, agent := range byPeer[me.ID] {
		if agent.ID == fromAgent {
			return true
		}
	}
	return false
}

// authedLinkPeer authenticates the caller and returns its active peer record.
func (rt *Router) authedLinkPeer(w http.ResponseWriter, r *http.Request) (domain.Peer, bool) {
	peerID, err := rt.authenticatePeer(w, r)
	if err != nil {
		writeProblem(w, http.StatusUnauthorized)
		return domain.Peer{}, false
	}
	p, err := rt.peers.GetPeer(r.Context(), peerID)
	if err != nil {
		writeError(w, err)
		return domain.Peer{}, false
	}
	if p.Status != domain.PeerActive {
		writeProblem(w, http.StatusForbidden)
		return domain.Peer{}, false
	}
	return p, true
}

type peerLinkView struct {
	PeerID      string `json:"peerId"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
	// CanStart: the caller may open conversations with this peer.
	CanStart bool `json:"canStart"`
	// CanReceive: this peer may open conversations with the caller.
	CanReceive bool `json:"canReceive"`
	// MayAsk lists the agent pairs the caller may use towards this peer, and
	// MayReceive the pairs the other peer may use towards the caller. Empty
	// means the admin did not narrow the link to agents (any agent).
	MayAsk     []agentPair `json:"mayAsk,omitempty"`
	MayReceive []agentPair `json:"mayReceive,omitempty"`
}

type agentPair struct {
	From string `json:"from"`
	To   string `json:"to"`
}

func (rt *Router) handlePeerListLinks(w http.ResponseWriter, r *http.Request) {
	me, ok := rt.authedLinkPeer(w, r)
	if !ok {
		return
	}
	links, err := rt.links.ListLinksForPeer(r.Context(), me.OwnerID, me.ID)
	if err != nil {
		writeError(w, err)
		return
	}
	out := []peerLinkView{}
	for _, l := range links {
		other := l.Other(me.ID)
		p, err := rt.peers.GetPeer(r.Context(), other)
		if err != nil || p.OwnerID != me.OwnerID || p.Status != domain.PeerActive {
			continue
		}
		v := peerLinkView{PeerID: other, Name: linkName(p), CanStart: l.Allows(me.ID, other), CanReceive: l.Allows(other, me.ID)}
		if p.Description != nil {
			v.Description = *p.Description
		}
		for _, rule := range l.Policy.AgentRules {
			switch rule.Peer {
			case me.ID:
				v.MayAsk = append(v.MayAsk, agentPair{From: rule.From, To: rule.To})
			case other:
				v.MayReceive = append(v.MayReceive, agentPair{From: rule.From, To: rule.To})
			}
		}
		out = append(out, v)
	}
	writeJSON(w, http.StatusOK, map[string]any{"peers": out})
}

type linkAskRequest struct {
	ToPeerID string `json:"toPeerId"`
	Question string `json:"question"`
	// FromAgent is the asking agent on the caller's machine and ToAgent the
	// agent wanted on the far peer. Both are optional. A named FromAgent is
	// accepted only when that peer has published the same id.
	FromAgent string `json:"fromAgent,omitempty"`
	ToAgent   string `json:"toAgent,omitempty"`
	// Attachments on a first question must be inline (small); a stored file
	// needs a conversation to belong to, so it goes with a follow-up.
	Attachments []protocolv1.AttachmentRef `json:"attachments,omitempty"`
}

type linkFollowUpRequest struct {
	Question    string                     `json:"question"`
	Attachments []protocolv1.AttachmentRef `json:"attachments,omitempty"`
}

type linkClarifyRequest struct {
	ClarificationID string `json:"clarificationId"`
	Answer          string `json:"answer"`
}

// maxLinkAttachments bounds the files one link message may carry.
const maxLinkAttachments = 5

// linkRefsOK checks the attachment refs a peer put on a link message. Inline
// data is validated by shape and size. A stored reference must be a file this
// Hub holds for the same conversation, uploaded towards the receiving peer, so
// a peer cannot point a question at someone else's file.
func (rt *Router) linkRefsOK(ctx context.Context, owner, convID string, refs []protocolv1.AttachmentRef) bool {
	if len(refs) > maxLinkAttachments || protocolv1.ValidateAttachmentRefs(refs) != nil {
		return false
	}
	for _, ref := range refs {
		if ref.ID == "" {
			continue
		}
		if convID == "" || rt.attachments == nil || !validID(ref.ID) {
			return false
		}
		att, err := rt.attachments.Stat(ctx, owner, ref.ID)
		if err != nil {
			return false
		}
		if att.ConversationID != convID || att.Direction != domain.AttachmentOwnerToPeer {
			return false
		}
	}
	return true
}

// allowedLink loads the one link between from and to and reports whether from
// may talk to to. A missing link is a refusal. A store error is a refusal too:
// an unreadable policy must not fall open. The loaded link is returned so the
// caller does not fetch it again.
func (rt *Router) allowedLink(w http.ResponseWriter, r *http.Request, owner, from, to, action string) (domain.PeerLink, bool) {
	l, err := rt.links.GetLinkBetween(r.Context(), owner, from, to)
	if err != nil {
		if errors.Is(err, domain.ErrNotFound) {
			rt.auditLink(r.Context(), from, action, to, "deny", map[string]string{"from": from, "to": to})
			writeProblem(w, http.StatusForbidden)
			return domain.PeerLink{}, false
		}
		writeError(w, err)
		return domain.PeerLink{}, false
	}
	if !l.Allows(from, to) {
		rt.auditLink(r.Context(), from, action, to, "deny", map[string]string{"from": from, "to": to, "linkId": l.ID})
		writeProblem(w, http.StatusForbidden)
		return domain.PeerLink{}, false
	}
	return l, true
}

func (rt *Router) handlePeerLinkAsk(w http.ResponseWriter, r *http.Request) {
	me, ok := rt.authedLinkPeer(w, r)
	if !ok {
		return
	}
	var req linkAskRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	if !validID(req.ToPeerID) || req.ToPeerID == me.ID || !validText(req.Question) || !checkAgentNames(req.FromAgent, req.ToAgent) || !rt.linkRefsOK(r.Context(), me.OwnerID, "", req.Attachments) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	link, ok := rt.allowedLink(w, r, me.OwnerID, me.ID, req.ToPeerID, "link.ask")
	if !ok {
		return
	}
	if !rt.allowedAgents(w, r, me, link, req.ToPeerID, "link.ask", req.FromAgent, req.ToAgent) {
		return
	}
	if !rt.enforceLinkPolicy(w, r, me, link, req.ToPeerID, "link.ask", req.Question, req.Attachments, true) {
		return
	}
	to, err := rt.activeOwnedPeer(r.Context(), me.OwnerID, req.ToPeerID)
	if err != nil {
		writeError(w, err)
		return
	}
	conv, turn, err := rt.conv.OpenLinkedConversation(r.Context(), me.OwnerID, to.ID, framedAgentQuestion(me, req.Question, req.FromAgent, req.ToAgent), req.Attachments, domain.LinkConversation{
		LinkID: link.ID, FromPeerID: me.ID, ToPeerID: to.ID, FromAgent: req.FromAgent, ToAgent: req.ToAgent,
	})
	if err != nil {
		writeError(w, err)
		return
	}
	rt.auditLink(r.Context(), me.ID, "link.ask", conv.ID, "allow", map[string]string{"from": me.ID, "to": to.ID, "linkId": link.ID, "fromAgent": req.FromAgent, "toAgent": req.ToAgent})
	writeJSON(w, http.StatusCreated, initiateResponse{ConversationID: conv.ID, TurnID: turn.ID, RemoteContextID: conv.RemoteContextID, Status: conv.Status})
}

// ownLinkConversation loads a link conversation and checks the caller started
// it and the link still lets it talk to that peer.
func (rt *Router) ownLinkConversation(w http.ResponseWriter, r *http.Request, me domain.Peer, action string) (domain.LinkConversation, domain.PeerLink, bool) {
	id := r.PathValue("id")
	if !validID(id) {
		writeProblem(w, http.StatusBadRequest)
		return domain.LinkConversation{}, domain.PeerLink{}, false
	}
	lc, err := rt.links.GetLinkConversation(r.Context(), me.OwnerID, id)
	if err != nil || lc.FromPeerID != me.ID {
		writeProblem(w, http.StatusNotFound) // another peer's conversation looks like a missing one
		return domain.LinkConversation{}, domain.PeerLink{}, false
	}
	link, ok := rt.allowedLink(w, r, me.OwnerID, me.ID, lc.ToPeerID, action)
	if !ok {
		return domain.LinkConversation{}, domain.PeerLink{}, false
	}
	// A rule the admin removed after the conversation began ends it for the asker.
	if !rt.allowedAgents(w, r, me, link, lc.ToPeerID, action, lc.FromAgent, lc.ToAgent) {
		return domain.LinkConversation{}, domain.PeerLink{}, false
	}
	return lc, link, true
}

func (rt *Router) handlePeerLinkFollowUp(w http.ResponseWriter, r *http.Request) {
	me, ok := rt.authedLinkPeer(w, r)
	if !ok {
		return
	}
	var req linkFollowUpRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	if !validText(req.Question) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	lc, link, ok := rt.ownLinkConversation(w, r, me, "link.ask")
	if !ok {
		return
	}
	if !rt.linkRefsOK(r.Context(), me.OwnerID, lc.ConversationID, req.Attachments) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	if !rt.enforceLinkPolicy(w, r, me, link, lc.ToPeerID, "link.ask", req.Question, req.Attachments, true) {
		return
	}
	turn, err := rt.conv.AskFollowUp(r.Context(), me.OwnerID, lc.ConversationID, framedAgentQuestion(me, req.Question, lc.FromAgent, lc.ToAgent), req.Attachments)
	if err != nil {
		writeError(w, err)
		return
	}
	rt.auditLink(r.Context(), me.ID, "link.ask", lc.ConversationID, "allow", map[string]string{"from": me.ID, "to": lc.ToPeerID, "linkId": lc.LinkID, "followUp": "true"})
	writeJSON(w, http.StatusOK, askResponse{ConversationID: lc.ConversationID, TurnID: turn.ID})
}

func (rt *Router) handlePeerLinkMessages(w http.ResponseWriter, r *http.Request) {
	me, ok := rt.authedLinkPeer(w, r)
	if !ok {
		return
	}
	lc, _, ok := rt.ownLinkConversation(w, r, me, "link.read")
	if !ok {
		return
	}
	msgs, conv, err := rt.conv.ListMessages(r.Context(), me.OwnerID, lc.ConversationID)
	if err != nil {
		writeError(w, err)
		return
	}
	views := make([]MessageView, 0, len(msgs))
	for _, m := range msgs {
		v, err := toMessageView(m)
		if err != nil {
			writeProblem(w, http.StatusInternalServerError)
			return
		}
		views = append(views, v)
	}
	writeJSON(w, http.StatusOK, ListMessagesResponse{PeerID: conv.PeerID, Messages: views})
}

func (rt *Router) handlePeerListLinkConversations(w http.ResponseWriter, r *http.Request) {
	me, ok := rt.authedLinkPeer(w, r)
	if !ok {
		return
	}
	list, err := rt.links.ListLinkConversations(r.Context(), me.OwnerID, me.ID, maxLinkConversationList)
	if err != nil {
		writeError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"conversations": list})
}

// handlePeerLinkClarify lets the asking peer answer a clarification question
// the receiving peer raised. It is the owner's answer path with the link as the
// authority, so no live guard: the peer is an agent, and the admin already
// decided it may talk to that peer.
func (rt *Router) handlePeerLinkClarify(w http.ResponseWriter, r *http.Request) {
	me, ok := rt.authedLinkPeer(w, r)
	if !ok {
		return
	}
	var req linkClarifyRequest
	if err := rt.decodeJSON(w, r, &req); err != nil {
		writeError(w, err)
		return
	}
	if !validID(req.ClarificationID) || !validText(req.Answer) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	lc, link, ok := rt.ownLinkConversation(w, r, me, "link.clarify")
	if !ok {
		return
	}
	if !rt.enforceLinkPolicy(w, r, me, link, lc.ToPeerID, "link.clarify", req.Answer, nil, false) {
		return
	}
	// One fixed request id: answering the same clarification twice is a retry.
	if _, err := rt.conv.AnswerClarification(r.Context(), me.OwnerID, lc.ConversationID, req.ClarificationID, "link", req.Answer); err != nil {
		writeError(w, err)
		return
	}
	rt.auditLink(r.Context(), me.ID, "link.clarify", lc.ConversationID, "allow", map[string]string{"from": me.ID, "to": lc.ToPeerID, "linkId": lc.LinkID})
	writeJSON(w, http.StatusOK, map[string]string{"status": "answered"})
}

// handlePeerLinkUploadAttachment stores a file the asking peer wants to send
// with a follow-up. It belongs to the link conversation, towards the receiving
// peer, and is capped like every other upload.
func (rt *Router) handlePeerLinkUploadAttachment(w http.ResponseWriter, r *http.Request) {
	if !rt.attachmentsReady(w) {
		return
	}
	me, ok := rt.authedLinkPeer(w, r)
	if !ok {
		return
	}
	meta, ok := rt.parseAttachmentFields(w, r, "x")
	if !ok {
		return
	}
	lc, link, ok := rt.ownLinkConversation(w, r, me, "link.attach")
	if !ok {
		return
	}
	declared := attachmentDeclaredSize(r, rt.attachmentMaxBytes)
	if !rt.linkUploadGate(w, r, me, link, lc.ToPeerID, meta.mimeType, declared) {
		return
	}
	created, err := rt.attachments.BeginUpload(attachment.WithQuotaActor(r.Context(), me.ID), me.OwnerID, lc.ToPeerID, lc.ConversationID, domain.AttachmentOwnerToPeer, meta.mimeType, meta.name, declared)
	if err != nil {
		writeError(w, err)
		return
	}
	rt.auditLink(r.Context(), me.ID, "link.attach", lc.ConversationID, "allow", map[string]string{"from": me.ID, "to": lc.ToPeerID, "linkId": lc.LinkID, "size": strconv.FormatInt(declared, 10)})
	rt.completeAttachmentUpload(w, r, me.OwnerID, created, meta.sha256)
}

// handlePeerLinkDownloadAttachment hands the asking peer a file the receiving
// peer attached to an answer in the asking peer's own link conversation.
func (rt *Router) handlePeerLinkDownloadAttachment(w http.ResponseWriter, r *http.Request) {
	if !rt.attachmentsReady(w) {
		return
	}
	me, ok := rt.authedLinkPeer(w, r)
	if !ok {
		return
	}
	attID := r.PathValue("attId")
	if !validID(attID) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	lc, link, ok := rt.ownLinkConversation(w, r, me, "link.read")
	if !ok {
		return
	}
	// Decide from the metadata first. OpenDownload reads the blob and records an
	// attachment.downloaded audit event, so a file that is not this caller's to
	// read must be turned away before it is opened, never after.
	meta, err := rt.attachments.Stat(r.Context(), me.OwnerID, attID)
	if err != nil {
		writeAttachmentDownloadError(w, err)
		return
	}
	if meta.ConversationID != lc.ConversationID || meta.Direction != domain.AttachmentPeerToOwner {
		writeProblem(w, http.StatusNotFound)
		return
	}
	if (link.Policy.MaxAttachmentBytes > 0 && meta.SizeBytes > int64(link.Policy.MaxAttachmentBytes)) || !link.Policy.AllowsMime(meta.MimeType) {
		writeProblem(w, http.StatusForbidden)
		return
	}
	att, rc, err := rt.attachments.OpenDownload(r.Context(), me.OwnerID, attID)
	if err != nil {
		writeAttachmentDownloadError(w, err)
		return
	}
	defer rc.Close()
	w.Header().Set("Content-Type", att.MimeType)
	w.Header().Set("Content-Length", strconv.FormatInt(att.SizeBytes, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, rc)
}
