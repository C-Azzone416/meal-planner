package prodsender

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"time"

	"github.com/C-Azzone416/meal-planner/internal/core/draft"
)

const maxResponseBytes = 256 * 1024

var uuidPattern = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)

type httpDoer interface {
	Do(*http.Request) (*http.Response, error)
}

func noRedirectClient() *http.Client {
	return &http.Client{Timeout: 15 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// Client performs one outbound operation per Send call; no background polling.
type Client struct {
	profile     Profile
	credentials CredentialStore
	ledger      *Ledger
	http        httpDoer
}

// New builds a Client for the compiled Production origin. It fails closed while
// the origin is an unverified placeholder, and when the ledger is bound to a
// different pin.
func New(profile Profile, credentials CredentialStore, ledger *Ledger) (*Client, error) {
	if profile.Validate() != nil || credentials == nil || ledger == nil || ledger.pin != profile.pin {
		return nil, ErrUnavailable
	}
	return &Client{profile: profile, credentials: credentials, ledger: ledger, http: noRedirectClient()}, nil
}

// newWithDoer is a test seam; production always uses New's no-redirect client.
func newWithDoer(profile Profile, credentials CredentialStore, ledger *Ledger, doer httpDoer) (*Client, error) {
	c, err := New(profile, credentials, ledger)
	if err == nil && doer != nil {
		c.http = doer
	}
	return c, err
}

type submission struct {
	ContentSchemaVersion int           `json:"content_schema_version"`
	Content              draft.Content `json:"content"`
}

type intentCreateResponse struct {
	APIVersion string `json:"api_version"`
	Intent     struct {
		ID               string    `json:"id"`
		State            string    `json:"state"`
		Revision         int64     `json:"revision"`
		ContentHash      string    `json:"content_hash"`
		ExpiresAt        time.Time `json:"expires_at"`
		DraftID          string    `json:"draft_id,omitempty"`
		ReceiptID        string    `json:"receipt_id,omitempty"`
		AcceptedRevision int64     `json:"accepted_revision,omitempty"`
		SubmittedAt      time.Time `json:"submitted_at,omitempty"`
	} `json:"intent"`
	Approval struct {
		Path string `json:"path"`
	} `json:"approval"`
}

type pollRequest struct {
	IntentID string `json:"intent_id"`
}

type pollResponse struct {
	APIVersion string `json:"api_version"`
	State      string `json:"state"`
	Intent     *struct {
		ID    string `json:"id"`
		State string `json:"state"`
	} `json:"intent,omitempty"`
	Receipt *struct {
		ReceiptID        string    `json:"receipt_id"`
		DraftID          string    `json:"draft_id"`
		AcceptedRevision int64     `json:"accepted_revision"`
		SubmittedAt      time.Time `json:"submitted_at"`
	} `json:"receipt,omitempty"`
	Error *struct {
		Code    string `json:"code"`
		Message string `json:"message"`
	} `json:"error,omitempty"`
}

// Send proposes exactly local at expectedRevision. Any mismatch between the
// caller's approved revision, the draft's revision, and what the server echoes
// is refused. The credential is checked BEFORE the ledger is touched, so a
// not-connected send writes nothing and sends zero requests.
func (c *Client) Send(ctx context.Context, local draft.Draft, expectedRevision int64) (SendResult, error) {
	if c == nil || c.profile.Validate() != nil || !draft.ValidID(local.ID) || local.Revision < 1 ||
		local.Status != draft.StatusDraft || local.SchemaVersion != draft.SchemaVersion ||
		!draft.Validate(local.Content).StructurallyValid {
		return SendResult{}, ErrUnavailable
	}
	if expectedRevision != local.Revision {
		return SendResult{}, ErrRevisionChanged
	}
	credential, err := c.credentials.Get(ctx, credentialKey(c.profile))
	if err != nil || !credential.valid() {
		credential.clear()
		return SendResult{}, ErrCredentialMissing
	}
	defer credential.clear()
	body, err := json.Marshal(submission{ContentSchemaVersion: draft.SchemaVersion, Content: local.Content})
	if err != nil {
		return SendResult{}, ErrUnavailable
	}
	digest := sha256.Sum256(body)
	scope := ledgerScope{
		Environment: ProductionEnvironment, APIOrigin: c.profile.apiOrigin(), BindingID: c.profile.BindingID,
		LocalID: local.ID, Revision: local.Revision, ContentHash: hex.EncodeToString(digest[:]),
	}
	record, err := c.ledger.Begin(ctx, scope)
	if err != nil {
		return SendResult{}, safeError(err)
	}
	if record.State == "saved" {
		return c.savedResult(record), nil
	}
	if record.IntentID == "" {
		return c.createIntent(ctx, credential, body, record)
	}
	return c.pollIntent(ctx, credential, record)
}

func (c *Client) createIntent(ctx context.Context, credential Credential, body []byte, record ledgerRecord) (SendResult, error) {
	response, err := c.post(ctx, "/api/draft-send-intents", credential, record.OperationKey, body)
	if err != nil {
		return SendResult{}, err
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 && response.StatusCode < 400 {
		return SendResult{}, ErrInvalidResponse
	}
	if response.StatusCode != http.StatusCreated && response.StatusCode != http.StatusOK {
		return SendResult{}, responseError(response)
	}
	var d intentCreateResponse
	// Exact-revision approval: the server must echo THIS revision and THIS content hash.
	if decodeResponse(response, &d) != nil || d.APIVersion != "draft-intent-v1" ||
		!uuidPattern.MatchString(d.Intent.ID) || d.Intent.Revision != record.Scope.Revision ||
		d.Intent.ContentHash != record.Scope.ContentHash || d.Intent.ExpiresAt.IsZero() ||
		!validApprovalPath(d.Approval.Path, d.Intent.ID) {
		return SendResult{}, ErrInvalidResponse
	}
	record.IntentID = d.Intent.ID
	record.ApprovalPath = d.Approval.Path
	switch d.Intent.State {
	case "pending":
		if !d.Intent.ExpiresAt.After(time.Now()) {
			return SendResult{}, ErrExpired
		}
		record.State = "pending"
		if c.ledger.Update(ctx, record) != nil {
			return SendResult{}, ErrUnavailable
		}
		return c.pendingResult(record), nil
	case "denied":
		return SendResult{}, ErrDenied
	case "approved":
		if !uuidPattern.MatchString(d.Intent.ReceiptID) || !uuidPattern.MatchString(d.Intent.DraftID) ||
			d.Intent.AcceptedRevision != record.Scope.Revision || d.Intent.SubmittedAt.IsZero() {
			return SendResult{}, ErrInvalidResponse
		}
		record.State, record.ReceiptID, record.HostedDraftID = "saved", d.Intent.ReceiptID, d.Intent.DraftID
		if c.ledger.Update(ctx, record) != nil {
			return SendResult{}, ErrUnavailable
		}
		return c.savedResult(record), nil
	default:
		return SendResult{}, ErrInvalidResponse
	}
}

func (c *Client) pollIntent(ctx context.Context, credential Credential, record ledgerRecord) (SendResult, error) {
	body, _ := json.Marshal(pollRequest{IntentID: record.IntentID})
	response, err := c.post(ctx, "/api/draft-send-intents/poll", credential, "", body)
	if err != nil {
		return SendResult{}, err
	}
	defer response.Body.Close()
	if response.StatusCode >= 300 && response.StatusCode < 400 {
		return SendResult{}, ErrInvalidResponse
	}
	var d pollResponse
	if response.StatusCode == http.StatusAccepted {
		if decodeResponse(response, &d) != nil || d.APIVersion != "draft-intent-v1" ||
			(d.State != "pending" && (d.Intent == nil || d.Intent.State != "pending")) {
			return SendResult{}, ErrInvalidResponse
		}
		return c.pendingResult(record), nil
	}
	if response.StatusCode != http.StatusOK {
		if decodeResponse(response, &d) == nil && d.Error != nil {
			switch d.Error.Code {
			case "intent_denied":
				return SendResult{}, ErrDenied
			case "intent_expired":
				return SendResult{}, ErrExpired
			case "credential_revoked", "unauthorized":
				return SendResult{}, ErrCredentialMissing
			}
		}
		return SendResult{}, ErrUnavailable
	}
	if decodeResponse(response, &d) != nil || d.APIVersion != "draft-intent-v1" || d.Receipt == nil ||
		!uuidPattern.MatchString(d.Receipt.ReceiptID) || !uuidPattern.MatchString(d.Receipt.DraftID) ||
		d.Receipt.AcceptedRevision != record.Scope.Revision || d.Receipt.SubmittedAt.IsZero() ||
		(d.Intent != nil && d.Intent.ID != record.IntentID) {
		return SendResult{}, ErrInvalidResponse
	}
	// NOTE: the poll receipt carries no content hash, so this path binds the
	// revision and (when echoed) the intent ID only; the content hash was bound
	// when the intent was created. A server-side echo would close this fully.
	record.State, record.ReceiptID, record.HostedDraftID = "saved", d.Receipt.ReceiptID, d.Receipt.DraftID
	if c.ledger.Update(ctx, record) != nil {
		return SendResult{}, ErrUnavailable
	}
	return c.savedResult(record), nil
}

func (c *Client) post(ctx context.Context, path string, credential Credential, operationKey string, body []byte) (*http.Response, error) {
	target := c.profile.apiOrigin() + path
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		return nil, ErrUnavailable
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", credential.authorization())
	if operationKey != "" {
		req.Header.Set("Idempotency-Key", operationKey)
	}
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

func decodeResponse(response *http.Response, into any) error {
	raw, err := io.ReadAll(io.LimitReader(response.Body, maxResponseBytes+1))
	if err != nil || len(raw) > maxResponseBytes {
		return ErrInvalidResponse
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if dec.Decode(into) != nil || dec.Decode(new(any)) != io.EOF {
		return ErrInvalidResponse
	}
	return nil
}

func responseError(response *http.Response) error {
	var body struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if decodeResponse(response, &body) == nil {
		switch body.Error.Code {
		case "intent_denied":
			return ErrDenied
		case "intent_expired":
			return ErrExpired
		case "credential_revoked", "unauthorized":
			return ErrCredentialMissing
		}
	}
	return ErrUnavailable
}

func validApprovalPath(path, id string) bool {
	p, err := url.Parse(path)
	return err == nil && !p.IsAbs() && p.Host == "" && p.RawQuery == "" && p.Fragment == "" && p.Path == "/incoming-drafts/"+id
}

func (c *Client) pendingResult(r ledgerRecord) SendResult {
	return SendResult{
		State: SendPending, Environment: ProductionEnvironment, Revision: r.Scope.Revision,
		ContentHashPrefix: r.Scope.ContentHash[:12], IntentID: r.IntentID,
		ApprovalURL: c.profile.apiOrigin() + r.ApprovalPath,
		Message:     "Waiting for the signed-in owner to review and approve this exact snapshot in PRODUCTION.",
	}
}

func (c *Client) savedResult(r ledgerRecord) SendResult {
	return SendResult{State: SendSaved, Environment: ProductionEnvironment, Revision: r.Scope.Revision,
		ContentHashPrefix: r.Scope.ContentHash[:12], ReceiptID: r.ReceiptID, HostedDraftID: r.HostedDraftID,
		Message: "Saved to PRODUCTION as an unreviewed draft."}
}

func safeError(err error) error {
	if err == context.Canceled || err == context.DeadlineExceeded {
		return err
	}
	return ErrUnavailable
}
