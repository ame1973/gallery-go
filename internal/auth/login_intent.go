package auth

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"sync/atomic"
	"time"
)

const loginIntentLifetime = 15 * time.Minute

// A form can only move the effective login reservation earlier. Seal the
// snapshot so the public endpoint reveals neither journal activity nor IDs.
// Restart invalidates outstanding forms, not sessions. No per-form DB rows.
type loginIntents struct {
	box    cipher.AEAD
	issued atomic.Uint64
}

func newLoginIntents() (*loginIntents, error) {
	var key [32]byte
	rand.Read(key[:])
	block, err := aes.NewCipher(key[:])
	if err != nil {
		return nil, err
	}
	box, err := cipher.NewGCMWithRandomNonce(block)
	if err != nil {
		return nil, err
	}
	return &loginIntents{box: box}, nil
}

func (s *Service) LoginIntent(ctx context.Context) (string, error) {
	var head int64
	if err := s.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq),0) FROM change_log`).Scan(&head); err != nil {
		return "", err
	}
	// Enforce the standard library's per-key random nonce usage limit.
	if s.intents.issued.Add(1) > 1<<32 {
		return "", errors.New("login form issuance limit reached")
	}
	var snapshot [16]byte
	binary.BigEndian.PutUint64(snapshot[:8], uint64(head))
	binary.BigEndian.PutUint64(snapshot[8:], uint64(s.now().UnixMilli()))
	sealed := s.intents.box.Seal(nil, nil, snapshot[:], nil)
	return base64.RawURLEncoding.EncodeToString(sealed), nil
}

func (s *Service) intentHead(value string) (int64, error) {
	enc := base64.RawURLEncoding
	if len(value) != enc.EncodedLen(16+s.intents.box.Overhead()) {
		return 0, ErrConflict
	}
	sealed, err := enc.DecodeString(value)
	if err != nil || enc.EncodeToString(sealed) != value {
		return 0, ErrConflict
	}
	snapshot, err := s.intents.box.Open(nil, nil, sealed, nil)
	if err != nil || len(snapshot) != 16 {
		return 0, ErrConflict
	}
	age := s.now().Sub(time.UnixMilli(int64(binary.BigEndian.Uint64(snapshot[8:]))))
	if age < 0 || age >= loginIntentLifetime {
		return 0, ErrConflict
	}
	return int64(binary.BigEndian.Uint64(snapshot[:8])), nil
}
