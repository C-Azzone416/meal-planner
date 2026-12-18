// Package prodsender is the separate, default-OFF, fail-closed Production draft
// sender. It deliberately does NOT import internal/localclient (the Preview
// sender) or internal/mcpadapter: Preview and Production cannot share types,
// credentials, ledgers or code paths, and a test asserts the import boundary.
//
// Nothing here reads the environment, accepts an origin from a flag, config,
// response or redirect, or falls back to Preview. The real Production hostname
// is UNVERIFIED, so the pinned origin below is a PLACEHOLDER that fails closed.
package prodsender

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/C-Azzone416/meal-planner/internal/core/draft"
)

const (
	ProductionEnvironment = "production"

	// PLACEHOLDER — NOT A REAL HOST. The Production hostname has not been
	// verified. ".invalid" is reserved (RFC 2606) and can never resolve. While
	// originVerified is false every constructor in this package fails closed.
	// To enable: the owner verifies the host, replaces this constant, flips
	// originVerified to true in the same reviewed commit, and updates tests.
	ProductionOrigin = "https://PLACEHOLDER-UNVERIFIED-PRODUCTION-HOST.invalid"
	originVerified   = false

	// productionSourceEnabled mirrors the server-side source-const pattern. It
	// must be flipped in source (plus the prodsender build tag) to enable.
	productionSourceEnabled = false
)

var (
	ErrUnavailable       = errors.New("the Production draft bridge is unavailable")
	ErrCredentialMissing = errors.New("the Production send credential is unavailable")
	ErrInvalidResponse   = errors.New("the Production draft service returned an invalid response")
	ErrDenied            = errors.New("the owner denied this Production draft send")
	ErrExpired           = errors.New("the Production draft send approval expired")
	ErrRevisionChanged   = errors.New("the local draft changed before it could be sent to Production")
)

// pin is the compiled destination. Only compiledPin is used outside tests; the
// test seam constructs fake pins, but no exported API accepts a pin.
type pin struct {
	origin   string
	verified bool
}

var compiledPin = pin{origin: ProductionOrigin, verified: originVerified}

func (p pin) usable() bool {
	u, err := url.Parse(p.origin)
	if !p.verified || err != nil || u == nil {
		return false
	}
	return !strings.HasSuffix(strings.ToLower(u.Hostname()), ".invalid") &&
		!strings.Contains(strings.ToUpper(p.origin), "PLACEHOLDER") &&
		u.Scheme == "https" && u.Host != "" && u.Path == "" && u.RawQuery == "" && u.Fragment == "" &&
		u.User == nil && u.Port() == "" && p.origin == "https://"+u.Host
}

func (p pin) host() string {
	if u, err := url.Parse(p.origin); err == nil {
		return u.Host
	}
	return ""
}

// fingerprint is diagnostic only; it is never a source of the origin.
func (p pin) fingerprint() string {
	sum := sha256.Sum256([]byte(p.origin))
	return "sha256:" + hex.EncodeToString(sum[:])
}

// Profile is a non-secret destination bound to a pin. The zero value is invalid.
type Profile struct {
	BindingID string
	pin       pin
}

// NewProfile returns a profile for the compiled Production origin. It fails
// closed while the origin is an unverified placeholder.
func NewProfile(binding string) (Profile, error) { return newProfile(compiledPin, binding) }

func newProfile(p pin, binding string) (Profile, error) {
	if !p.usable() || !safeBindingID(binding) {
		return Profile{}, ErrUnavailable
	}
	return Profile{BindingID: binding, pin: p}, nil
}

func (p Profile) Validate() error {
	if !p.pin.usable() || !safeBindingID(p.BindingID) {
		return ErrUnavailable
	}
	return nil
}

func (p Profile) apiOrigin() string { return p.pin.origin }

var bindingIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)

func safeBindingID(v string) bool { return bindingIDPattern.MatchString(v) }

// Sender is the narrow Production interface. Unlike the Preview sender it takes
// the exact revision the caller approved, and refuses on any mismatch.
type Sender interface {
	Send(ctx context.Context, local draft.Draft, expectedRevision int64) (SendResult, error)
}

type SendState string

const (
	SendPending SendState = "pending_owner_approval"
	SendSaved   SendState = "saved_unreviewed_draft"
)

// SendResult never includes a grant, polling secret, operation key, account,
// request body or recipe content.
type SendResult struct {
	State             SendState `json:"state"`
	Environment       string    `json:"environment"`
	Revision          int64     `json:"revision"`
	ContentHashPrefix string    `json:"content_hash_prefix"`
	IntentID          string    `json:"intent_id,omitempty"`
	ApprovalURL       string    `json:"approval_url,omitempty"`
	ReceiptID         string    `json:"receipt_id,omitempty"`
	HostedDraftID     string    `json:"hosted_draft_id,omitempty"`
	Message           string    `json:"message"`
}

type ledgerScope struct {
	Environment string
	APIOrigin   string
	BindingID   string
	LocalID     string
	Revision    int64
	ContentHash string
}

type ledgerRecord struct {
	Version       int         `json:"version"`
	Scope         ledgerScope `json:"scope"`
	OperationKey  string      `json:"operation_key"`
	IntentID      string      `json:"intent_id,omitempty"`
	ApprovalPath  string      `json:"approval_path,omitempty"`
	State         string      `json:"state"`
	ReceiptID     string      `json:"receipt_id,omitempty"`
	HostedDraftID string      `json:"hosted_draft_id,omitempty"`
	UpdatedAt     time.Time   `json:"updated_at"`
}
