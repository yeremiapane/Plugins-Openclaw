package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"sync"
	"time"

	"github.com/openclaw/superlink/hub/internal/domain"
)

// skillBus tells waiting streams that the skill queue changed. It is in
// process, like the peer registry: one Hub instance owns the queue. A missed
// notification is harmless because every stream also re-reads on a timer.
type skillBus struct {
	mu   sync.Mutex
	subs map[string]map[chan string]struct{}
}

const (
	skillCreated = "created" // a command was queued: executors should poll now
	skillChanged = "changed" // a command was claimed or finished
)

func (b *skillBus) subscribe(owner string) (<-chan string, func()) {
	ch := make(chan string, 8)
	b.mu.Lock()
	if b.subs == nil {
		b.subs = map[string]map[chan string]struct{}{}
	}
	if b.subs[owner] == nil {
		b.subs[owner] = map[chan string]struct{}{}
	}
	b.subs[owner][ch] = struct{}{}
	b.mu.Unlock()
	return ch, func() {
		b.mu.Lock()
		delete(b.subs[owner], ch)
		b.mu.Unlock()
	}
}

func (b *skillBus) publish(owner, kind string) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for ch := range b.subs[owner] {
		select {
		case ch <- kind:
		default: // a full buffer already has a pending wake-up
		}
	}
}

func (rt *Router) notifySkills(owner, kind string) { rt.skillBus.publish(owner, kind) }

// maxStream bounds one SSE request; clients reconnect.
const (
	maxStream   = 2 * time.Minute
	keepAliveIn = 20 * time.Second
)

func startSSE(w http.ResponseWriter) (http.Flusher, bool) {
	f, ok := w.(http.Flusher)
	if !ok {
		writeProblem(w, http.StatusInternalServerError)
		return nil, false
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-store")
	h.Set("X-Accel-Buffering", "no")
	w.WriteHeader(http.StatusOK)
	f.Flush()
	return f, true
}

// handleSkillCommandEvents streams one command's status until it finishes.
func (rt *Router) handleSkillCommandEvents(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if !validID(id) {
		writeProblem(w, http.StatusBadRequest)
		return
	}
	owner := sessionOwner(r)
	// Subscribe before the first read so a change in between is not lost.
	events, cancel := rt.skillBus.subscribe(owner)
	defer cancel()
	f, ok := startSSE(w)
	if !ok {
		return
	}
	deadline := time.NewTimer(maxStream)
	defer deadline.Stop()
	keep := time.NewTicker(keepAliveIn)
	defer keep.Stop()
	last := ""
	send := func() (done bool) {
		list, err := rt.skillCmds.ListSkillCommands(r.Context(), owner, 50)
		if err != nil {
			return false
		}
		for _, c := range list {
			if c.ID != id {
				continue
			}
			if c.Status != last {
				last = c.Status
				b, _ := json.Marshal(c)
				fmt.Fprintf(w, "event: status\ndata: %s\n\n", b)
				f.Flush()
			}
			return c.Status != domain.SkillPending && c.Status != domain.SkillClaimed
		}
		return false
	}
	if send() {
		return
	}
	for {
		select {
		case <-r.Context().Done():
			return
		case <-deadline.C:
			fmt.Fprint(w, "event: timeout\ndata: {}\n\n")
			f.Flush()
			return
		case <-events:
			if send() {
				return
			}
		case <-keep.C:
			fmt.Fprint(w, ": ping\n\n")
			f.Flush()
			if send() {
				return
			}
		}
	}
}

// handleSkillWake lets an owner-side executor with no socket wait for work.
func (rt *Router) handleSkillWake(w http.ResponseWriter, r *http.Request) {
	events, cancel := rt.skillBus.subscribe(sessionOwner(r))
	defer cancel()
	f, ok := startSSE(w)
	if !ok {
		return
	}
	deadline := time.NewTimer(maxStream)
	defer deadline.Stop()
	keep := time.NewTicker(keepAliveIn)
	defer keep.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-deadline.C:
			return
		case kind := <-events:
			if kind == skillCreated {
				fmt.Fprint(w, "event: wake\ndata: {}\n\n")
				f.Flush()
			}
		case <-keep.C:
			fmt.Fprint(w, ": ping\n\n")
			f.Flush()
		}
	}
}
