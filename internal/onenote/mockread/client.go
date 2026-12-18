package mockread

import (
	"context"
	"html"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/C-Azzone416/meal-planner/internal/onenote/exactlink"
	"github.com/C-Azzone416/meal-planner/internal/onenote/macmig"
	"github.com/C-Azzone416/meal-planner/internal/onenote/pageshape"
)

// Config is the non-secret binding of one reader: the shared notebook and section the read is scoped to, the
// auth account fixture, and the REST page id the owner expects the exact link to resolve to.
type Config struct {
	AccountID, NotebookID, SectionID, ExpectedPageID string
}

func (c Config) valid() bool {
	return validID(c.NotebookID) && validID(c.SectionID) && validID(c.ExpectedPageID) && validID(c.AccountID)
}

// Failure is a closed-code refusal. It never carries provider text, a link, an id or a body.
type Failure struct{ Code string }

func (f *Failure) Error() string { return f.Code }

func fail(code string) *Failure { return &Failure{Code: code} }

// IngredientOut, RecipeOut and Page are the normalized, SYNTHETIC result. Quantities, units and the yield line
// are the literal text of the page, never converted.
type IngredientOut struct {
	Raw       string `json:"raw"`
	Quantity  string `json:"quantity"`
	Unit      string `json:"unit"`
	Item      string `json:"item"`
	Qualifier string `json:"qualifier"`
}

type RecipeOut struct {
	Title       string          `json:"title"`
	Yield       string          `json:"yield"`
	YieldFound  bool            `json:"yield_found"`
	Ingredients []IngredientOut `json:"ingredients"`
	Steps       []string        `json:"steps"`
	Notes       []string        `json:"notes"`
}

// Page is what a successful read returns: the pinned identity and the normalized recipe.
type Page struct {
	PageID       string    `json:"page_id"`
	Title        string    `json:"title"`
	LastModified string    `json:"last_modified"`
	NotebookID   string    `json:"notebook_id"`
	SectionID    string    `json:"section_id"`
	Recipe       RecipeOut `json:"recipe"`
}

// entry is one page's metadata as the (mock) server returned it. Links are compared byte for byte, never parsed.
type entry struct {
	id, title, modified, notebook, section, clientURL, webURL string
}

// pin is the immutable selection a read is bound to. It is a value; nothing mutates it after bind.
type pin struct {
	entry
	owner, account, session string
}

func goodText(s *string, max int) (string, bool) {
	if s == nil || *s == "" || len(*s) > max || !utf8.ValidString(*s) {
		return "", false
	}
	return *s, true
}

// toEntry requires every field this flow uses. A missing or empty field refuses the whole response.
// The wire shape comes from the shared transport-free pageshape package; the requirement that EVERY field,
// both links and both parents be present is this caller's own (stricter) policy.
func toEntry(w pageshape.Page) (entry, bool) {
	var e entry
	var ok bool
	if w.ID == nil || w.Title == nil || w.Modified == nil || w.ParentNotebook == nil || w.ParentSection == nil {
		return e, false
	}
	client, web := w.LinkHrefs()
	if e.id, ok = goodText(w.ID, maxPageIDLen); !ok || !validID(e.id) {
		return e, false
	}
	if e.title, ok = goodText(w.Title, maxFieldBytes); !ok {
		return e, false
	}
	if e.modified, ok = goodText(w.Modified, 64); !ok {
		return e, false
	}
	if _, err := time.Parse(time.RFC3339Nano, e.modified); err != nil {
		return e, false
	}
	if e.notebook, ok = goodText(w.ParentNotebook.ID, maxPageIDLen); !ok {
		return e, false
	}
	if e.section, ok = goodText(w.ParentSection.ID, maxPageIDLen); !ok {
		return e, false
	}
	if e.clientURL, ok = goodText(client, exactlink.MaxLinkBytes); !ok {
		return e, false
	}
	if e.webURL, ok = goodText(web, exactlink.MaxLinkBytes); !ok {
		return e, false
	}
	return e, true
}

// reader is the pinned exact-page read flow over a Transport. It is not exported: the only production path is
// NewSynthetic, and there is no zero value to misuse.
type reader struct {
	cfg  Config
	auth Auth
	tr   Transport
}

func newReader(cfg Config, auth Auth, tr Transport) (*reader, *Failure) {
	if !cfg.valid() || auth == nil || tr == nil {
		return nil, fail("invalid_config")
	}
	return &reader{cfg: cfg, auth: auth, tr: tr}, nil
}

func ctxFail(ctx context.Context) *Failure {
	if ctx.Err() != nil {
		return fail("cancelled")
	}
	return nil
}

func (r *reader) identity(ctx context.Context) (Identity, *Failure) {
	id, err := r.auth.Identity(ctx)
	if f := ctxFail(ctx); f != nil {
		return Identity{}, f
	}
	if err != nil || id.Account == "" || id.Session == "" {
		return Identity{}, fail("auth_denied")
	}
	if id.Account != r.cfg.AccountID {
		return Identity{}, fail("wrong_account")
	}
	return id, nil
}

func (r *reader) get(ctx context.Context, id Identity, path, query string, limit int) (Response, *Failure) {
	if f := ctxFail(ctx); f != nil {
		return Response{}, f // already cancelled: no request is made
	}
	resp, err := r.tr.Get(ctx, id, path, query)
	if f := ctxFail(ctx); f != nil {
		return Response{}, f
	}
	if err != nil {
		return Response{}, fail("provider_unavailable")
	}
	if len(resp.Body) > limit {
		return Response{}, fail("too_large")
	}
	return resp, nil
}

func statusFail(status int) *Failure {
	switch status {
	case 401, 403:
		return fail("auth_denied")
	case 404:
		return fail("not_found")
	}
	return fail("provider_unavailable")
}

// list reads and validates one bounded, complete listing of the configured section. Every entry must be
// complete and belong to the configured notebook and section.
func (r *reader) list(ctx context.Context, id Identity) ([]entry, *Failure) {
	resp, f := r.get(ctx, id, listPath(r.cfg.SectionID), listQuery, maxListBytes)
	if f != nil {
		return nil, f
	}
	if resp.Status != 200 {
		return nil, statusFail(resp.Status)
	}
	if resp.ContentType != jsonType {
		return nil, fail("list_invalid")
	}
	pages, nextLink, err := pageshape.DecodeList(resp.Body, exactlink.MaxEntries)
	if err != nil {
		return nil, fail("list_invalid")
	}
	if nextLink != "" || len(pages) == 0 {
		return nil, fail("list_incomplete") // a continuation is never followed: the scope is not complete
	}
	if !pageshape.IDsValid(pages) {
		return nil, fail("list_invalid")
	}
	out := make([]entry, 0, len(pages))
	for _, p := range pages {
		e, ok := toEntry(p)
		if !ok {
			return nil, fail("list_invalid")
		}
		if !p.InScope(r.cfg.NotebookID, r.cfg.SectionID) {
			return nil, fail("wrong_scope")
		}
		out = append(out, e)
	}
	return out, nil
}

// bind resolves owner against ONE listing by byte equality (exactlink.Resolve) and applies the scope, title and
// expected-page checks. It reads nothing else.
func (r *reader) bind(owner string, es []entry, id Identity) (pin, *Failure) {
	l := exactlink.Listing{Complete: true}
	for _, e := range es {
		l.Entries = append(l.Entries, exactlink.Entry{ID: e.id, SectionID: e.section, ClientURL: e.clientURL, WebURL: e.webURL})
	}
	m, ex := exactlink.Resolve(owner, r.cfg.SectionID, l)
	if ex != nil {
		return pin{}, fail(ex.Code)
	}
	var hit entry
	titles := 0
	for _, e := range es {
		if e.id == m.ID {
			hit = e
		}
	}
	for _, e := range es {
		if e.title == hit.title {
			titles++
		}
	}
	if titles != 1 {
		return pin{}, fail("duplicate_title") // exact link or not, an ambiguous title is refused
	}
	if hit.id != r.cfg.ExpectedPageID {
		return pin{}, fail("wrong_page")
	}
	return pin{entry: hit, owner: owner, account: id.Account, session: id.Session}, nil
}

// differs classifies how a fresh entry departs from the pin. moved: identity, parents or links. stale: title or
// modified.
func (p pin) differs(e entry) *Failure {
	if e.id != p.id {
		return fail("wrong_page")
	}
	if e.notebook != p.notebook || e.section != p.section || e.clientURL != p.clientURL || e.webURL != p.webURL ||
		(e.clientURL != p.owner && e.webURL != p.owner) {
		return fail("moved")
	}
	if e.title != p.title || e.modified != p.modified {
		return fail("stale")
	}
	return nil
}

// meta reads fresh metadata for exactly the pinned page.
func (r *reader) meta(ctx context.Context, id Identity, p pin) (entry, *Failure) {
	resp, f := r.get(ctx, id, pagePath(p.id), pageQuery, maxListBytes)
	if f != nil {
		return entry{}, f
	}
	switch {
	case resp.Status == 404:
		return entry{}, fail("moved")
	case resp.Status != 200:
		return entry{}, statusFail(resp.Status)
	case resp.ContentType != jsonType:
		return entry{}, fail("metadata_invalid")
	}
	w, err := pageshape.DecodePage(resp.Body)
	if err != nil {
		return entry{}, fail("metadata_invalid")
	}
	e, ok := toEntry(w)
	if !ok {
		return entry{}, fail("metadata_invalid")
	}
	return e, nil
}

// Read resolves, pins, re-validates and only then reads the body, by the pinned id and nothing else. Every
// failure before the body request makes no content GET.
func (r *reader) Read(ctx context.Context, owner string) (Page, *Failure) {
	id1, f := r.identity(ctx)
	if f != nil {
		return Page{}, f
	}
	es, f := r.list(ctx, id1)
	if f != nil {
		return Page{}, f
	}
	p, f := r.bind(owner, es, id1)
	if f != nil {
		return Page{}, f
	}

	// Re-validation, all of it before the body request. Any change in the observed metadata refuses.
	id2, f := r.identity(ctx)
	if f != nil {
		return Page{}, f
	}
	if id2 != id1 {
		return Page{}, fail("session_changed")
	}
	es2, f := r.list(ctx, id2)
	if f != nil {
		if f.Code == "auth_denied" || f.Code == "cancelled" || f.Code == "provider_unavailable" {
			return Page{}, f
		}
		return Page{}, fail("moved")
	}
	p2, f := r.bind(owner, es2, id2)
	if f != nil {
		return Page{}, fail("moved")
	}
	if p2 != p {
		if f := p.differs(p2.entry); f != nil {
			return Page{}, f
		}
		return Page{}, fail("moved")
	}
	fresh, f := r.meta(ctx, id2, p)
	if f != nil {
		return Page{}, f
	}
	if f := p.differs(fresh); f != nil {
		return Page{}, f
	}

	// One more identity check immediately before the body request: an auth change after the fresh metadata
	// check still stops the read before the body is requested.
	id3, f := r.identity(ctx)
	if f != nil {
		return Page{}, f
	}
	if id3 != id2 {
		return Page{}, fail("session_changed")
	}

	// The body is requested by the pinned page id only.
	resp, f := r.get(ctx, id3, contentPath(p.id), "", maxContentBytes)
	if f != nil {
		return Page{}, f
	}
	switch {
	case resp.Status == 404:
		return Page{}, fail("content_unavailable")
	case resp.Status != 200:
		return Page{}, statusFail(resp.Status)
	case resp.ContentType != htmlType:
		return Page{}, fail("content_invalid")
	}
	text, ok := htmlText(resp.Body)
	if !ok {
		return Page{}, fail("content_invalid")
	}
	rec, _, parsed := macmig.Parse(p.title, []string{text})
	if !parsed {
		return Page{}, fail("not_normalizable")
	}
	return Page{PageID: p.id, Title: p.title, LastModified: p.modified, NotebookID: p.notebook, SectionID: p.section, Recipe: recipeOut(rec)}, nil
}

func recipeOut(rec macmig.Recipe) RecipeOut {
	out := RecipeOut{Title: rec.Title, Yield: rec.Yield, YieldFound: rec.YieldFound, Steps: rec.Steps, Notes: rec.Notes,
		Ingredients: []IngredientOut{}}
	if out.Steps == nil {
		out.Steps = []string{}
	}
	if out.Notes == nil {
		out.Notes = []string{}
	}
	for _, i := range rec.Ingredients {
		out.Ingredients = append(out.Ingredients, IngredientOut{Raw: i.Raw, Quantity: i.Quantity, Unit: i.Unit, Item: i.Item, Qualifier: i.Qualifier})
	}
	return out
}

var (
	headRe  = regexp.MustCompile(`(?is)<head\b.*?</head>`)
	breakRe = regexp.MustCompile(`(?i)</(p|div|li|ul|ol|h[1-6]|tr|table)>|<br\s*/?>`)
	tagRe   = regexp.MustCompile(`(?s)<[^>]*>`)
	activeR = regexp.MustCompile(`(?i)<\s*(script|style|iframe|object|embed|img|link)\b`)
)

// htmlText turns the page body into plain text lines. Markup is dropped, never rendered, fetched or executed;
// a body with active or embedding elements is refused rather than cleaned.
//
// LIMITS: this is a converter for the two closed synthetic fixture bodies only, NOT an importer or sanitizer
// for real OneNote HTML. A ">" inside an attribute value ends the tag early and leaks text, HTML comments are
// not removed, "</td>" does not start a new line, and any <img> makes a page refuse. Nothing is rendered or
// executed, so none of this is an injection path, but real bodies would need a real, separately reviewed
// importer before this could be used on them.
func htmlText(body []byte) (string, bool) {
	if !utf8.Valid(body) || activeR.Match(body) {
		return "", false
	}
	s := headRe.ReplaceAllString(string(body), "")
	s = breakRe.ReplaceAllString(s, "\n")
	s = tagRe.ReplaceAllString(s, "")
	s = html.UnescapeString(s)
	var b strings.Builder
	for _, r := range s {
		if r == '\n' || r == '\t' || r >= 0x20 && r != 0x7f && !(r >= 0x80 && r < 0xa0) {
			b.WriteRune(r)
		}
	}
	return b.String(), true
}
