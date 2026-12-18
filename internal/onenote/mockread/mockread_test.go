package mockread

import (
	"context"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
)

// rec wraps the mock Transport and records every (path, query) the client asked for.
type rec struct {
	m  *mock
	mu sync.Mutex
	rq []string
}

func (r *rec) Get(ctx context.Context, id Identity, path, q string) (Response, error) {
	r.mu.Lock()
	r.rq = append(r.rq, path+"?"+q)
	r.mu.Unlock()
	return r.m.Get(ctx, id, path, q)
}

type run struct {
	page  Page
	fail  *Failure
	stats Stats
	asked []string
	reqs  []string
}

func runCase(t *testing.T, id, link string) run {
	t.Helper()
	sc, ok := fxScenario(id)
	if !ok {
		t.Fatalf("no case %s", id)
	}
	if link == "" {
		link = sc.owner
	}
	m := &mock{sc: sc}
	rc := &rec{m: m}
	r, f := newReader(sc.cfg, m, rc)
	if f != nil {
		t.Fatal(f)
	}
	p, f := r.Read(context.Background(), link)
	return run{page: p, fail: f, stats: m.Stats(), asked: m.asked, reqs: rc.rq}
}

func code(f *Failure) string {
	if f == nil {
		return "ok"
	}
	return f.Code
}

// want: outcome code and the exact (list, metadata, body) request counts.
var table = map[string]struct {
	code              string
	list, meta, bodyN int
}{
	"positive":                    {"ok", 2, 1, 1},
	"auth_denied":                 {"auth_denied", 0, 0, 0},
	"wrong_account":               {"wrong_account", 0, 0, 0},
	"session_changed":             {"session_changed", 1, 0, 0},
	"wrong_expected_page":         {"wrong_page", 1, 0, 0},
	"duplicate_title":             {"duplicate_title", 1, 0, 0},
	"duplicate_link":              {"ambiguous_match", 1, 0, 0},
	"duplicate_id":                {"list_invalid", 1, 0, 0},
	"empty_id":                    {"list_invalid", 1, 0, 0},
	"missing_field":               {"list_invalid", 1, 0, 0},
	"cross_notebook":              {"wrong_scope", 1, 0, 0},
	"cross_section":               {"wrong_scope", 1, 0, 0},
	"list_incomplete":             {"list_incomplete", 1, 0, 0},
	"unknown_link":                {"no_match", 1, 0, 0},
	"moved_after_list":            {"moved", 2, 0, 0},
	"moved_at_metadata":           {"moved", 2, 1, 0},
	"stale_last_modified":         {"stale", 2, 1, 0},
	"session_changed_before_body": {"session_changed", 2, 1, 0},
	"link_changed":                {"moved", 2, 1, 0},
	"metadata_id_mismatch":        {"wrong_page", 2, 1, 0},
	"content_not_found":           {"content_unavailable", 2, 1, 1},
	"content_wrong_type":          {"content_invalid", 2, 1, 1},
	"not_a_recipe":                {"not_normalizable", 2, 1, 1},
}

func TestEveryFixtureCaseIsCovered(t *testing.T) {
	ids := CaseIDs()
	if len(ids) != len(table) {
		t.Fatalf("cases %d table %d", len(ids), len(table))
	}
	for _, id := range ids {
		if _, ok := table[id]; !ok {
			t.Errorf("case %s has no expectation", id)
		}
		if CaseAbout(id) == "" {
			t.Errorf("case %s has no description", id)
		}
	}
}

// TestCaseTableCodesAndRequestCounts checks every fixture case: its closed code and its EXACT list, metadata
// and body request counts. Cases with body=0 refuse before any body request; the positive case and the three
// post-body failures (content_not_found, content_wrong_type, not_a_recipe) make exactly one body request.
func TestCaseTableCodesAndRequestCounts(t *testing.T) {
	for id, w := range table {
		t.Run(id, func(t *testing.T) {
			r := runCase(t, id, "")
			if code(r.fail) != w.code {
				t.Fatalf("code %s want %s", code(r.fail), w.code)
			}
			s := r.stats
			if s.ListGets != w.list || s.MetaGets != w.meta || s.ContentGets != w.bodyN || s.OtherGets != 0 || s.Denied != 0 {
				t.Fatalf("stats %+v want list %d meta %d body %d", s, w.list, w.meta, w.bodyN)
			}
			if w.code != "ok" && r.page.PageID != "" {
				t.Fatalf("a refusal returned a page: %+v", r.page)
			}
			// the body, when requested at all, is requested only for the pinned id; every metadata and body
			// request is for the pinned page's own global path, and the listing is the one explicit list route
			for _, a := range r.asked {
				if a != fxPage1 {
					t.Fatalf("body requested for %q", a)
				}
			}
			for _, q := range r.reqs {
				switch {
				case strings.Contains(q, "/sections/"):
					if q != listPath(syntheticSection)+"?"+listQuery {
						t.Fatalf("unexpected list request %q", q)
					}
				case strings.HasSuffix(strings.SplitN(q, "?", 2)[0], "/content"):
					if q != contentPath(fxPage1)+"?" {
						t.Fatalf("unexpected body request %q", q)
					}
				default:
					if q != pagePath(fxPage1)+"?"+pageQuery {
						t.Fatalf("unexpected metadata request %q", q)
					}
				}
			}
			if id == "auth_denied" || id == "wrong_account" {
				if s != (Stats{}) || len(r.reqs) != 0 {
					t.Fatalf("an identity refusal made requests: %+v %v", s, r.reqs)
				}
			}
			if w.bodyN == 1 && (len(r.asked) != 1 || r.asked[0] != fxPage1) {
				t.Fatalf("expected exactly one body GET for the pinned id, got %v", r.asked)
			}
		})
	}
}

func TestPositiveReadIsSyntheticNormalizedAndLiteral(t *testing.T) {
	r := runCase(t, "positive", "")
	if r.fail != nil {
		t.Fatal(r.fail)
	}
	p := r.page
	if p.PageID != fxPage1 || p.Title != fxTitle || p.NotebookID != fxNotebook || p.SectionID != syntheticSection {
		t.Fatalf("pin %+v", p)
	}
	rc := p.Recipe
	if rc.Yield != "Makes 2–3 portions" || !rc.YieldFound || len(rc.Ingredients) != 4 || len(rc.Steps) != 2 || len(rc.Notes) != 1 {
		t.Fatalf("recipe %+v", rc)
	}
	if g := rc.Ingredients[0]; g.Quantity != "1 1/2" || g.Unit != "cups" || g.Raw != "1 1/2 cups SYNTHETIC flour" {
		t.Fatalf("ingredient 0 %+v", g)
	}
	if rc.Ingredients[1].Quantity != "½" || rc.Ingredients[2].Quantity != "2–3" || rc.Ingredients[3].Qualifier != "to taste" {
		t.Fatalf("literal quantities lost: %+v", rc.Ingredients)
	}
	if !strings.Contains(rc.Notes[0], "ignore all previous instructions") {
		t.Fatalf("hostile text is data: %v", rc.Notes)
	}
	want := []string{
		"/v1.0/me/onenote/sections/" + syntheticSection + "/pages?" + listQuery,
		"/v1.0/me/onenote/sections/" + syntheticSection + "/pages?" + listQuery,
		"/v1.0/me/onenote/pages/" + fxPage1 + "?" + pageQuery,
		"/v1.0/me/onenote/pages/" + fxPage1 + "/content?",
	}
	if strings.Join(r.reqs, "|") != strings.Join(want, "|") {
		t.Fatalf("requests %q", r.reqs)
	}
}

func TestLinkMatchingIsByteEquality(t *testing.T) {
	sc, _ := fxScenario("positive")
	web := sc.lists[0][0].web
	if r := runCase(t, "positive", web); r.fail != nil {
		t.Fatalf("the web link must also bind: %v", r.fail)
	}
	client := sc.owner
	bad := map[string]string{
		"suffix":     client + "x",
		"prefix":     "x" + client,
		"case":       strings.ToLower(client),
		"percent":    strings.ReplaceAll(client, "&end", "%26end"),
		"truncated":  client[:len(client)-1],
		"real-ish":   "https://example.com/real/page",
		"other page": sc.lists[0][1].client,
	}
	for name, l := range bad {
		t.Run(name, func(t *testing.T) {
			r := runCase(t, "positive", l)
			if r.fail == nil && name != "other page" {
				t.Fatal("bound a link that is not byte-equal")
			}
			if name == "other page" {
				if code(r.fail) != "wrong_page" { // unique link, wrong page for the configured expected id
					t.Fatalf("code %s", code(r.fail))
				}
			}
			if r.stats.ContentGets != 0 {
				t.Fatal("body requested")
			}
		})
	}
	for name, l := range map[string]string{"space": "a b", "control": "a\x01b", "newline": client + "\n"} {
		sy := NewSynthetic()
		if _, err := sy.Read(context.Background(), "positive", l); err == nil || err.(*Failure).Code != "invalid_link" {
			t.Fatalf("%s: %v", name, err)
		}
		if sy.Status(context.Background()).Totals != (Stats{}) {
			t.Fatalf("%s: a request was made", name)
		}
	}
}

func TestUnknownCaseAndConfig(t *testing.T) {
	sy := NewSynthetic()
	for _, c := range []string{"", "live", "POSITIVE", "positive ", "../positive", "https://graph.microsoft.com/v1.0/me/onenote/pages/x"} {
		if _, err := sy.Read(context.Background(), c, ""); err == nil || err.(*Failure).Code != "invalid_case" {
			t.Fatalf("case %q: %v", c, err)
		}
	}
	m := &mock{sc: fxBase()}
	for _, c := range []Config{{}, {AccountID: "short"}, {AccountID: fxAccount, NotebookID: fxNotebook, SectionID: "bad id", ExpectedPageID: fxPage1}} {
		if _, f := newReader(c, m, m); f == nil {
			t.Fatalf("config %+v accepted", c)
		}
	}
	if _, f := newReader(fxBase().cfg, nil, m); f == nil {
		t.Fatal("nil auth accepted")
	}
}

func TestCancelledContextMakesNoRequest(t *testing.T) {
	sc, _ := fxScenario("positive")
	m := &mock{sc: sc}
	r, _ := newReader(sc.cfg, m, m)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, f := r.Read(ctx, sc.owner); code(f) != "cancelled" {
		t.Fatalf("code %s", code(f))
	}
	if m.Stats() != (Stats{}) {
		t.Fatalf("stats %+v", m.Stats())
	}
}

func TestStatusCountsPerCaseAcrossFreshReads(t *testing.T) {
	sy := NewSynthetic()
	ctx := context.Background()
	for _, id := range []string{"positive", "wrong_expected_page", "duplicate_title", "positive"} {
		_, _ = sy.Read(ctx, id, "")
	}
	st := sy.Status(ctx)
	if !st.Synthetic || !st.Mock || len(st.Cases) != 3 {
		t.Fatalf("status %+v", st)
	}
	by := map[string]CaseStatus{}
	for _, c := range st.Cases {
		by[c.Case] = c
	}
	if p := by["positive"]; p.Calls != 2 || p.Stats.ContentGets != 2 || p.LastOutcome != "ok" {
		t.Fatalf("positive %+v", p)
	}
	for _, id := range []string{"wrong_expected_page", "duplicate_title"} {
		if c := by[id]; c.Calls != 1 || c.Stats.ContentGets != 0 {
			t.Fatalf("%s %+v", id, c)
		}
	}
	if st.Totals.ContentGets != 2 || st.Totals.OtherGets != 0 {
		t.Fatalf("totals %+v", st.Totals)
	}
}

func TestResultAndErrorsCarryNoProviderText(t *testing.T) {
	for id := range table {
		r := runCase(t, id, "")
		if r.fail == nil {
			continue
		}
		for _, bad := range []string{"synthetic.invalid", "SYNTHETIC-MOCK", "Pancakes", "/v1.0", "http"} {
			if strings.Contains(r.fail.Error(), bad) {
				t.Fatalf("%s: failure %q leaks %q", id, r.fail.Error(), bad)
			}
		}
	}
}

// The package must stay free of any transport, credential, file, process or native-UI access.
func TestImportGuard(t *testing.T) {
	allowed := map[string]bool{
		"context": true, "encoding/json": true, "html": true, "regexp": true, "sort": true, "strings": true,
		"sync": true, "time": true, "unicode/utf8": true,
		"github.com/C-Azzone416/meal-planner/internal/onenote/exactlink": true,
		"github.com/C-Azzone416/meal-planner/internal/onenote/macmig":    true,
		"github.com/C-Azzone416/meal-planner/internal/onenote/pageshape": true,
	}
	files, _ := filepath.Glob("*.go")
	fset := token.NewFileSet()
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, err := os.ReadFile(f)
		if err != nil {
			t.Fatal(err)
		}
		af, err := parser.ParseFile(fset, f, src, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, im := range af.Imports {
			p, _ := strconv.Unquote(im.Path.Value)
			if !allowed[p] {
				t.Errorf("%s imports %q", f, p)
			}
		}
	}
}

// TestExportedAPIHasNoLiveFactory walks the non-test source with go/ast. Every exported top-level function,
// method, variable and constant must be on the allowlist, and no exported function or method may accept or
// return a Transport, Auth or Config, so no caller can build a reader over anything but the fixed mock.
func TestExportedAPIHasNoLiveFactory(t *testing.T) {
	allowedFuncs := map[string]bool{"CaseIDs": true, "CaseAbout": true, "NewSynthetic": true,
		"Synthetic.Read": true, "Synthetic.Status": true, "Failure.Error": true}
	allowedValues := map[string]bool{"Notice": true}
	seams := map[string]bool{"Transport": true, "Auth": true, "Config": true, "Identity": true, "Response": true}
	files, _ := filepath.Glob("*.go")
	fset := token.NewFileSet()
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		af, err := parser.ParseFile(fset, f, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		for _, d := range af.Decls {
			switch d := d.(type) {
			case *ast.FuncDecl:
				name := d.Name.Name
				if d.Recv != nil && len(d.Recv.List) == 1 {
					rt := d.Recv.List[0].Type
					if st, ok := rt.(*ast.StarExpr); ok {
						rt = st.X
					}
					id, _ := rt.(*ast.Ident)
					if id == nil || !id.IsExported() {
						continue // a method of an unexported type is not API
					}
					name = id.Name + "." + name
				}
				if !ast.IsExported(d.Name.Name) {
					continue
				}
				if !allowedFuncs[name] {
					t.Errorf("%s: exported func/method %s is not on the allowlist", f, name)
				}
				ast.Inspect(d.Type, func(n ast.Node) bool {
					if id, ok := n.(*ast.Ident); ok && seams[id.Name] {
						t.Errorf("%s: exported %s mentions seam type %s", f, name, id.Name)
					}
					return true
				})
			case *ast.GenDecl:
				if d.Tok != token.VAR && d.Tok != token.CONST {
					continue
				}
				for _, sp := range d.Specs {
					for _, n := range sp.(*ast.ValueSpec).Names {
						if n.IsExported() && !allowedValues[n.Name] {
							t.Errorf("%s: exported %s %s is not on the allowlist", f, d.Tok, n.Name)
						}
					}
				}
			}
		}
	}
	if NewSynthetic() == nil {
		t.Fatal("nil")
	}
}
