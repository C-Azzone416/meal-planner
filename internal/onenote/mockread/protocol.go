package mockread

import (
	"context"
	"strings"

	"github.com/C-Azzone416/meal-planner/internal/onenote/pageshape"
)

// Identity is the auth fixture binding: the account and session the (injectable, never real) auth reports.
type Identity struct{ Account, Session string }

// Auth reports the current identity. There is no token in this package; a denial is an error.
type Auth interface {
	Identity(ctx context.Context) (Identity, error)
}

// Response is one mock answer to a GET.
type Response struct {
	Status      int
	ContentType string
	Body        []byte
}

// Transport is the in-process seam for the documented GET routes. Only the fixed mock implements it in
// production. The path and query are built by this package from typed values, never from caller text.
type Transport interface {
	Get(ctx context.Context, id Identity, path, rawQuery string) (Response, error)
}

const (
	apiRoot = "/v1.0/me/onenote"
	// The explicit, documented-style query the mock REQUIRES (modelled on the Graph page resource, not
	// observed live): only the fields this flow uses, with BOTH parents expanded. parentNotebook is not
	// assumed to be in a default response.
	pageSelect       = "$select=id,title,lastModifiedDateTime,links&$expand=parentNotebook($select=id),parentSection($select=id)"
	listQuery        = "$top=100&" + pageSelect
	pageQuery        = pageSelect
	maxListBytes     = 512 << 10
	maxContentBytes  = 512 << 10
	maxFieldBytes    = 1024
	jsonType         = "application/json"
	htmlType         = "text/html"
	maxPageIDLen     = 256
	syntheticSection = "synthetic-mock-section-0001"
)

func validID(s string) bool { return pageshape.ValidPageID(s) }

func listPath(section string) string { return apiRoot + "/sections/" + section + "/pages" }
func pagePath(page string) string    { return apiRoot + "/pages/" + page }
func contentPath(page string) string { return pagePath(page) + "/content" }

// route classifies a GET path for the mock: the three documented routes only.
func route(path, rawQuery string) (kind, id string) {
	switch {
	case strings.HasPrefix(path, apiRoot+"/sections/") && strings.HasSuffix(path, "/pages") && rawQuery == listQuery:
		sec := strings.TrimSuffix(strings.TrimPrefix(path, apiRoot+"/sections/"), "/pages")
		if validID(sec) {
			return "list", sec
		}
	case strings.HasPrefix(path, apiRoot+"/pages/"):
		rest := strings.TrimPrefix(path, apiRoot+"/pages/")
		if strings.HasSuffix(rest, "/content") {
			if p := strings.TrimSuffix(rest, "/content"); validID(p) && rawQuery == "" {
				return "content", p
			}
		} else if validID(rest) && rawQuery == pageQuery {
			return "meta", rest
		}
	}
	return "", ""
}
