package prodsender

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"regexp"
	"sync"
)

// Production grants use a distinct prefix. A Preview grant (mp_lc1_pv_) never
// matches, so it cannot be stored, loaded or sent by this package.
var grantPattern = regexp.MustCompile(`^mp_lc1_pd_[A-Za-z0-9_-]{43}$`)

// CredentialKey identifies one Production binding. No credential inside.
type CredentialKey struct {
	Environment string
	APIOrigin   string
	WebOrigin   string
	BindingID   string
}

func credentialKey(p Profile) CredentialKey {
	return CredentialKey{Environment: ProductionEnvironment, APIOrigin: p.pin.origin, WebOrigin: p.pin.origin, BindingID: p.BindingID}
}

func (k CredentialKey) validFor(p pin) bool {
	return p.usable() && k.Environment == ProductionEnvironment && k.APIOrigin == p.origin &&
		k.WebOrigin == p.origin && safeBindingID(k.BindingID)
}

type CredentialStore interface {
	Get(context.Context, CredentialKey) (Credential, error)
	Put(context.Context, CredentialKey, Credential) error
	Delete(context.Context, CredentialKey) error
}

// UnavailableCredentialStore is the safe default: no credential, no storage.
type UnavailableCredentialStore struct{}

func (UnavailableCredentialStore) Get(context.Context, CredentialKey) (Credential, error) {
	return Credential{}, ErrCredentialMissing
}
func (UnavailableCredentialStore) Put(context.Context, CredentialKey, Credential) error {
	return ErrUnavailable
}
func (UnavailableCredentialStore) Delete(context.Context, CredentialKey) error { return ErrUnavailable }

type Credential struct{ raw []byte }

func newCredential(raw []byte) (Credential, error) {
	if !grantPattern.Match(raw) {
		return Credential{}, ErrCredentialMissing
	}
	return Credential{raw: bytes.Clone(raw)}, nil
}

func (Credential) String() string                 { return "[REDACTED]" }
func (Credential) GoString() string               { return "[REDACTED]" }
func (Credential) MarshalText() ([]byte, error)   { return []byte("[REDACTED]"), nil }
func (Credential) MarshalJSON() ([]byte, error)   { return json.Marshal("[REDACTED]") }
func (Credential) Format(state fmt.State, _ rune) { _, _ = io.WriteString(state, "[REDACTED]") }

func (c Credential) valid() bool           { return grantPattern.Match(c.raw) }
func (c Credential) authorization() string { return "Bearer " + string(c.raw) }
func (c Credential) clone() Credential     { return Credential{raw: bytes.Clone(c.raw)} }
func (c *Credential) clear() {
	if c != nil {
		clear(c.raw)
		c.raw = nil
	}
}

// MemoryCredentialStore is an in-memory fake for tests; never persists.
type MemoryCredentialStore struct {
	mu    sync.Mutex
	pin   pin
	items map[CredentialKey]Credential
}

// NewMemoryCredentialStore is bound to the compiled pin (so unusable while the
// origin is the placeholder).
func NewMemoryCredentialStore() *MemoryCredentialStore { return newMemoryStore(compiledPin) }

func newMemoryStore(p pin) *MemoryCredentialStore {
	return &MemoryCredentialStore{pin: p, items: make(map[CredentialKey]Credential)}
}

func (s *MemoryCredentialStore) Get(ctx context.Context, key CredentialKey) (Credential, error) {
	if err := ctx.Err(); err != nil {
		return Credential{}, err
	}
	if !key.validFor(s.pin) {
		return Credential{}, ErrCredentialMissing
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	v, ok := s.items[key]
	if !ok {
		return Credential{}, ErrCredentialMissing
	}
	return v.clone(), nil
}

func (s *MemoryCredentialStore) Put(ctx context.Context, key CredentialKey, v Credential) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !key.validFor(s.pin) || !v.valid() {
		return ErrUnavailable
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	prev := s.items[key]
	prev.clear()
	s.items[key] = v.clone()
	return nil
}

func (s *MemoryCredentialStore) Delete(ctx context.Context, key CredentialKey) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !key.validFor(s.pin) {
		return ErrUnavailable
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	v := s.items[key]
	v.clear()
	delete(s.items, key)
	return nil
}
