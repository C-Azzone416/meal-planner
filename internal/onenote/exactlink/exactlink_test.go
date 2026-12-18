package exactlink

import (
	"context"
	"errors"
	"go/build"
	"reflect"
	"strings"
	"testing"
)

// MODEL ONLY. The listings below are a synthetic model of what Graph documents (page id, parentSection id,
// links.oneNoteClientUrl.href, links.oneNoteWebUrl.href). They are not Microsoft evidence, and nothing here
// shows that OneNote for Mac's Copy Link to Page output equals either server link.
const (
	secA = "sec-A"
	secB = "sec-B"
	// Two pages share one title in the model; titles are not even a field, so only links can distinguish them.
	idP1, idP2 = "0-P1!1-AAA", "0-P2!1-BBB"
	cl1        = "onenote:https://example.invalid/nb/Sec.one#T&section-id={s}&page-id={p1}&end"
	cl2        = "onenote:https://example.invalid/nb/Sec.one#T&section-id={s}&page-id={p2}&end"
	wl1        = "https://example.invalid/web?p=1"
	wl2        = "https://example.invalid/web?p=2"
)

func base() Listing {
	return Listing{Complete: true, Entries: []Entry{
		{ID: idP1, SectionID: secA, ClientURL: cl1, WebURL: wl1},
		{ID: idP2, SectionID: secA, ClientURL: cl2, WebURL: wl2},
	}}
}

type fakeLister struct {
	seq   []Listing // returned in order; the last repeats
	calls int
	err   error
}

func (f *fakeLister) List(context.Context) (Listing, error) {
	i := f.calls
	f.calls++
	if f.err != nil {
		return Listing{}, f.err
	}
	if i >= len(f.seq) {
		i = len(f.seq) - 1
	}
	return f.seq[i], nil
}

type fakeReader struct {
	calls []string
	reply func(id string) Content
	err   error
}

func (f *fakeReader) Read(_ context.Context, id string) (Content, error) {
	f.calls = append(f.calls, id)
	if f.err != nil {
		return Content{}, f.err
	}
	if f.reply != nil {
		return f.reply(id), nil
	}
	return Content{ID: id, SectionID: secA, Body: "body-of-" + id}, nil
}

func TestResolveExactPositiveByClientAndWebLink(t *testing.T) {
	for _, tc := range []struct{ link, want string }{{cl1, idP1}, {wl1, idP1}, {cl2, idP2}, {wl2, idP2}} {
		m, err := Resolve(tc.link, secA, base())
		if err != nil || m.ID != tc.want || m.SectionID != secA {
			t.Fatalf("%q: %+v %v", tc.link, m, err)
		}
	}
}

func TestResolveNearMissIsNoMatchNeverNormalized(t *testing.T) {
	for name, link := range map[string]string{
		"case":       strings.ToUpper(cl1),
		"trailing /": wl1 + "/",
		"percent":    strings.ReplaceAll(wl1, "?", "%3F"),
		"no &end":    strings.TrimSuffix(cl1, "&end"),
		"prefix":     wl1[:len(wl1)-1],
		"suffix":     wl1 + "0",
		"braces":     strings.ReplaceAll(cl1, "{", "%7B"),
	} {
		if _, err := Resolve(link, secA, base()); err == nil || err.Code != "no_match" {
			t.Fatalf("%s: %v", name, err)
		}
	}
}

func TestResolveRejectsUncleanOwnerLinkWithoutTrimming(t *testing.T) {
	for name, link := range map[string]string{
		"empty": "", "leading space": " " + wl1, "trailing space": wl1 + " ", "trailing newline": wl1 + "\n", "tab": "a\tb", "nul": "a\x00b",
		"bom": "\ufeff" + wl1, "bad utf8": "\xff\xfe", "huge": strings.Repeat("a", MaxLinkBytes+1), "del": "a\x7fb",
	} {
		if _, err := Resolve(link, secA, base()); err == nil || err.Code != "invalid_link" {
			t.Fatalf("%s: %v", name, err)
		}
	}
	if _, err := Resolve(wl1, "", base()); err == nil || err.Code != "invalid_link" {
		t.Fatalf("empty scope: %v", err)
	}
}

func TestResolveAmbiguityAndListingShapeRefusals(t *testing.T) {
	dupLink := base()
	dupLink.Entries[1].WebURL = wl1 // two pages carry the same link
	crossed := base()
	crossed.Entries[1].ClientURL = wl1 // one page's client link equals another page's web link
	otherSec := base()
	otherSec.Entries = append(otherSec.Entries, Entry{ID: "0-P3!1-CCC", SectionID: secB, WebURL: wl1})
	dupID := base()
	dupID.Entries[1].ID = idP1
	emptyID := base()
	emptyID.Entries[0].ID = ""
	noSec := base()
	noSec.Entries[0].SectionID = ""
	incomplete := base()
	incomplete.Complete = false
	tooMany := Listing{Complete: true}
	for i := 0; i <= MaxEntries; i++ {
		tooMany.Entries = append(tooMany.Entries, Entry{ID: strings.Repeat("x", 3) + string(rune('A'+i%26)) + strings.Repeat("y", i), SectionID: secA})
	}
	for name, tc := range map[string]struct {
		l    Listing
		link string
		code string
	}{
		"duplicate link":             {dupLink, wl1, "ambiguous_match"},
		"client equals other's web":  {crossed, wl1, "ambiguous_match"},
		"same link in other section": {otherSec, wl1, "ambiguous_match"},
		"duplicate id":               {dupID, wl1, "list_invalid"},
		"empty id":                   {emptyID, wl1, "list_invalid"},
		"empty section":              {noSec, wl1, "list_invalid"},
		"incomplete":                 {incomplete, wl1, "list_incomplete"},
		"empty":                      {Listing{Complete: true}, wl1, "list_incomplete"},
		"over cap":                   {tooMany, wl1, "list_invalid"},
	} {
		if _, err := Resolve(tc.link, secA, tc.l); err == nil || err.Code != tc.code {
			t.Fatalf("%s: %v want %s", name, err, tc.code)
		}
	}
}

func TestResolveWrongParentSectionIsRefusedBeforeAnyRead(t *testing.T) {
	l := base()
	l.Entries[0].SectionID = secB
	if _, err := Resolve(cl1, secA, l); err == nil || err.Code != "wrong_scope" {
		t.Fatalf("%v", err)
	}
	r := &fakeReader{}
	if body, err := Read(context.Background(), cl1, secA, &fakeLister{seq: []Listing{l}}, r); err == nil || err.Code != "wrong_scope" || body != "" || len(r.calls) != 0 {
		t.Fatalf("body=%q err=%v reads=%v", body, err, r.calls)
	}
}

func TestReadPositiveReadsOnlyTheBoundIDAndRelistsOnce(t *testing.T) {
	lister := &fakeLister{seq: []Listing{base()}}
	r := &fakeReader{}
	body, err := Read(context.Background(), cl2, secA, lister, r)
	if err != nil || body != "body-of-"+idP2 || len(r.calls) != 1 || r.calls[0] != idP2 || lister.calls != 2 {
		t.Fatalf("body=%q err=%v reads=%v lists=%d", body, err, r.calls, lister.calls)
	}
}

func TestReadRefusalsReturnNoValue(t *testing.T) {
	moved := base()
	moved.Entries[0].SectionID = secB // the page moved between the two listings
	relinked := base()
	relinked.Entries[0].WebURL, relinked.Entries[1].WebURL = wl2, wl1 // links swapped between pages
	gone := base()
	gone.Entries = gone.Entries[1:]
	boom := errors.New("secret provider text")
	for name, tc := range map[string]struct {
		seq   []Listing
		link  string
		reply func(string) Content
		rerr  error
		lerr  error
		code  string
		reads int
	}{
		"no match, nothing read":      {seq: []Listing{base()}, link: wl1 + "x", code: "no_match", reads: 0},
		"page moved to other section": {seq: []Listing{base(), moved}, link: wl1, code: "moved", reads: 1},
		"link re-pointed":             {seq: []Listing{base(), relinked}, link: wl1, code: "moved", reads: 1},
		"page vanished":               {seq: []Listing{base(), gone}, link: wl1, code: "moved", reads: 1},
		"content for another id":      {seq: []Listing{base()}, link: wl1, reply: func(string) Content { return Content{ID: idP2, SectionID: secA, Body: "FOREIGN"} }, code: "wrong_page", reads: 1},
		"content from foreign parent": {seq: []Listing{base()}, link: wl1, reply: func(id string) Content { return Content{ID: id, SectionID: secB, Body: "FOREIGN"} }, code: "wrong_page", reads: 1},
		"reader error":                {seq: []Listing{base()}, link: wl1, rerr: boom, code: "provider_unavailable", reads: 1},
		"lister error":                {seq: []Listing{base()}, link: wl1, lerr: boom, code: "provider_unavailable", reads: 0},
	} {
		r := &fakeReader{reply: tc.reply, err: tc.rerr}
		body, err := Read(context.Background(), tc.link, secA, &fakeLister{seq: tc.seq, err: tc.lerr}, r)
		if err == nil || err.Code != tc.code || body != "" || len(r.calls) != tc.reads {
			t.Fatalf("%s: body=%q err=%v reads=%v", name, body, err, r.calls)
		}
		if strings.Contains(err.Error(), "secret") {
			t.Fatalf("%s: provider text leaked: %v", name, err)
		}
	}
}

func TestReadCancelledAndNilSeams(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r := &fakeReader{}
	if body, err := Read(ctx, wl1, secA, &fakeLister{seq: []Listing{base()}}, r); err == nil || err.Code != "cancelled" || body != "" || len(r.calls) != 0 {
		t.Fatalf("%q %v %v", body, err, r.calls)
	}
	if _, err := Read(context.Background(), wl1, secA, nil, r); err == nil || err.Code != "provider_unavailable" {
		t.Fatalf("%v", err)
	}
}

// The package must stay a pure resolver: stdlib only (no transport, auth, file, Keychain or AX package) and
// no title field on Entry.
func TestPackageIsStdlibOnlyAndTitleFree(t *testing.T) {
	pkg, err := build.ImportDir(".", 0)
	if err != nil {
		t.Fatal(err)
	}
	for _, imp := range append(pkg.Imports, pkg.TestImports...) {
		if strings.Contains(imp, ".") {
			t.Fatalf("non-stdlib import %q", imp)
		}
		switch imp {
		case "net/http", "net", "os", "os/exec", "io/ioutil", "crypto/tls":
			t.Fatalf("forbidden import %q", imp)
		}
	}
	rt := reflect.TypeOf(Entry{})
	var names []string
	for i := 0; i < rt.NumField(); i++ {
		names = append(names, rt.Field(i).Name)
	}
	if strings.Join(names, ",") != "ID,SectionID,ClientURL,WebURL" {
		t.Fatalf("Entry fields changed (a title/index field would reopen heuristic matching): %v", names)
	}
}
