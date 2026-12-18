// Package exactlink is a PURE, SYNTHETIC research resolver: it binds an owner-provided OneNote page link
// to a server-returned REST page id by BYTE EQUALITY with the links the server itself returned for that
// page (Graph pageLinks.oneNoteClientUrl.href / oneNoteWebUrl.href), and only then reads that id.
//
// What it is not. It has no transport, no auth, no HTTP client, no file, Keychain or Accessibility access
// (stdlib only; see the import guard test). Resolve is used by the SYNTHETIC mock tool
// (internal/onenote/mockread, opt-in --onenote-mock) and nowhere else; Read, Lister and Reader are still
// caller-supplied seams that only tests supply, and no real transport constructs any of this. Those fakes and
// the mock are a model, not Microsoft evidence.
//
// What it refuses to do, by design: no GUID/URL parsing, no percent-decoding, no case folding, no trimming,
// no title/index/position matching (an Entry has no title field), no normalization of either side. If the
// owner's link differs from the server's link by even one byte there is no match and nothing is read.
//
// Documented basis (official, fetched 2026-12-16): the Graph page resource documents id as the page's unique
// identifier and links.oneNoteClientUrl / oneNoteWebUrl as links that open THAT page; section/page list
// responses carry both; delegated personal Notes.Read. NOT documented: that OneNote for Mac's Copy Link to
// Page output is byte-identical to either server link; content-to-parent atomicity. Both stay unverified;
// the first fails closed (no match), the second is bounded only by the before/after check below.
package exactlink

import (
	"context"
	"strings"
	"unicode/utf8"
)

const (
	MaxLinkBytes = 2048
	MaxIDBytes   = 256
	MaxEntries   = 100
)

// Entry is one server-listed page. ID is opaque. SectionID is the server-reported parent section. The links
// are the server's own link strings, compared byte for byte and never interpreted.
type Entry struct {
	ID, SectionID     string
	ClientURL, WebURL string
}

// Listing is one bounded server listing. Complete must be true: the provider attests that Entries is the
// whole scope, so absence of a match is meaningful and a second page cannot hold a duplicate link.
type Listing struct {
	Entries  []Entry
	Complete bool
}

// Lister returns a fresh listing on every call.
type Lister interface {
	List(ctx context.Context) (Listing, error)
}

// Content is what the reader returns for one id. ID and SectionID are what the SERVER reported for the page
// whose content this is; they are checked against the bound listing entry before the body is returned.
type Content struct {
	ID, SectionID string
	Body          string
}

// Reader reads one page by REST id.
type Reader interface {
	Read(ctx context.Context, id string) (Content, error)
}

// Error is a closed-code refusal. Nothing from provider errors or links is retained.
type Error struct{ Code string }

func (e *Error) Error() string { return e.Code }

func fail(code string) *Error { return &Error{Code: code} }

// Match is the one entry a link bound to.
type Match struct{ ID, SectionID string }

func validLink(s string) bool {
	if s == "" || len(s) > MaxLinkBytes || !utf8.ValidString(s) {
		return false
	}
	for _, r := range s {
		if r < 0x20 || r == 0x7f || r == ' ' || r == 0xfeff {
			return false // no whitespace or control characters; the link is never trimmed or cleaned
		}
	}
	return true
}

func validOpaque(s string) bool {
	return s != "" && len(s) <= MaxIDBytes && utf8.ValidString(s) && !strings.ContainsAny(s, "\x00")
}

// Resolve binds owner to exactly one entry by byte equality with ClientURL or WebURL.
//
// want is the exact parent-section id the caller is scoped to; a link that matches a page whose server-reported
// parent is any other section is refused (wrong_scope) before anything is read. Ambiguity is judged over ALL
// listed entries first, so a duplicate link in another section is ambiguous, not silently ignored.
func Resolve(owner, want string, l Listing) (Match, *Error) {
	if !validLink(owner) || !validOpaque(want) {
		return Match{}, fail("invalid_link")
	}
	if !l.Complete || len(l.Entries) == 0 {
		return Match{}, fail("list_incomplete")
	}
	if len(l.Entries) > MaxEntries {
		return Match{}, fail("list_invalid")
	}
	seen := map[string]bool{}
	var hit []Entry
	for _, e := range l.Entries {
		if !validOpaque(e.ID) || !validOpaque(e.SectionID) || seen[e.ID] {
			return Match{}, fail("list_invalid")
		}
		seen[e.ID] = true
		if e.ClientURL == owner || e.WebURL == owner {
			hit = append(hit, e)
		}
	}
	switch len(hit) {
	case 0:
		return Match{}, fail("no_match")
	case 1:
		if hit[0].SectionID != want {
			return Match{}, fail("wrong_scope")
		}
		return Match{ID: hit[0].ID, SectionID: hit[0].SectionID}, nil
	}
	return Match{}, fail("ambiguous_match")
}

// Read lists, binds the link, reads the bound id, lists again and requires the same binding, and only then
// returns the body. Every failure returns an empty body. The reader is never called unless exactly one entry
// matched, and the body is never returned unless the server's own id and section for the content equal the
// bound entry's. The second listing detects an OBSERVED move or re-link between the reads; it is not atomic.
func Read(ctx context.Context, owner, want string, l Lister, r Reader) (string, *Error) {
	if l == nil || r == nil {
		return "", fail("provider_unavailable")
	}
	first, err := l.List(ctx)
	if e := listFail(ctx, err); e != nil {
		return "", e
	}
	m, e := Resolve(owner, want, first)
	if e != nil {
		return "", e
	}
	c, err := r.Read(ctx, m.ID)
	if e := listFail(ctx, err); e != nil {
		return "", e
	}
	if c.ID != m.ID || c.SectionID != m.SectionID {
		return "", fail("wrong_page")
	}
	second, err := l.List(ctx)
	if e := listFail(ctx, err); e != nil {
		return "", e
	}
	m2, e := Resolve(owner, want, second)
	if e != nil {
		return "", fail("moved")
	}
	if m2 != m {
		return "", fail("moved")
	}
	return c.Body, nil
}

func listFail(ctx context.Context, err error) *Error {
	if ctx.Err() != nil {
		return fail("cancelled")
	}
	if err != nil {
		return fail("provider_unavailable")
	}
	return nil
}
