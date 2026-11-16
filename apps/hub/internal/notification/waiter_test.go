package notification

import (
	"testing"
	"time"
)

func TestNotifyWakesSubscriber(t *testing.T) {
	w := NewWaiter()
	ch := w.Subscribe("conv-1")

	go func() {
		time.Sleep(10 * time.Millisecond)
		w.Notify("conv-1")
	}()

	select {
	case <-ch:
		// expected
	case <-time.After(time.Second):
		t.Fatal("subscriber was not woken")
	}
}

func TestNotifyWakesMultipleSubscribers(t *testing.T) {
	w := NewWaiter()
	ch1 := w.Subscribe("conv-1")
	ch2 := w.Subscribe("conv-1")

	w.Notify("conv-1")

	select {
	case <-ch1:
	case <-time.After(time.Second):
		t.Fatal("subscriber 1 was not woken")
	}
	select {
	case <-ch2:
	case <-time.After(time.Second):
		t.Fatal("subscriber 2 was not woken")
	}
}

func TestNotifyDoesNotAffectOtherConversations(t *testing.T) {
	w := NewWaiter()
	ch1 := w.Subscribe("conv-1")
	ch2 := w.Subscribe("conv-2")

	w.Notify("conv-1")

	select {
	case <-ch1:
	case <-time.After(time.Second):
		t.Fatal("subscriber for conv-1 was not woken")
	}

	select {
	case <-ch2:
		t.Fatal("subscriber for conv-2 should not have been woken")
	case <-time.After(50 * time.Millisecond):
		// expected
	}
}

func TestUnsubscribeRemovesChannel(t *testing.T) {
	w := NewWaiter()
	ch := w.Subscribe("conv-1")
	w.Unsubscribe("conv-1", ch)
	w.Notify("conv-1")

	select {
	case <-ch:
		t.Fatal("unsubscribed channel should not have been closed")
	case <-time.After(50 * time.Millisecond):
		// expected
	}
}

func TestSubscribeAfterNotifyGetsNextEvent(t *testing.T) {
	w := NewWaiter()
	// First event consumed.
	ch1 := w.Subscribe("conv-1")
	w.Notify("conv-1")
	<-ch1

	// Subscribe again for the next event.
	ch2 := w.Subscribe("conv-1")
	go func() {
		time.Sleep(10 * time.Millisecond)
		w.Notify("conv-1")
	}()

	select {
	case <-ch2:
	case <-time.After(time.Second):
		t.Fatal("second subscriber was not woken")
	}
}
