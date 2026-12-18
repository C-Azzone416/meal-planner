package prodsender

import (
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func toJSON(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func sourceFiles(t *testing.T, dir string, withTests bool) []string {
	t.Helper()
	m, _ := filepath.Glob(filepath.Join(dir, "*.go"))
	var out []string
	for _, f := range m {
		if withTests || !strings.HasSuffix(f, "_test.go") {
			out = append(out, f)
		}
	}
	if len(out) == 0 {
		t.Fatalf("no sources in %s", dir)
	}
	return out
}

// Compile-time-style boundary: Production code (including its tests) must not
// import the Preview package or the adapter; and neither Preview nor the
// adapter's dependencies may be reachable from here. The reverse (Preview does
// not import prodsender) is asserted too.
func TestImportBoundaryBothWays(t *testing.T) {
	const mod = "github.com/C-Azzone416/meal-planner/internal/"
	fset := token.NewFileSet()
	for _, f := range sourceFiles(t, ".", true) {
		af, err := parser.ParseFile(fset, f, nil, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, im := range af.Imports {
			p, _ := strconv.Unquote(im.Path.Value)
			if p == mod+"localclient" || p == mod+"mcpadapter" || strings.Contains(p, "cmd/") {
				t.Fatalf("%s imports %s", f, p)
			}
		}
	}
	for _, f := range sourceFiles(t, "../localclient", true) {
		af, _ := parser.ParseFile(fset, f, nil, parser.ImportsOnly)
		for _, im := range af.Imports {
			if p, _ := strconv.Unquote(im.Path.Value); p == mod+"prodsender" {
				t.Fatalf("Preview %s imports prodsender", f)
			}
		}
	}
}

// No environment reads, no process spawning, no listeners in production sources.
func TestNoEnvironmentReadsOrListeners(t *testing.T) {
	fset := token.NewFileSet()
	banned := map[string]bool{
		"os.Getenv": true, "os.LookupEnv": true, "os.Environ": true, "os.ExpandEnv": true, "os.Expand": true,
		"net.Listen": true, "net.ListenPacket": true, "http.ListenAndServe": true, "http.ListenAndServeTLS": true,
		"exec.Command": true, "exec.CommandContext": true, "os.UserConfigDir": true, "os.UserHomeDir": true,
		"http.DefaultClient": true, "http.Get": true, "http.Post": true, "http.DefaultTransport": true,
	}
	for _, f := range sourceFiles(t, ".", false) {
		af, err := parser.ParseFile(fset, f, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		ast.Inspect(af, func(n ast.Node) bool {
			if sel, ok := n.(*ast.SelectorExpr); ok {
				if id, ok := sel.X.(*ast.Ident); ok && banned[id.Name+"."+sel.Sel.Name] {
					t.Errorf("%s uses banned %s.%s", f, id.Name, sel.Sel.Name)
				}
			}
			return true
		})
		raw, _ := os.ReadFile(f)
		if strings.Contains(string(raw), "athome-meals-dev") {
			t.Errorf("%s names the Preview host", f)
		}
	}
}
