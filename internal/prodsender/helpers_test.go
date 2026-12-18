package prodsender

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/C-Azzone416/meal-planner/internal/core/draft"
)

const (
	testBinding  = "binding_1234567890abcdef"
	testGrant    = "mp_lc1_pd_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	previewGrant = "mp_lc1_pv_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	testIntent   = "11111111-1111-4111-8111-111111111111"
	testReceipt  = "22222222-2222-4222-8222-222222222222"
	testHosted   = "33333333-3333-4333-8333-333333333333"
	fakeOrigin   = "https://prod-fake.example.test"
)

// fakePin is a SYNTHETIC verified pin used only by tests (never a real host).
var fakePin = pin{origin: fakeOrigin, verified: true}

type recordedRequest struct {
	URL, Authorization, OperationKey string
	Body                             []byte
}

type queueDoer struct {
	mu        sync.Mutex
	responses []*http.Response
	requests  []recordedRequest
}

func (d *queueDoer) Do(r *http.Request) (*http.Response, error) {
	raw, _ := io.ReadAll(r.Body)
	d.mu.Lock()
	defer d.mu.Unlock()
	d.requests = append(d.requests, recordedRequest{r.URL.String(), r.Header.Get("Authorization"), r.Header.Get("Idempotency-Key"), raw})
	if len(d.responses) == 0 {
		return nil, io.ErrUnexpectedEOF
	}
	resp := d.responses[0]
	d.responses = d.responses[1:]
	resp.Request = r
	return resp, nil
}

func jsonResponse(status int, body string) *http.Response {
	return &http.Response{StatusCode: status, Header: make(http.Header), Body: io.NopCloser(strings.NewReader(body))}
}

func testDraft(rev int64) draft.Draft {
	return draft.Draft{
		SchemaVersion: 1, ID: "drf_0123456789abcdefabcd", Revision: rev, Status: draft.StatusDraft,
		CreatedAt: time.Now().Add(-time.Hour), UpdatedAt: time.Now(),
		Content: draft.Content{Title: "Synthetic soup", Ingredients: []draft.Ingredient{}, Instructions: []draft.Step{}, Sources: []draft.Source{}, Guidance: []draft.Guidance{}},
	}
}

func hashOf(t *testing.T, d draft.Draft) string {
	t.Helper()
	b, err := json.Marshal(submission{ContentSchemaVersion: draft.SchemaVersion, Content: d.Content})
	if err != nil {
		t.Fatal(err)
	}
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func newTestClient(t *testing.T, doer httpDoer) (*Client, *MemoryCredentialStore, *Ledger) {
	t.Helper()
	store := newMemoryStore(fakePin)
	profile, err := newProfile(fakePin, testBinding)
	if err != nil {
		t.Fatal(err)
	}
	cred, _ := newCredential([]byte(testGrant))
	if err := store.Put(context.Background(), credentialKey(profile), cred); err != nil {
		t.Fatal(err)
	}
	ledger, err := openLedger(fakePin, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	c, err := newWithDoer(profile, store, ledger, doer)
	if err != nil {
		t.Fatal(err)
	}
	return c, store, ledger
}

func pendingBody(rev int64, hash string) string {
	exp := time.Now().Add(5 * time.Minute).UTC().Format(time.RFC3339)
	return `{"api_version":"draft-intent-v1","intent":{"id":"` + testIntent + `","state":"pending","revision":` + itoa(rev) + `,"content_hash":"` + hash + `","expires_at":"` + exp + `"},"approval":{"path":"/incoming-drafts/` + testIntent + `"}}`
}

func itoa(n int64) string { b, _ := json.Marshal(n); return string(b) }
