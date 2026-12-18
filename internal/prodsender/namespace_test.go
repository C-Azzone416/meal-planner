package prodsender

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Literal Preview namespace values, hard-coded on purpose (this package must
// not import the Preview package).
const (
	previewKeychainService = "mealplanner.local-client.v1"
	previewLedgerDir       = "outbound-ledger-v1"
	previewAccountPrefix   = "preview/"
)

type recKeychain struct {
	mu    sync.Mutex
	items map[string][]byte
	calls []string // service of every call
}

func (f *recKeychain) k(s, a string) string { return s + "\x00" + a }
func (f *recKeychain) get(s, a string) ([]byte, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, s)
	v, ok := f.items[f.k(s, a)]
	if !ok {
		return nil, errKeychainItemNotFound
	}
	return append([]byte(nil), v...), nil
}
func (f *recKeychain) put(s, a string, v []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, s)
	f.items[f.k(s, a)] = append([]byte(nil), v...)
	return nil
}
func (f *recKeychain) delete(s, a string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = append(f.calls, s)
	delete(f.items, f.k(s, a))
	return nil
}

func TestNamespacesAreDistinctFromPreview(t *testing.T) {
	if keychainService == previewKeychainService || ledgerDirName == previewLedgerDir || keychainPrefix == previewAccountPrefix {
		t.Fatal("namespace collides with Preview")
	}
	if !strings.Contains(keychainService, "prod") || !strings.Contains(ledgerDirName, "prod") {
		t.Fatal("namespace not production-named")
	}
	ledger, _ := openLedger(fakePin, "/tmp/x")
	if filepath.Base(ledger.root) != "outbound-ledger-prod-v1" {
		t.Fatalf("ledger root %s", ledger.root)
	}
	key := CredentialKey{ProductionEnvironment, fakeOrigin, fakeOrigin, testBinding}
	acct, err := keychainAccount(fakePin, key)
	if err != nil || !strings.HasPrefix(acct, "production/") || strings.HasPrefix(acct, previewAccountPrefix) {
		t.Fatalf("account %q %v", acct, err)
	}
}

func TestKeychainStoreUsesOnlyProductionServiceAndNeverReadsPreviewItems(t *testing.T) {
	be := &recKeychain{items: map[string][]byte{}}
	store := newKeychainCredentialStore(fakePin, be)
	prof, _ := newProfile(fakePin, testBinding)
	key := credentialKey(prof)
	acct, _ := keychainAccount(fakePin, key)

	// A Preview item exists under the Preview service (even with the same account string).
	be.items[be.k(previewKeychainService, acct)] = []byte(previewGrant)
	be.items[be.k(previewKeychainService, previewAccountPrefix+"abc")] = []byte(previewGrant)
	if _, err := store.Get(context.Background(), key); !errors.Is(err, ErrCredentialMissing) {
		t.Fatalf("prod Get saw Preview item: %v", err)
	}
	// Even a Preview-looking grant planted in the PROD slot is rejected by the pattern.
	be.items[be.k(keychainService, acct)] = []byte(previewGrant)
	if _, err := store.Get(context.Background(), key); !errors.Is(err, ErrCredentialMissing) {
		t.Fatalf("pv grant accepted from prod slot: %v", err)
	}
	c, _ := newCredential([]byte(testGrant))
	if err := store.Put(context.Background(), key, c); err != nil {
		t.Fatal(err)
	}
	if got, err := store.Get(context.Background(), key); err != nil || !got.valid() {
		t.Fatal(err)
	}
	if err := store.Delete(context.Background(), key); err != nil {
		t.Fatal(err)
	}
	for _, s := range be.calls {
		if s != keychainService {
			t.Fatalf("touched service %q", s)
		}
	}
	// Preview item untouched by Delete
	if _, ok := be.items[be.k(previewKeychainService, previewAccountPrefix+"abc")]; !ok {
		t.Fatal("Preview item disturbed")
	}
	// foreign-environment / foreign-origin keys are refused before the backend is called
	n := len(be.calls)
	for _, k := range []CredentialKey{
		{"preview", fakeOrigin, fakeOrigin, testBinding},
		{ProductionEnvironment, "https://athome-meals-dev.vercel.app", "https://athome-meals-dev.vercel.app", testBinding},
		{ProductionEnvironment, fakeOrigin, fakeOrigin, "short"},
	} {
		if _, err := store.Get(context.Background(), k); err == nil {
			t.Fatalf("accepted %+v", k)
		}
	}
	if len(be.calls) != n {
		t.Fatal("backend called for invalid key")
	}
	if _, ok := newKeychainCredentialStore(fakePin, nil).(UnavailableCredentialStore); !ok {
		t.Fatal("nil backend must be unavailable store")
	}
}

func TestNoFallbackToPreviewCredentialAndReverseIsolation(t *testing.T) {
	// Only a Preview credential exists in the shared fake keychain; prod send must fail
	// with not-connected, zero requests, and never query the Preview service.
	be := &recKeychain{items: map[string][]byte{}}
	be.items[be.k(previewKeychainService, previewAccountPrefix+"deadbeef")] = []byte(previewGrant)
	store := newKeychainCredentialStore(fakePin, be)
	prof, _ := newProfile(fakePin, testBinding)
	ledger, _ := openLedger(fakePin, t.TempDir())
	doer := &queueDoer{}
	client, _ := newWithDoer(prof, store, ledger, doer)
	if _, err := client.Send(context.Background(), testDraft(1), 1); !errors.Is(err, ErrCredentialMissing) {
		t.Fatalf("err = %v", err)
	}
	if len(doer.requests) != 0 {
		t.Fatal("requests sent")
	}
	for _, s := range be.calls {
		if s == previewKeychainService {
			t.Fatal("prod code queried the Preview service")
		}
	}
	// Ledgers in one data dir are physically separate from Preview's.
	dir := t.TempDir()
	l, _ := openLedger(fakePin, dir)
	if err := l.ensureDir(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, previewLedgerDir)); !os.IsNotExist(err) {
		t.Fatal("prod ledger created/used the Preview directory")
	}
	// A Preview-environment ledger scope is rejected by the prod ledger.
	scope := ledgerScope{"preview", "https://athome-meals-dev.vercel.app", testBinding, "drf_0123456789abcdefabcd", 1, strings.Repeat("a", 64)}
	if _, err := l.Begin(context.Background(), scope); err == nil {
		t.Fatal("prod ledger accepted a Preview scope")
	}
	scope.Environment, scope.APIOrigin = ProductionEnvironment, "https://other.example.test"
	if _, err := l.Begin(context.Background(), scope); err == nil {
		t.Fatal("prod ledger accepted a foreign origin")
	}
	// A planted foreign-environment record on disk is rejected on read.
	good := ledgerScope{ProductionEnvironment, fakeOrigin, testBinding, "drf_0123456789abcdefabcd", 1, strings.Repeat("b", 64)}
	rec, err := l.Begin(context.Background(), good)
	if err != nil {
		t.Fatal(err)
	}
	name, _ := scopeFilename(good)
	raw, _ := os.ReadFile(filepath.Join(l.root, name))
	forged := strings.Replace(string(raw), `"Environment":"production"`, `"Environment":"preview"`, 1)
	if forged == string(raw) {
		t.Fatal("test forgery did not apply")
	}
	_ = os.WriteFile(filepath.Join(l.root, name), []byte(forged), 0600)
	if _, err := l.Begin(context.Background(), good); err == nil {
		t.Fatal("foreign-environment ledger record accepted")
	}
	_ = rec
}

// --- pairing ------------------------------------------------------------------

func pairingFixture(t *testing.T, binding string, pollBody string) (*PairingClient, *recKeychain, *queueDoer) {
	t.Helper()
	be := &recKeychain{items: map[string][]byte{}}
	store := newKeychainCredentialStore(fakePin, be)
	doer := &queueDoer{responses: []*http.Response{
		jsonResponse(201, `{"api_version":"local-client-v1","pairing_id":"`+testIntent+`","poll_token":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","user_code":"2345ABCD","verification_uri":"`+fakeOrigin+`/connect","expires_in":600,"interval":5,"challenge_fingerprint":"0123abcd"}`),
		jsonResponse(200, pollBody),
	}}
	pc, err := newPairingClient(fakePin, store, binding, doer)
	if err != nil {
		t.Fatal(err)
	}
	return pc, be, doer
}

func approved(mut map[string]string) string {
	f := map[string]string{
		"scope": "draft:propose", "environment": "production", "api": fakeOrigin, "web": fakeOrigin,
		"grant": testGrant, "binding": testBinding,
	}
	for k, v := range mut {
		f[k] = v
	}
	exp := time.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339)
	return `{"api_version":"local-client-v1","state":"approved","scope":"` + f["scope"] + `","environment":"` + f["environment"] + `","api_origin":"` + f["api"] + `","web_origin":"` + f["web"] + `","grant":"` + f["grant"] + `","expires_at":"` + exp + `","owner_label":"Synthetic owner","binding_id":"` + f["binding"] + `"}`
}

func TestPairingStoresOnlyProductionGrantInProductionNamespace(t *testing.T) {
	pc, be, doer := pairingFixture(t, "", approved(nil))
	s, err := pc.BeginPairing(context.Background(), "Mac")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(s.String()+toJSON(t, s), s.pollToken) {
		t.Fatal("session leaked poll token")
	}
	res, err := pc.PollPairing(context.Background(), s)
	if err != nil || res.BindingID != testBinding {
		t.Fatalf("%+v %v", res, err)
	}
	if len(be.items) != 1 {
		t.Fatalf("items = %d", len(be.items))
	}
	for k := range be.items {
		if !strings.HasPrefix(k, keychainService+"\x00production/") {
			t.Fatalf("stored under %q", k)
		}
	}
	for _, r := range doer.requests {
		if r.Authorization != "" || strings.Contains(string(r.Body), testGrant) || !strings.HasPrefix(r.URL, fakeOrigin+"/") {
			t.Fatalf("bad pairing request %+v", r)
		}
	}
}

func TestPairingRejectsForeignGrantEnvScopeOriginBinding(t *testing.T) {
	cases := map[string]struct {
		mut     map[string]string
		binding string
	}{
		"preview grant":                    {map[string]string{"grant": previewGrant}, ""},
		"preview env":                      {map[string]string{"environment": "preview"}, ""},
		"wrong scope":                      {map[string]string{"scope": "draft:create"}, ""},
		"preview origin":                   {map[string]string{"api": "https://athome-meals-dev.vercel.app", "web": "https://athome-meals-dev.vercel.app"}, ""},
		"web origin differs":               {map[string]string{"web": "https://other.example.test"}, ""},
		"bad binding":                      {map[string]string{"binding": "short"}, ""},
		"config binding != server binding": {nil, "otherbinding_1234567890"},
	}
	for name, c := range cases {
		pc, be, _ := pairingFixture(t, c.binding, approved(c.mut))
		s, err := pc.BeginPairing(context.Background(), "Mac")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := pc.PollPairing(context.Background(), s); err == nil {
			t.Fatalf("%s: accepted", name)
		}
		if len(be.items) != 0 || len(be.calls) != 0 {
			t.Fatalf("%s: stored something", name)
		}
	}
	// verification URI on the wrong host / with query / Preview host
	for _, uri := range []string{"https://athome-meals-dev.vercel.app/connect", fakeOrigin + "/connect?c=1", "https://evil.example.test/connect"} {
		be := &recKeychain{items: map[string][]byte{}}
		doer := &queueDoer{responses: []*http.Response{jsonResponse(201, `{"api_version":"local-client-v1","pairing_id":"`+testIntent+`","poll_token":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA","user_code":"2345ABCD","verification_uri":"`+uri+`","expires_in":600,"interval":5,"challenge_fingerprint":"0123abcd"}`)}}
		pc, _ := newPairingClient(fakePin, newKeychainCredentialStore(fakePin, be), "", doer)
		if _, err := pc.BeginPairing(context.Background(), "Mac"); !errors.Is(err, ErrInvalidResponse) {
			t.Fatalf("%s: %v", uri, err)
		}
	}
}
