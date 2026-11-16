// Package notification provides a lightweight in-process event bus for
// conversation state changes. The owner-subscribe WSS handler blocks on
// a per-conversation channel until the conversation service signals an update.
package notification

import "sync"

// Waiter lets consumers block until a conversation's state changes. Producers
// call Notify to wake all blocked consumers for a given conversationID. It is
// safe for concurrent use.
type Waiter struct {
	mu      sync.Mutex
	waiters map[string][]chan struct{}
}

// NewWaiter returns a ready-to-use Waiter.
func NewWaiter() *Waiter {
	return &Waiter{waiters: make(map[string][]chan struct{})}
}

// Subscribe returns a channel that is closed when the next notification fires
// for conversationID. Each returned channel fires at most once; call Subscribe
// again after receiving to wait for the next event.
func (w *Waiter) Subscribe(conversationID string) <-chan struct{} {
	ch := make(chan struct{}, 1)
	w.mu.Lock()
	w.waiters[conversationID] = append(w.waiters[conversationID], ch)
	w.mu.Unlock()
	return ch
}

// Unsubscribe removes a previously returned channel from the waiters for
// conversationID. It is safe to call even if the channel was already consumed
// by Notify or was never subscribed.
func (w *Waiter) Unsubscribe(conversationID string, ch <-chan struct{}) {
	w.mu.Lock()
	defer w.mu.Unlock()
	chs := w.waiters[conversationID]
	for i, c := range chs {
		if c == ch {
			w.waiters[conversationID] = append(chs[:i], chs[i+1:]...)
			if len(w.waiters[conversationID]) == 0 {
				delete(w.waiters, conversationID)
			}
			return
		}
	}
}

// Notify wakes every consumer blocked on conversationID. Channels are closed
// (not sent-to) so a consumer that selects on both the channel and a context
// cancellation works correctly.
func (w *Waiter) Notify(conversationID string) {
	w.mu.Lock()
	chs := w.waiters[conversationID]
	delete(w.waiters, conversationID)
	w.mu.Unlock()
	for _, ch := range chs {
		close(ch)
	}
}
