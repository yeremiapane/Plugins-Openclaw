package config

import "sync/atomic"

// Slot is the process-wide configuration snapshot. Bootstrap values (listen
// addresses, secrets, TLS paths) stay as loaded from the environment. The
// admin panel replaces the operational fields and the adopted public URL by
// storing a new snapshot; readers copy the struct, so a store never races a
// reader.
type Slot struct {
	p atomic.Pointer[Config]
}

// NewSlot publishes cfg as the current snapshot.
func NewSlot(cfg Config) *Slot {
	s := &Slot{}
	s.Store(cfg)
	return s
}

// Get copies the current snapshot.
func (s *Slot) Get() Config {
	if s == nil {
		return Config{}
	}
	c := s.p.Load()
	if c == nil {
		return Config{}
	}
	return *c
}

// Store publishes cfg. The caller must not mutate cfg after storing it.
func (s *Slot) Store(cfg Config) {
	s.p.Store(&cfg)
}
