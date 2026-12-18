package mockread

import (
	"context"
	"strings"
	"sync"
	"testing"
)

// hookT is a Transport that forwards to the mock, records requests and can cancel the context after the n-th one.
type hookT struct {
	m        *mock
	mu       sync.Mutex
	reqs     []string
	cancelAt int // cancel after this many requests have been answered (0: never)
	cancel   context.CancelFunc
}

func (h *hookT) Get(ctx context.Context, id Identity, path, q string) (Response, error) {
	h.mu.Lock()
	h.reqs = append(h.reqs, path+"?"+q)
	n := len(h.reqs)
	h.mu.Unlock()
	r, err := h.m.Get(ctx, id, path, q)
	if h.cancelAt != 0 && n == h.cancelAt {
		h.cancel()
	}
	return r, err
}

type outcome struct {
	page  Page
	fail  *Failure
	stats Stats
	asked []string
	reqs  []string
}

func runScenario(t *testing.T, sc scenario, link string, cancelAfter int) outcome {
	t.Helper()
	if link == "" {
		link = sc.owner
	}
	m := &mock{sc: sc}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	h := &hookT{m: m, cancelAt: cancelAfter, cancel: cancel}
	r, f := newReader(sc.cfg, m, h)
	if f != nil {
		t.Fatal(f)
	}
	p, f := r.Read(ctx, link)
	return outcome{page: p, fail: f, stats: m.Stats(), asked: m.asked, reqs: h.reqs}
}

func second(sc *scenario, edit func(l []fxPage)) {
	l := clonePages(sc.lists[0])
	edit(l)
	sc.lists = append(sc.lists, l)
}

// Branches no MCP fixture exercises: each is a scripted change that appears only in the FRESH reads, so each
// must be a metadata-phase refusal with no body request. Every case asserts the exact outcome and counts.
func TestFreshReadChangesRefuseBeforeTheBody(t *testing.T) {
	type want struct {
		code       string
		list, meta int
	}
	cases := []struct {
		name string
		edit func(s *scenario)
		want want
	}{
		{"fresh listing: later lastModified", func(s *scenario) { second(s, func(l []fxPage) { l[0].mod = fxModLater }) }, want{"stale", 2, 0}},
		{"fresh listing: title changed", func(s *scenario) { second(s, func(l []fxPage) { l[0].title += " v2" }) }, want{"stale", 2, 0}},
		{"fresh listing: links repointed (page loses the owner link)", func(s *scenario) {
			second(s, func(l []fxPage) {
				l[0].client, l[0].web = fxClient("SYNTHETIC-MOCK-ELSEWHERE"), fxWeb("SYNTHETIC-MOCK-ELSEWHERE")
			})
		}, want{"moved", 2, 0}},
		{"fresh listing: owner link now on another page", func(s *scenario) {
			second(s, func(l []fxPage) { l[1].client, l[0].client = l[0].client, fxClient("SYNTHETIC-MOCK-ELSEWHERE") })
		}, want{"moved", 2, 0}},
		{"fresh listing: duplicate title introduced", func(s *scenario) { second(s, func(l []fxPage) { l[2].title = l[0].title }) }, want{"moved", 2, 0}},
		{"fresh listing: duplicate link introduced", func(s *scenario) { second(s, func(l []fxPage) { l[1].client = l[0].client }) }, want{"moved", 2, 0}},
		{"fresh listing: nextLink", func(s *scenario) { second(s, func(l []fxPage) {}); s.nextLinks = []bool{false, true} }, want{"moved", 2, 0}},
		{"fresh listing: page missing", func(s *scenario) {
			s.lists = append(s.lists, clonePages(s.lists[0])[1:])
		}, want{"moved", 2, 0}},
		{"fresh listing: other notebook", func(s *scenario) { second(s, func(l []fxPage) { l[2].notebook = fxOther }) }, want{"moved", 2, 0}},
		{"metadata: 404", func(s *scenario) { s.meta = nil }, want{"moved", 2, 1}},
		{"metadata: other notebook", func(s *scenario) { m := *s.meta; m.notebook = fxOther; s.meta = &m }, want{"moved", 2, 1}},
		{"metadata: wrong content type", func(s *scenario) { s.metaType = htmlType }, want{"metadata_invalid", 2, 1}},
		{"metadata: missing id", func(s *scenario) { m := *s.meta; m.omit = "id"; s.meta = &m }, want{"metadata_invalid", 2, 1}},
		{"metadata: missing links", func(s *scenario) { m := *s.meta; m.omit = "links"; s.meta = &m }, want{"metadata_invalid", 2, 1}},
		{"metadata: missing parentNotebook", func(s *scenario) { m := *s.meta; m.omit = "notebook"; s.meta = &m }, want{"metadata_invalid", 2, 1}},
		{"metadata: missing lastModifiedDateTime", func(s *scenario) { m := *s.meta; m.omit = "modified"; s.meta = &m }, want{"metadata_invalid", 2, 1}},
		{"metadata: later lastModified", func(s *scenario) { m := *s.meta; m.mod = fxModLater; s.meta = &m }, want{"stale", 2, 1}},
		{"metadata: title changed", func(s *scenario) { m := *s.meta; m.title = "Renamed"; s.meta = &m }, want{"stale", 2, 1}},
		{"metadata: owner link no longer on the page", func(s *scenario) {
			m := *s.meta
			m.client, m.web = fxClient("SYNTHETIC-MOCK-ELSEWHERE"), fxWeb("SYNTHETIC-MOCK-ELSEWHERE")
			s.meta = &m
		}, want{"moved", 2, 1}},
		{"identity: third check differs", func(s *scenario) {
			ok := Identity{Account: fxAccount, Session: fxSession}
			s.idents = []Identity{ok, ok, {Account: fxAccount, Session: "x-other-session"}}
		}, want{"session_changed", 2, 1}},
		{"identity: third check names another account", func(s *scenario) {
			ok := Identity{Account: fxAccount, Session: fxSession}
			s.idents = []Identity{ok, ok, {Account: fxOther, Session: fxSession}}
		}, want{"wrong_account", 2, 1}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sc := fxBase()
			c.edit(&sc)
			o := runScenario(t, sc, "", 0)
			if code(o.fail) != c.want.code {
				t.Fatalf("code %s want %s", code(o.fail), c.want.code)
			}
			if o.stats.ListGets != c.want.list || o.stats.MetaGets != c.want.meta || o.stats.ContentGets != 0 || len(o.asked) != 0 {
				t.Fatalf("stats %+v asked %v want list %d meta %d body 0", o.stats, o.asked, c.want.list, c.want.meta)
			}
			if o.page.PageID != "" {
				t.Fatal("a refusal returned a page")
			}
			for _, q := range o.reqs {
				if strings.Contains(q, "/pages/") && !strings.Contains(q, fxPage1) {
					t.Fatalf("a request left the pinned page: %q", q)
				}
			}
		})
	}
}

// Failures that arrive WITH the body request: exactly one GET was made, for the pinned id, and nothing is returned.
func TestBodyResponseFailuresMakeExactlyOneBodyRequest(t *testing.T) {
	cases := []struct {
		name string
		edit func(s *scenario)
		code string
	}{
		{"401", func(s *scenario) { s.cStatus = 401 }, "auth_denied"},
		{"403", func(s *scenario) { s.cStatus = 403 }, "auth_denied"},
		{"500", func(s *scenario) { s.cStatus = 500 }, "provider_unavailable"},
		{"404", func(s *scenario) { s.cStatus = 404 }, "content_unavailable"},
		{"wrong type", func(s *scenario) { s.cType = jsonType }, "content_invalid"},
		{"too large", func(s *scenario) {
			s.content = "<html><body>" + strings.Repeat("a", maxContentBytes) + "</body></html>"
		}, "too_large"},
		{"active content", func(s *scenario) { s.content = fxBody + "<script>x</script>" }, "content_invalid"},
		{"not a recipe", func(s *scenario) { s.content = "<p>free text</p>" }, "not_normalizable"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			sc := fxBase()
			c.edit(&sc)
			o := runScenario(t, sc, "", 0)
			if code(o.fail) != c.code || o.page.PageID != "" {
				t.Fatalf("code %s page %+v", code(o.fail), o.page)
			}
			if o.stats.ContentGets != 1 || len(o.asked) != 1 || o.asked[0] != fxPage1 || o.stats.ListGets != 2 || o.stats.MetaGets != 1 {
				t.Fatalf("stats %+v asked %v", o.stats, o.asked)
			}
		})
	}
}

// A listing or metadata 401/403 is an auth refusal before any body request.
func TestAuthStatusOnMetadataRoutesRefuses(t *testing.T) {
	for _, st := range []int{401, 403} {
		for _, where := range []string{"list", "meta"} {
			sc := fxBase()
			// the mock cannot answer a route with an arbitrary status, so script it with a transport wrapper
			m := &mock{sc: sc}
			tr := statusT{m: m, status: st, route: where}
			r, _ := newReader(sc.cfg, m, tr)
			_, f := r.Read(context.Background(), sc.owner)
			if code(f) != "auth_denied" || m.Stats().ContentGets != 0 {
				t.Fatalf("%s %d: %s %+v", where, st, code(f), m.Stats())
			}
		}
	}
}

type statusT struct {
	m      *mock
	status int
	route  string
}

func (s statusT) Get(ctx context.Context, id Identity, path, q string) (Response, error) {
	kind, _ := route(path, q)
	if kind == s.route {
		return Response{Status: s.status, ContentType: jsonType, Body: []byte(`{}`)}, nil
	}
	return s.m.Get(ctx, id, path, q)
}

// Cancelling after the Nth request stops the flow: no further request, and in particular no body request.
func TestCancelMidFlowStopsBeforeTheBody(t *testing.T) {
	for n := 1; n <= 3; n++ { // after list 1, list 2, metadata
		o := runScenario(t, fxBase(), "", n)
		if code(o.fail) != "cancelled" {
			t.Fatalf("cancel after %d: %s", n, code(o.fail))
		}
		if o.stats.ContentGets != 0 || len(o.reqs) != n {
			t.Fatalf("cancel after %d: stats %+v reqs %v", n, o.stats, o.reqs)
		}
	}
	// cancelling after the body request: the body was already requested, and nothing is returned
	o := runScenario(t, fxBase(), "", 4)
	if code(o.fail) != "cancelled" || o.stats.ContentGets != 1 || o.page.PageID != "" {
		t.Fatalf("cancel after body: %s %+v", code(o.fail), o.stats)
	}
}

// The mock rejects any query other than the explicit documented-style one, and the client sends it.
func TestMockRequiresTheExplicitMetadataQueries(t *testing.T) {
	sc := fxBase()
	m := &mock{sc: sc}
	ident := Identity{Account: fxAccount, Session: fxSession}
	for name, c := range map[string]struct{ path, q string }{
		"list default":        {listPath(syntheticSection), "$top=100"},
		"list no expand":      {listPath(syntheticSection), "$top=100&$select=id,title,lastModifiedDateTime,links"},
		"meta bare":           {pagePath(fxPage1), ""},
		"meta expand only":    {pagePath(fxPage1), "$expand=parentSection"},
		"content with query":  {contentPath(fxPage1), "$select=id"},
		"single-page section": {listPath(syntheticSection) + "/" + fxPage1, ""},
	} {
		r, err := m.Get(context.Background(), ident, c.path, c.q)
		if err != nil || r.Status != 404 {
			t.Errorf("%s: status %d", name, r.Status)
		}
	}
	if s := m.Stats(); s.OtherGets != 6 || s.ListGets+s.MetaGets+s.ContentGets != 0 {
		t.Fatalf("stats %+v", s)
	}
	if got := m.Stats(); got.Denied != 0 {
		t.Fatal("unexpected auth rejection")
	}
	// and an unauthenticated request is rejected before routing
	if r, _ := m.Get(context.Background(), Identity{Account: fxOther, Session: "s"}, pagePath(fxPage1), pageQuery); r.Status != 401 || m.Stats().Denied != 1 {
		t.Fatalf("auth rejection: %d %+v", r.Status, m.Stats())
	}
}
