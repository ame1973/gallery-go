package auth

import (
	"errors"
	"testing"
	"time"
)

func TestLoginIntentLifetimeAndRestart(t *testing.T) {
	s, _ := testService(t)
	now := time.Now().Truncate(time.Millisecond)
	s.now = func() time.Time { return now }
	value, err := s.LoginIntent(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	other, err := New(s.db, s.policy)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := other.intentHead(value); !errors.Is(err, ErrConflict) {
		t.Fatal("form survived service restart")
	}
	now = now.Add(loginIntentLifetime - time.Millisecond)
	if head, err := s.intentHead(value); err != nil || head <= 0 {
		t.Fatal("valid form rejected", err)
	}
	now = now.Add(time.Millisecond)
	if _, err := s.intentHead(value); !errors.Is(err, ErrConflict) {
		t.Fatal("expired form accepted")
	}
	s.intents.issued.Store(1 << 32)
	if v, err := s.LoginIntent(t.Context()); err == nil || v != "" {
		t.Fatal("per-key issuance limit ignored")
	}
}
