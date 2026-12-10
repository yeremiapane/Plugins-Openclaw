package enrollment

import (
	"testing"
	"time"
)

func TestSetPolicyReplacesLifetimes(t *testing.T) {
	secret := []byte("0123456789abcdef0123456789abcdef")
	grants, err := newGrantStore(secret, time.Minute, 1)
	if err != nil {
		t.Fatal(err)
	}
	s := &Service{
		ttls:       &enrollTTL{invite: time.Minute, pairing: time.Minute},
		challenges: newChallengeStore(time.Minute),
		grants:     grants,
	}
	s.SetPolicy(Config{
		InviteTTL: time.Minute * 45, PairingTTL: 2 * time.Hour,
		ChallengeTTL: 5 * time.Minute, GrantTTL: 30 * time.Minute,
	})
	if s.inviteTTL() != 45*time.Minute || s.pairingTTL() != 2*time.Hour {
		t.Fatalf("invite %s pairing %s", s.inviteTTL(), s.pairingTTL())
	}
	s.challenges.mu.Lock()
	challenge := s.challenges.ttl
	s.challenges.mu.Unlock()
	s.grants.mu.Lock()
	grant := s.grants.ttl
	s.grants.mu.Unlock()
	if challenge != 5*time.Minute || grant != 30*time.Minute {
		t.Fatalf("challenge %s grant %s", challenge, grant)
	}
}
