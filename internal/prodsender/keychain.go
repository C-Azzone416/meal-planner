package prodsender

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
)

// Distinct from the Preview service "mealplanner.local-client.v1".
const (
	keychainService   = "mealplanner.local-client.prod.v1"
	keychainDomainTag = "mealplanner.local-client.prod.v1/keychain-account"
	keychainPrefix    = "production/"
)

var errKeychainItemNotFound = errors.New("keychain item not found")

// keychainBackend is the narrow seam. NO native macOS backend exists in this
// package yet: it is deliberately unimplemented until Keychain ACL/signing is
// verified. Tests inject a memory fake and never touch Security.framework.
type keychainBackend interface {
	get(service, account string) ([]byte, error)
	put(service, account string, value []byte) error
	delete(service, account string) error
}

type keychainCredentialStore struct {
	backend keychainBackend
	pin     pin
}

func newKeychainCredentialStore(p pin, b keychainBackend) CredentialStore {
	if b == nil {
		return UnavailableCredentialStore{}
	}
	return &keychainCredentialStore{backend: b, pin: p}
}

func (s *keychainCredentialStore) account(key CredentialKey) (string, error) {
	if s == nil || s.backend == nil {
		return "", ErrUnavailable
	}
	return keychainAccount(s.pin, key)
}

func (s *keychainCredentialStore) Get(ctx context.Context, key CredentialKey) (Credential, error) {
	if err := ctx.Err(); err != nil {
		return Credential{}, err
	}
	account, err := s.account(key)
	if err != nil {
		return Credential{}, ErrCredentialMissing
	}
	raw, err := s.backend.get(keychainService, account)
	if len(raw) > 0 {
		defer clear(raw)
	}
	if errors.Is(err, errKeychainItemNotFound) {
		return Credential{}, ErrCredentialMissing
	}
	if err != nil {
		return Credential{}, ErrUnavailable
	}
	c, err := newCredential(raw)
	if err != nil {
		return Credential{}, ErrCredentialMissing
	}
	return c, nil
}

func (s *keychainCredentialStore) Put(ctx context.Context, key CredentialKey, v Credential) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	account, err := s.account(key)
	if err != nil || !v.valid() {
		return ErrUnavailable
	}
	raw := append([]byte(nil), v.raw...)
	defer clear(raw)
	if s.backend.put(keychainService, account, raw) != nil {
		return ErrUnavailable
	}
	return nil
}

func (s *keychainCredentialStore) Delete(ctx context.Context, key CredentialKey) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	account, err := s.account(key)
	if err != nil {
		return ErrUnavailable
	}
	err = s.backend.delete(keychainService, account)
	if err == nil || errors.Is(err, errKeychainItemNotFound) {
		return nil
	}
	return ErrUnavailable
}

func keychainAccount(p pin, key CredentialKey) (string, error) {
	if !key.validFor(p) {
		return "", ErrUnavailable
	}
	d := sha256.New()
	for _, f := range []string{keychainDomainTag, key.Environment, key.APIOrigin, key.WebOrigin, key.BindingID} {
		var n [4]byte
		binary.BigEndian.PutUint32(n[:], uint32(len(f)))
		_, _ = d.Write(n[:])
		_, _ = d.Write([]byte(f))
	}
	return keychainPrefix + hex.EncodeToString(d.Sum(nil)[:16]), nil
}
