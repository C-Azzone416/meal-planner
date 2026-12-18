package prodsender

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

var userCodePattern = regexp.MustCompile(`^[23456789ABCDEFGHJKLMNPQRSTUVWXYZ]{8}$`)

type PairingSession struct {
	PairingID            string
	UserCode             string
	VerificationURI      string
	ChallengeFingerprint string
	ExpiresAt            time.Time
	Interval             time.Duration
	pollToken            string
	codeVerifier         string
}

type publicPairingSession struct {
	PairingID            string        `json:"pairing_id"`
	UserCode             string        `json:"user_code"`
	VerificationURI      string        `json:"verification_uri"`
	ChallengeFingerprint string        `json:"challenge_fingerprint"`
	ExpiresAt            time.Time     `json:"expires_at"`
	Interval             time.Duration `json:"interval"`
}

func (s PairingSession) public() publicPairingSession {
	return publicPairingSession{s.PairingID, s.UserCode, s.VerificationURI, s.ChallengeFingerprint, s.ExpiresAt, s.Interval}
}
func (s PairingSession) String() string                 { raw, _ := json.Marshal(s.public()); return string(raw) }
func (s PairingSession) GoString() string               { return s.String() }
func (s PairingSession) MarshalJSON() ([]byte, error)   { return json.Marshal(s.public()) }
func (s PairingSession) Format(state fmt.State, _ rune) { _, _ = io.WriteString(state, s.String()) }

type PairingPollResult struct {
	Pending    bool
	BindingID  string
	OwnerLabel string
	ExpiresAt  time.Time
}

// PairingClient pairs ONLY with the pinned Production origin and stores ONLY a
// Production (pd) grant in the Production namespace. Preview pairing is a
// different type in a different package.
type PairingClient struct {
	pin             pin
	credentials     CredentialStore
	expectedBinding string // from config; "" when not yet configured
	http            httpDoer
}

// NewPairingClient fails closed while the origin is an unverified placeholder.
// expectedBinding, when non-empty, must equal the server-issued binding.
func NewPairingClient(credentials CredentialStore, expectedBinding string) (*PairingClient, error) {
	return newPairingClient(compiledPin, credentials, expectedBinding, noRedirectClient())
}

func newPairingClient(p pin, credentials CredentialStore, expectedBinding string, doer httpDoer) (*PairingClient, error) {
	if !p.usable() || credentials == nil || (expectedBinding != "" && !safeBindingID(expectedBinding)) {
		return nil, ErrUnavailable
	}
	return &PairingClient{pin: p, credentials: credentials, expectedBinding: expectedBinding, http: doer}, nil
}

type pairingCreateRequest struct {
	CodeChallenge       string `json:"code_challenge"`
	CodeChallengeMethod string `json:"code_challenge_method"`
	ClientLabel         string `json:"client_label"`
}

type pairingCreateResponse struct {
	APIVersion           string `json:"api_version"`
	PairingID            string `json:"pairing_id"`
	PollToken            string `json:"poll_token"`
	UserCode             string `json:"user_code"`
	VerificationURI      string `json:"verification_uri"`
	ExpiresIn            int    `json:"expires_in"`
	Interval             int    `json:"interval"`
	ChallengeFingerprint string `json:"challenge_fingerprint"`
}

type pairingPollRequest struct {
	PairingID    string `json:"pairing_id"`
	PollToken    string `json:"poll_token"`
	CodeVerifier string `json:"code_verifier"`
}

type pairingPollResponse struct {
	APIVersion  string    `json:"api_version"`
	State       string    `json:"state"`
	Scope       string    `json:"scope,omitempty"`
	Environment string    `json:"environment,omitempty"`
	APIOrigin   string    `json:"api_origin,omitempty"`
	WebOrigin   string    `json:"web_origin,omitempty"`
	Grant       string    `json:"grant,omitempty"`
	ExpiresAt   time.Time `json:"expires_at,omitempty"`
	OwnerLabel  string    `json:"owner_label,omitempty"`
	BindingID   string    `json:"binding_id,omitempty"`
}

func (c *PairingClient) BeginPairing(ctx context.Context, clientLabel string) (*PairingSession, error) {
	if c == nil || !c.pin.usable() || len(clientLabel) < 1 || len(clientLabel) > 64 ||
		strings.TrimSpace(clientLabel) != clientLabel || strings.ContainsAny(clientLabel, "\r\n\x00") {
		return nil, ErrUnavailable
	}
	var vb [32]byte
	if _, err := rand.Read(vb[:]); err != nil {
		return nil, ErrUnavailable
	}
	verifier := base64.RawURLEncoding.EncodeToString(vb[:])
	ch := sha256.Sum256([]byte(verifier))
	body, _ := json.Marshal(pairingCreateRequest{CodeChallenge: base64.RawURLEncoding.EncodeToString(ch[:]), CodeChallengeMethod: "S256", ClientLabel: clientLabel})
	resp, err := c.post(ctx, "/api/draft-pairings", body)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			return nil, ErrInvalidResponse
		}
		return nil, ErrUnavailable
	}
	var d pairingCreateResponse
	if decodeResponse(resp, &d) != nil || d.APIVersion != "local-client-v1" ||
		!uuidPattern.MatchString(d.PairingID) || !grantFragment(d.PollToken) ||
		!userCodePattern.MatchString(d.UserCode) || d.ExpiresIn < 60 || d.ExpiresIn > 600 ||
		d.Interval < 5 || d.Interval > 60 || !c.validVerificationURI(d.VerificationURI) ||
		!validFingerprint(d.ChallengeFingerprint) {
		return nil, ErrInvalidResponse
	}
	return &PairingSession{
		PairingID: d.PairingID, UserCode: d.UserCode, VerificationURI: d.VerificationURI,
		ChallengeFingerprint: d.ChallengeFingerprint, ExpiresAt: time.Now().Add(time.Duration(d.ExpiresIn) * time.Second),
		Interval: time.Duration(d.Interval) * time.Second, pollToken: d.PollToken, codeVerifier: verifier,
	}, nil
}

func (c *PairingClient) PollPairing(ctx context.Context, s *PairingSession) (PairingPollResult, error) {
	if c == nil || s == nil || !uuidPattern.MatchString(s.PairingID) || !grantFragment(s.pollToken) ||
		!grantFragment(s.codeVerifier) || time.Now().After(s.ExpiresAt) {
		return PairingPollResult{}, ErrExpired
	}
	body, _ := json.Marshal(pairingPollRequest{PairingID: s.PairingID, PollToken: s.pollToken, CodeVerifier: s.codeVerifier})
	resp, err := c.post(ctx, "/api/draft-pairings/poll", body)
	if err != nil {
		return PairingPollResult{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 && resp.StatusCode < 400 {
		return PairingPollResult{}, ErrInvalidResponse
	}
	var d pairingPollResponse
	if resp.StatusCode == http.StatusAccepted {
		if decodeResponse(resp, &d) != nil || d.APIVersion != "local-client-v1" || (d.State != "pending" && d.State != "slow_down") {
			return PairingPollResult{}, ErrInvalidResponse
		}
		return PairingPollResult{Pending: true}, nil
	}
	if resp.StatusCode == http.StatusGone {
		return PairingPollResult{}, ErrExpired
	}
	if resp.StatusCode != http.StatusOK || decodeResponse(resp, &d) != nil ||
		d.APIVersion != "local-client-v1" || d.State != "approved" || d.Scope != "draft:propose" ||
		d.Environment != ProductionEnvironment || d.APIOrigin != c.pin.origin || d.WebOrigin != c.pin.origin ||
		!grantPattern.MatchString(d.Grant) || !safeBindingID(d.BindingID) || !d.ExpiresAt.After(time.Now()) ||
		(c.expectedBinding != "" && d.BindingID != c.expectedBinding) {
		return PairingPollResult{}, ErrInvalidResponse
	}
	grant, err := newCredential([]byte(d.Grant))
	if err != nil {
		return PairingPollResult{}, ErrInvalidResponse
	}
	d.Grant = ""
	profile, err := newProfile(c.pin, d.BindingID)
	if err != nil {
		grant.clear()
		return PairingPollResult{}, ErrInvalidResponse
	}
	if c.credentials.Put(ctx, credentialKey(profile), grant) != nil {
		grant.clear()
		return PairingPollResult{}, ErrUnavailable
	}
	grant.clear()
	s.pollToken, s.codeVerifier = "", ""
	return PairingPollResult{BindingID: d.BindingID, OwnerLabel: d.OwnerLabel, ExpiresAt: d.ExpiresAt}, nil
}

func (c *PairingClient) post(ctx context.Context, path string, body []byte) (*http.Response, error) {
	target := c.pin.origin + path
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return nil, ErrUnavailable
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, ErrUnavailable
	}
	if resp.Request == nil || resp.Request.URL.String() != target {
		resp.Body.Close()
		return nil, ErrInvalidResponse
	}
	return resp, nil
}

func grantFragment(v string) bool {
	if len(v) != 43 {
		return false
	}
	b, err := base64.RawURLEncoding.Strict().DecodeString(v)
	return err == nil && len(b) == 32
}

func (c *PairingClient) validVerificationURI(v string) bool {
	u, err := url.Parse(v)
	return err == nil && u.Scheme == "https" && u.Host == c.pin.host() && u.Path == "/connect" &&
		u.RawQuery == "" && u.Fragment == "" && u.User == nil
}

func validFingerprint(v string) bool {
	if len(v) < 8 || len(v) > 16 {
		return false
	}
	for _, r := range v {
		if !strings.ContainsRune("0123456789abcdef", r) {
			return false
		}
	}
	return true
}
