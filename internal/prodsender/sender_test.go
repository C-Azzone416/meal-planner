package prodsender

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// --- placeholder fails closed -------------------------------------------------

func TestPlaceholderOriginFailsClosedEverywhere(t *testing.T) {
	if originVerified || !strings.HasSuffix(ProductionOrigin, ".invalid") || !strings.Contains(ProductionOrigin, "PLACEHOLDER") {
		t.Fatal("the pinned origin must remain an unverified .invalid PLACEHOLDER until the owner verifies the real host")
	}
	if compiledPin.usable() {
		t.Fatal("compiled pin is usable while unverified")
	}
	if _, err := NewProfile(testBinding); err == nil {
		t.Fatal("NewProfile accepted placeholder")
	}
	if _, err := OpenLedger(t.TempDir()); err == nil {
		t.Fatal("OpenLedger accepted placeholder")
	}
	if _, err := NewPairingClient(NewMemoryCredentialStore(), ""); err == nil {
		t.Fatal("NewPairingClient accepted placeholder")
	}
	if _, err := New(Profile{BindingID: testBinding, pin: compiledPin}, NewMemoryCredentialStore(), &Ledger{pin: compiledPin}); err == nil {
		t.Fatal("New accepted placeholder")
	}
	store := NewMemoryCredentialStore()
	cred, _ := newCredential([]byte(testGrant))
	key := CredentialKey{ProductionEnvironment, ProductionOrigin, ProductionOrigin, testBinding}
	if store.Put(context.Background(), key, cred) == nil {
		t.Fatal("memory store accepted placeholder key")
	}
	// Even with every other gate forced on and a valid config, the placeholder blocks Enable.
	dir := writeConfig(t, `{"version":1,"enabled":true,"binding_id":"`+testBinding+`"}`, 0600)
	if _, err := enable(context.Background(), gates{true, true}, compiledPin, Options{ConfigDir: dir, DataDir: t.TempDir(), Credential: store}, nil); err == nil {
		t.Fatal("enable succeeded with placeholder pin")
	}
	if s, err := Enable(context.Background(), Options{ConfigDir: dir, DataDir: t.TempDir(), Credential: store}); err == nil || s != nil {
		t.Fatal("public Enable must be off by default")
	}
	// unverified-but-well-formed origin is still refused
	if (pin{origin: fakeOrigin, verified: false}).usable() {
		t.Fatal("unverified pin usable")
	}
	for _, bad := range []string{"http://x.example.test", "https://x.example.test/", "https://x.example.test:8443", "https://u@x.example.test", "https://x.example.test/p", "https://x.example.test?q=1"} {
		if (pin{origin: bad, verified: true}).usable() {
			t.Fatalf("pin %q usable", bad)
		}
	}
}

// --- gates --------------------------------------------------------------------

func writeConfig(t *testing.T, body string, mode os.FileMode) string {
	t.Helper()
	dir := t.TempDir()
	p := ConfigPath(dir)
	if err := os.MkdirAll(filepath.Dir(p), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(body), mode); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(p, mode)
	return dir
}

func goodCfg() string { return `{"version":1,"enabled":true,"binding_id":"` + testBinding + `"}` }

func enableFixture(t *testing.T, g gates, p pin, cfg string, withCred bool) (Sender, error) {
	t.Helper()
	dir := writeConfig(t, cfg, 0600)
	store := newMemoryStore(fakePin)
	if withCred {
		prof, _ := newProfile(fakePin, testBinding)
		c, _ := newCredential([]byte(testGrant))
		_ = store.Put(context.Background(), credentialKey(prof), c)
	}
	return enable(context.Background(), g, p, Options{ConfigDir: dir, DataDir: t.TempDir(), Credential: store}, &queueDoer{})
}

func TestEachGateAloneBlocksAndAllOnEnables(t *testing.T) {
	if s, err := enableFixture(t, gates{true, true}, fakePin, goodCfg(), true); err != nil || s == nil {
		t.Fatalf("all gates on: %v", err)
	}
	cases := map[string]func() (Sender, error){
		"no build tag":    func() (Sender, error) { return enableFixture(t, gates{false, true}, fakePin, goodCfg(), true) },
		"no source const": func() (Sender, error) { return enableFixture(t, gates{true, false}, fakePin, goodCfg(), true) },
		"unverified origin": func() (Sender, error) {
			return enableFixture(t, gates{true, true}, pin{fakeOrigin, false}, goodCfg(), true)
		},
		"enabled=false": func() (Sender, error) {
			return enableFixture(t, gates{true, true}, fakePin, `{"version":1,"enabled":false,"binding_id":"`+testBinding+`"}`, true)
		},
		"no binding": func() (Sender, error) {
			return enableFixture(t, gates{true, true}, fakePin, `{"version":1,"enabled":true}`, true)
		},
		"no credential":      func() (Sender, error) { return enableFixture(t, gates{true, true}, fakePin, goodCfg(), false) },
		"default real gates": func() (Sender, error) { return enableFixture(t, realGates(), fakePin, goodCfg(), true) },
	}
	for name, fn := range cases {
		if s, err := fn(); err == nil || s != nil {
			t.Fatalf("%s: enabled", name)
		}
	}
	if s, err := enable(context.Background(), gates{true, true}, fakePin, Options{ConfigDir: t.TempDir(), DataDir: t.TempDir(), Credential: newMemoryStore(fakePin)}, nil); err == nil || s != nil {
		t.Fatal("absent config file enabled")
	}
}

func TestHostileConfigIsDisabled(t *testing.T) {
	good := `"version":1,"enabled":true,"binding_id":"` + testBinding + `"`
	bad := map[string]string{
		"origin field":     `{` + good + `,"origin":"https://evil.example.test"}`,
		"url field":        `{` + good + `,"url":"https://evil.example.test"}`,
		"unknown field":    `{` + good + `,"x":1}`,
		"duplicate key":    `{"version":1,"enabled":false,"enabled":true,"binding_id":"` + testBinding + `"}`,
		"wrong version":    `{"version":2,"enabled":true,"binding_id":"` + testBinding + `"}`,
		"bad binding":      `{"version":1,"enabled":true,"binding_id":"short"}`,
		"bad fingerprint":  `{` + good + `,"origin_fingerprint":"sha256:00"}`,
		"trailing garbage": `{` + good + `} {}`,
		"not an object":    `[1]`,
		"grant in config":  `{` + good + `,"grant":"` + testGrant + `"}`,
	}
	for name, body := range bad {
		if s, err := enableFixture(t, gates{true, true}, fakePin, body, true); err == nil || s != nil {
			t.Fatalf("%s: enabled", name)
		}
	}
	// correct fingerprint is accepted
	ok := `{` + good + `,"origin_fingerprint":"` + fakePin.fingerprint() + `"}`
	if _, err := enableFixture(t, gates{true, true}, fakePin, ok, true); err != nil {
		t.Fatalf("matching fingerprint rejected: %v", err)
	}
	// loose mode
	dir := writeConfig(t, goodCfg(), 0644)
	if _, err := loadConfig(ConfigPath(dir), fakePin); err == nil {
		t.Fatal("0644 config accepted")
	}
	// symlink
	dir = t.TempDir()
	real := filepath.Join(dir, "real.json")
	_ = os.WriteFile(real, []byte(goodCfg()), 0600)
	_ = os.MkdirAll(filepath.Join(dir, "mealplanner"), 0700)
	if err := os.Symlink(real, ConfigPath(dir)); err != nil {
		t.Fatal(err)
	}
	if _, err := loadConfig(ConfigPath(dir), fakePin); err == nil {
		t.Fatal("symlinked config accepted")
	}
}

// --- no environment fallback / override ---------------------------------------

func TestEnvironmentCannotEnableOrRedirect(t *testing.T) {
	for _, k := range []string{"MEALPLANNER_PRODUCTION_ORIGIN", "MEALPLANNER_PRODUCTION_SENDER", "MEALPLANNER_PRODUCTION_ENABLED", "MEAL_PRODUCTION_URL", "PRODUCTION_ORIGIN", "VERCEL_ENV", "MEALPLANNER_PREVIEW_ORIGIN", "HTTPS_PROXY"} {
		t.Setenv(k, "https://evil.example.test")
	}
	t.Setenv("MEALPLANNER_PRODUCTION_ENABLED", "1")
	// cannot enable with config absent
	if s, err := enable(context.Background(), gates{true, true}, fakePin, Options{ConfigDir: t.TempDir(), DataDir: t.TempDir(), Credential: newMemoryStore(fakePin)}, nil); err == nil || s != nil {
		t.Fatal("env enabled sender")
	}
	if _, err := NewProfile(testBinding); err == nil {
		t.Fatal("env made the placeholder usable")
	}
	// requests still go only to the compiled pin
	doer := &queueDoer{}
	client, _, _ := newTestClient(t, doer)
	local := testDraft(1)
	doer.responses = []*http.Response{jsonResponse(201, pendingBody(1, hashOf(t, local)))}
	if _, err := client.Send(context.Background(), local, 1); err != nil {
		t.Fatal(err)
	}
	if doer.requests[0].URL != fakeOrigin+"/api/draft-send-intents" {
		t.Fatalf("url = %s", doer.requests[0].URL)
	}
}

// --- redirects / response URL -------------------------------------------------

type redirectTransport struct{ calls []string }

func (r *redirectTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	r.calls = append(r.calls, req.URL.String())
	h := make(http.Header)
	h.Set("Location", "https://evil.example.test/steal")
	return &http.Response{StatusCode: 307, Header: h, Body: http.NoBody, Request: req}, nil
}

func TestNoRedirectFollowing(t *testing.T) {
	rt := &redirectTransport{}
	hc := noRedirectClient()
	hc.Transport = rt
	client, _, _ := newTestClient(t, hc)
	_, err := client.Send(context.Background(), testDraft(1), 1)
	if !errors.Is(err, ErrInvalidResponse) {
		t.Fatalf("err = %v", err)
	}
	if len(rt.calls) != 1 || !strings.HasPrefix(rt.calls[0], fakeOrigin) {
		t.Fatalf("redirect followed or wrong target: %v", rt.calls)
	}
	// the production http client is configured to refuse redirects
	if err := noRedirectClient().CheckRedirect(nil, nil); err != http.ErrUseLastResponse {
		t.Fatal("CheckRedirect must be ErrUseLastResponse")
	}
	// pairing too
	rt2 := &redirectTransport{}
	hc2 := noRedirectClient()
	hc2.Transport = rt2
	pc, _ := newPairingClient(fakePin, newMemoryStore(fakePin), "", hc2)
	if _, err := pc.BeginPairing(context.Background(), "Mac"); !errors.Is(err, ErrInvalidResponse) || len(rt2.calls) != 1 {
		t.Fatalf("pairing redirect: %v %v", err, rt2.calls)
	}
}

type mismatchDoer struct{ queueDoer }

func (d *mismatchDoer) Do(r *http.Request) (*http.Response, error) {
	resp, err := d.queueDoer.Do(r)
	if resp != nil {
		other := *r
		u := *r.URL
		u.Host = "evil.example.test"
		other.URL = &u
		resp.Request = &other
	}
	return resp, err
}

func TestResponseURLMustEqualTarget(t *testing.T) {
	d := &mismatchDoer{}
	d.responses = []*http.Response{jsonResponse(201, pendingBody(1, hashOf(t, testDraft(1))))}
	client, _, ledger := newTestClient(t, d)
	if _, err := client.Send(context.Background(), testDraft(1), 1); !errors.Is(err, ErrInvalidResponse) {
		t.Fatalf("err = %v", err)
	}
	_ = ledger
}

// --- exact revision -----------------------------------------------------------

func TestExactRevisionIsEnforced(t *testing.T) {
	local := testDraft(7)
	hash := hashOf(t, local)

	// caller revision != draft revision: nothing sent, nothing written
	doer := &queueDoer{}
	client, _, ledger := newTestClient(t, doer)
	if _, err := client.Send(context.Background(), local, 6); !errors.Is(err, ErrRevisionChanged) {
		t.Fatalf("err = %v", err)
	}
	if len(doer.requests) != 0 {
		t.Fatal("request sent on revision mismatch")
	}
	if _, err := os.Stat(ledger.root); !os.IsNotExist(err) {
		t.Fatal("ledger written on revision mismatch")
	}

	// server echoes a different revision / hash => invalid
	for name, body := range map[string]string{
		"revision":     pendingBody(6, hash),
		"revision+1":   pendingBody(8, hash),
		"content hash": pendingBody(7, strings.Repeat("0", 64)),
	} {
		d := &queueDoer{responses: []*http.Response{jsonResponse(201, body)}}
		c, _, _ := newTestClient(t, d)
		if _, err := c.Send(context.Background(), local, 7); !errors.Is(err, ErrInvalidResponse) {
			t.Fatalf("%s: err = %v", name, err)
		}
	}

	// approved with the wrong accepted revision => invalid
	sub := time.Now().UTC().Format(time.RFC3339)
	exp := time.Now().Add(time.Minute).UTC().Format(time.RFC3339)
	appr := func(acc string) string {
		return `{"api_version":"draft-intent-v1","intent":{"id":"` + testIntent + `","state":"approved","revision":7,"content_hash":"` + hash + `","expires_at":"` + exp + `","draft_id":"` + testHosted + `","receipt_id":"` + testReceipt + `","accepted_revision":` + acc + `,"submitted_at":"` + sub + `"},"approval":{"path":"/incoming-drafts/` + testIntent + `"}}`
	}
	d := &queueDoer{responses: []*http.Response{jsonResponse(201, appr("6"))}}
	c, _, _ := newTestClient(t, d)
	if _, err := c.Send(context.Background(), local, 7); !errors.Is(err, ErrInvalidResponse) {
		t.Fatalf("approved wrong revision: %v", err)
	}
	d = &queueDoer{responses: []*http.Response{jsonResponse(201, appr("7"))}}
	c, _, _ = newTestClient(t, d)
	if r, err := c.Send(context.Background(), local, 7); err != nil || r.State != SendSaved || r.Revision != 7 {
		t.Fatalf("approved exact: %+v %v", r, err)
	}

	// poll receipt with wrong accepted revision => invalid and NOT saved
	d = &queueDoer{responses: []*http.Response{
		jsonResponse(201, pendingBody(7, hash)),
		jsonResponse(200, `{"api_version":"draft-intent-v1","state":"approved","receipt":{"receipt_id":"`+testReceipt+`","draft_id":"`+testHosted+`","accepted_revision":6,"submitted_at":"`+sub+`"}}`),
		jsonResponse(200, `{"api_version":"draft-intent-v1","state":"approved","receipt":{"receipt_id":"`+testReceipt+`","draft_id":"`+testHosted+`","accepted_revision":7,"submitted_at":"`+sub+`"}}`),
	}}
	c, _, _ = newTestClient(t, d)
	first, err := c.Send(context.Background(), local, 7)
	if err != nil || first.State != SendPending || first.ContentHashPrefix != hash[:12] || first.Revision != 7 ||
		first.ApprovalURL != fakeOrigin+"/incoming-drafts/"+testIntent {
		t.Fatalf("first: %+v %v", first, err)
	}
	if _, err := c.Send(context.Background(), local, 7); !errors.Is(err, ErrInvalidResponse) {
		t.Fatalf("poll wrong revision: %v", err)
	}
	second, err := c.Send(context.Background(), local, 7)
	if err != nil || second.State != SendSaved {
		t.Fatalf("second: %+v %v", second, err)
	}
	third, err := c.Send(context.Background(), local, 7)
	if err != nil || third != second || len(d.requests) != 3 {
		t.Fatalf("replay: %+v %v requests=%d", third, err, len(d.requests))
	}
	if d.requests[0].OperationKey == "" || d.requests[1].OperationKey != "" {
		t.Fatal("operation key handling")
	}

	// edited content at same revision number => distinct ledger scope (new op key)
	edited := local
	edited.Content.Title = "Different"
	d2 := &queueDoer{responses: []*http.Response{jsonResponse(201, pendingBody(7, hashOf(t, edited)))}}
	c2, _, _ := newTestClient(t, d2)
	if _, err := c2.Send(context.Background(), edited, 7); err != nil {
		t.Fatal(err)
	}
}

// --- no fallback: credential before ledger, zero requests ---------------------

func TestMissingCredentialSendsNothingAndWritesNothing(t *testing.T) {
	doer := &queueDoer{}
	client, store, ledger := newTestClient(t, doer)
	prof, _ := newProfile(fakePin, testBinding)
	_ = store.Delete(context.Background(), credentialKey(prof))
	if _, err := client.Send(context.Background(), testDraft(1), 1); !errors.Is(err, ErrCredentialMissing) {
		t.Fatalf("err = %v", err)
	}
	if len(doer.requests) != 0 {
		t.Fatal("request sent without credential")
	}
	if _, err := os.Stat(ledger.root); !os.IsNotExist(err) {
		t.Fatal("ledger touched before credential check")
	}
}

func TestSecretsNeverInResultsOrErrors(t *testing.T) {
	doer := &queueDoer{}
	client, _, _ := newTestClient(t, doer)
	local := testDraft(1)
	doer.responses = []*http.Response{jsonResponse(201, pendingBody(1, hashOf(t, local)))}
	r, err := client.Send(context.Background(), local, 1)
	if err != nil {
		t.Fatal(err)
	}
	enc := toJSON(t, r)
	if strings.Contains(enc, "mp_lc1") || strings.Contains(enc, "snd_") || strings.Contains(enc, "Bearer") {
		t.Fatalf("leak: %s", enc)
	}
	c, _ := newCredential([]byte(testGrant))
	if strings.Contains(c.String()+toJSON(t, c), testGrant) {
		t.Fatal("credential leaked")
	}
}

func TestPreviewGrantIsRejected(t *testing.T) {
	if _, err := newCredential([]byte(previewGrant)); err == nil {
		t.Fatal("prod accepted a Preview grant")
	}
	if _, err := newCredential([]byte(testGrant)); err != nil {
		t.Fatal(err)
	}
}

func TestHardeningFromReview(t *testing.T) {
	// case-variant duplicate key, relative ConfigDir, .invalid / PLACEHOLDER pins
	if !hasDuplicateKeys([]byte(`{"enabled":false,"Enabled":true}`)) {
		t.Fatal("case-variant duplicate accepted")
	}
	if _, err := enable(context.Background(), gates{true, true}, fakePin, Options{ConfigDir: "rel", DataDir: t.TempDir(), Credential: newMemoryStore(fakePin)}, nil); err == nil {
		t.Fatal("relative ConfigDir accepted")
	}
	for _, o := range []string{"https://x.invalid", "https://PLACEHOLDER.example.test"} {
		if (pin{origin: o, verified: true}).usable() {
			t.Fatalf("%s usable", o)
		}
	}
	// saved ledger record is never downgraded
	l, _ := openLedger(fakePin, t.TempDir())
	sc := ledgerScope{ProductionEnvironment, fakeOrigin, testBinding, "drf_0123456789abcdefabcd", 1, strings.Repeat("c", 64)}
	rec, _ := l.Begin(context.Background(), sc)
	rec.State = "saved"
	if err := l.Update(context.Background(), rec); err != nil {
		t.Fatal(err)
	}
	rec.State = "pending"
	if l.Update(context.Background(), rec) == nil {
		t.Fatal("saved record was downgraded")
	}
	// poll receipt echoing a different intent id is refused
	local := testDraft(1)
	sub := time.Now().UTC().Format(time.RFC3339)
	d := &queueDoer{responses: []*http.Response{
		jsonResponse(201, pendingBody(1, hashOf(t, local))),
		jsonResponse(200, `{"api_version":"draft-intent-v1","state":"approved","intent":{"id":"44444444-4444-4444-8444-444444444444","state":"approved"},"receipt":{"receipt_id":"`+testReceipt+`","draft_id":"`+testHosted+`","accepted_revision":1,"submitted_at":"`+sub+`"}}`),
	}}
	c, _, _ := newTestClient(t, d)
	if _, err := c.Send(context.Background(), local, 1); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Send(context.Background(), local, 1); !errors.Is(err, ErrInvalidResponse) {
		t.Fatalf("foreign intent id accepted: %v", err)
	}
}
