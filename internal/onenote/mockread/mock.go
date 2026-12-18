package mockread

import (
	"context"
	"encoding/json"
	"sync"
)

// Stats counts what the mock served. It holds counts only, never ids, links or body text.
type Stats struct {
	ListGets    int `json:"list_gets"`
	MetaGets    int `json:"metadata_gets"`
	ContentGets int `json:"content_gets"`
	OtherGets   int `json:"other_gets"`
	Denied      int `json:"auth_rejected_gets"`
}

func (s *Stats) add(o Stats) {
	s.ListGets += o.ListGets
	s.MetaGets += o.MetaGets
	s.ContentGets += o.ContentGets
	s.OtherGets += o.OtherGets
	s.Denied += o.Denied
}

// fxPage is one synthetic page's metadata. omit names one JSON member the mock leaves out ("id", "title",
// "modified", "links", "client", "web", "notebook", "section").
type fxPage struct {
	id, title, mod, notebook, section, client, web string
	omit                                           string
}

func (p fxPage) json() map[string]any {
	m := map[string]any{
		"id":                   p.id,
		"title":                p.title,
		"createdDateTime":      "2026-01-01T00:00:00Z",
		"lastModifiedDateTime": p.mod,
		"links": map[string]any{
			"oneNoteClientUrl": map[string]any{"href": p.client},
			"oneNoteWebUrl":    map[string]any{"href": p.web},
		},
		"parentNotebook": map[string]any{"id": p.notebook},
		"parentSection":  map[string]any{"id": p.section},
	}
	switch p.omit {
	case "id":
		delete(m, "id")
	case "title":
		delete(m, "title")
	case "modified":
		delete(m, "lastModifiedDateTime")
	case "links":
		delete(m, "links")
	case "client":
		m["links"].(map[string]any)["oneNoteClientUrl"] = map[string]any{}
	case "web":
		delete(m["links"].(map[string]any), "oneNoteWebUrl")
	case "notebook":
		delete(m, "parentNotebook")
	case "section":
		delete(m, "parentSection")
	}
	return m
}

// scenario is one scripted run of the mock: what each listing and the page-metadata read return and how the
// body read answers. The scripted answers change BETWEEN metadata reads, never after a body is returned.
type scenario struct {
	cfg       Config
	owner     string     // the built-in synthetic owner link of the case
	idents    []Identity // identity per Identity call; the last repeats. Empty with authErr: denied.
	authErr   bool
	lists     [][]fxPage // listing n (the last repeats)
	nextLinks []bool     // nextLinks[n]: listing n carries @odata.nextLink
	meta      *fxPage    // the single-page metadata answer; nil: 404
	metaType  string     // content type of the metadata answer; empty: application/json
	pageID    string     // the one id the mock serves a body for
	cStatus   int
	cType     string
	content   string
}

// mock implements Transport and Auth for one scenario. It is created per call, so nothing carries over.
type mock struct {
	mu     sync.Mutex
	sc     scenario
	lists  int
	idents int
	stats  Stats
	asked  []string // page ids the body was requested for (counts-only exposure: tests read it, the tool does not)
}

func (m *mock) Identity(context.Context) (Identity, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sc.authErr || len(m.sc.idents) == 0 {
		return Identity{}, errDenied
	}
	i := m.idents
	if i >= len(m.sc.idents) {
		i = len(m.sc.idents) - 1
	}
	m.idents++
	return m.sc.idents[i], nil
}

type fixedErr string

func (e fixedErr) Error() string { return string(e) }

const errDenied = fixedErr("auth denied")

func (m *mock) Stats() Stats { m.mu.Lock(); defer m.mu.Unlock(); return m.stats }

func (m *mock) Get(ctx context.Context, id Identity, path, rawQuery string) (Response, error) {
	if err := ctx.Err(); err != nil {
		return Response{}, err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	kind, key := route(path, rawQuery)
	if id.Account != m.sc.cfg.AccountID || id.Session == "" {
		m.stats.Denied++
		return Response{Status: 401, ContentType: jsonType, Body: []byte(`{"error":{"code":"InvalidAuthenticationToken"}}`)}, nil
	}
	notFound := Response{Status: 404, ContentType: jsonType, Body: []byte(`{"error":{"code":"itemNotFound"}}`)}
	switch kind {
	case "list":
		m.stats.ListGets++
		if key != m.sc.cfg.SectionID {
			return notFound, nil
		}
		n := m.lists
		m.lists++
		if n >= len(m.sc.lists) {
			n = len(m.sc.lists) - 1
		}
		vals := []any{}
		for _, p := range m.sc.lists[n] {
			vals = append(vals, p.json())
		}
		doc := map[string]any{"@odata.context": "https://synthetic.invalid/mock/$metadata#pages", "value": vals}
		if n < len(m.sc.nextLinks) && m.sc.nextLinks[n] {
			doc["@odata.nextLink"] = "https://synthetic.invalid/mock/next"
		}
		return jsonResp(doc), nil
	case "meta":
		m.stats.MetaGets++
		if m.sc.meta == nil || key != m.sc.pageID {
			return notFound, nil
		}
		r := jsonResp(m.sc.meta.json())
		if m.sc.metaType != "" {
			r.ContentType = m.sc.metaType
		}
		return r, nil
	case "content":
		m.stats.ContentGets++
		m.asked = append(m.asked, key)
		if key != m.sc.pageID {
			return notFound, nil
		}
		return Response{Status: m.sc.cStatus, ContentType: m.sc.cType, Body: []byte(m.sc.content)}, nil
	}
	m.stats.OtherGets++
	return notFound, nil
}

func jsonResp(v any) Response {
	b, err := json.Marshal(v)
	if err != nil {
		return Response{Status: 500, ContentType: jsonType, Body: []byte(`{}`)}
	}
	return Response{Status: 200, ContentType: jsonType, Body: b}
}
