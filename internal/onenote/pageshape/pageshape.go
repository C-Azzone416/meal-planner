// Package pageshape is the TRANSPORT-FREE, read-only validation of the Graph OneNote page shapes that
// the synthetic mock reader (internal/onenote/mockread) decodes: the page id rule, the strict page list
// envelope, the page wire object, and the parent-containment check. It is a NEW shared validation library in
// this repository; no recipient or other OneNote client exists on this branch, and none reuses it yet. It is
// shared on purpose, so any future reader can use one copy of each rule.
//
// What it is not: it is not an HTTP client. It has no transport, no token, no Keychain, no file or process
// access of its own (it imports only encoding/json, errors and regexp; see the import guard test; the standard library
// links os and syscall code into any program that uses encoding/json, and this package never calls it). It performs
// no request and follows no link: @odata.nextLink is returned as an opaque string for the caller to treat as
// "more exists" and never to fetch. Callers keep their OWN policy on top (which fields they require, how a
// containment failure is reported); this package only refuses shapes that are never acceptable.
package pageshape

import (
	"encoding/json"
	"errors"
	"regexp"
)

// ErrShape is the only error. It carries no response text.
var ErrShape = errors.New("pageshape: invalid response shape")

// IDPattern is the page, section and notebook id rule used by the OneNote readers in this repository.
var IDPattern = regexp.MustCompile(`^[A-Za-z0-9!_-]{8,256}$`)

// ValidPageID reports whether id has the shape of an id these readers will put in a path.
func ValidPageID(id string) bool { return IDPattern.MatchString(id) }

// Ref is a parentNotebook / parentSection object. A missing id decodes to nil.
type Ref struct {
	ID *string `json:"id"`
}

// Is reports whether the reference is present and its id equals want.
func (r *Ref) Is(want string) bool { return r != nil && r.ID != nil && *r.ID == want }

// Href is one link object.
type Href struct {
	Href *string `json:"href"`
}

// Links is the page's links object. Every member may be absent; the caller decides if that is acceptable.
type Links struct {
	OneNoteClientURL *Href `json:"oneNoteClientUrl"`
	OneNoteWebURL    *Href `json:"oneNoteWebUrl"`
}

// Page is the page wire object. Pointer members distinguish "absent" from "empty"; use the accessors for the
// lenient reading (absent as "").
type Page struct {
	ID             *string         `json:"id"`
	Title          *string         `json:"title"`
	Modified       *string         `json:"lastModifiedDateTime"`
	Links          json.RawMessage `json:"links"`
	ParentNotebook *Ref            `json:"parentNotebook"`
	ParentSection  *Ref            `json:"parentSection"`
}

func str(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

// PageID returns the id, or "" if absent.
func (p Page) PageID() string { return str(p.ID) }

// TitleText returns the title, or "" if absent.
func (p Page) TitleText() string { return str(p.Title) }

// ModifiedText returns lastModifiedDateTime, or "" if absent.
func (p Page) ModifiedText() string { return str(p.Modified) }

// InScope is the containment check: BOTH parents must be present and be the given notebook and section.
func (p Page) InScope(notebook, section string) bool {
	return p.ParentNotebook.Is(notebook) && p.ParentSection.Is(section)
}

// LinkHrefs decodes the optional links object and returns the client and web hrefs (nil if absent or if the
// links member is not the documented object). It is decoded lazily so a caller that never asks for links is
// not affected by their shape.
func (p Page) LinkHrefs() (client, web *string) {
	var l Links
	if len(p.Links) == 0 || json.Unmarshal(p.Links, &l) != nil {
		return nil, nil
	}
	if l.OneNoteClientURL != nil {
		client = l.OneNoteClientURL.Href
	}
	if l.OneNoteWebURL != nil {
		web = l.OneNoteWebURL.Href
	}
	return client, web
}

// DecodePage strictly decodes one page object. A non-object or malformed JSON is ErrShape.
func DecodePage(body []byte) (Page, error) {
	var p Page
	if json.Unmarshal(body, &p) != nil {
		return Page{}, ErrShape
	}
	return p, nil
}

// DecodeList strictly decodes a page list envelope. "value" must be present and a JSON array (not null, not
// absent, not an object) with at most max items. nextLink is returned as an opaque string and is never parsed,
// validated as a URL or followed. Whether an empty list or a continuation is acceptable is the caller's policy
// (see NoProgress for the one rule every caller shares).
func DecodeList(body []byte, max int) (pages []Page, nextLink string, err error) {
	var raw struct {
		Value    json.RawMessage `json:"value"`
		NextLink string          `json:"@odata.nextLink"`
	}
	if json.Unmarshal(body, &raw) != nil || len(raw.Value) == 0 || raw.Value[0] != '[' ||
		json.Unmarshal(raw.Value, &pages) != nil || pages == nil || len(pages) > max {
		return nil, "", ErrShape
	}
	return pages, raw.NextLink, nil
}

// NoProgress reports a continuation that carries no items: it could loop forever, so it is never acceptable.
func NoProgress(nextLink string, items int) bool { return nextLink != "" && items == 0 }

// IDsValid reports whether every page has a valid id and no id repeats.
func IDsValid(pages []Page) bool {
	seen := make(map[string]bool, len(pages))
	for _, p := range pages {
		id := p.PageID()
		if !ValidPageID(id) || seen[id] {
			return false
		}
		seen[id] = true
	}
	return true
}
