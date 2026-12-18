package pdfimport

import (
	"go/parser"
	"go/token"
	"path/filepath"
	"strings"
	"testing"
)

// The package has no network, HTTP client, TLS or URL machinery, and starts a process only in child.go (the
// fixed worker).
func TestImportGuard(t *testing.T) {
	files, err := filepath.Glob("*.go")
	must(t, err)
	banned := []string{"net", "net/http", "net/url", "crypto/tls", "net/rpc", "plugin"}
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		af, err := parser.ParseFile(token.NewFileSet(), f, nil, parser.ImportsOnly)
		must(t, err)
		for _, im := range af.Imports {
			p := strings.Trim(im.Path.Value, `"`)
			for _, b := range banned {
				if p == b {
					t.Errorf("%s imports %s", f, p)
				}
			}
			if p == "os/exec" && f != "child.go" {
				t.Errorf("%s imports os/exec", f)
			}
			if strings.HasPrefix(p, "github.com/C-Azzone416/") {
				t.Errorf("%s imports project package %s", f, p)
			}
		}
	}
}
