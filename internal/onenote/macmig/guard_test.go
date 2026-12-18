package macmig_test

import (
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
)

// TestPackageIsPureParserOnly pins that the package is only the pure parser: a fixed file set, stdlib regexp
// and strings imports only, no cgo, no build constraints, no Accessibility or native capture source.
func TestPackageIsPureParserOnly(t *testing.T) {
	entries, err := os.ReadDir(".")
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, e := range entries {
		if e.IsDir() {
			t.Fatalf("unexpected subdirectory %q (no native or fake AX backend may live here)", e.Name())
		}
		names = append(names, e.Name())
	}
	sort.Strings(names)
	want := []string{"doc.go", "guard_test.go", "recipe.go", "recipe_test.go"}
	if strings.Join(names, ",") != strings.Join(want, ",") {
		t.Fatalf("unexpected file set %v, want %v", names, want)
	}
	allowed := map[string]bool{"regexp": true, "strings": true}
	for _, n := range names {
		if filepath.Ext(n) != ".go" {
			t.Fatalf("non-Go file %q", n)
		}
		if strings.HasSuffix(n, "_test.go") {
			continue
		}
		b, err := os.ReadFile(n)
		if err != nil {
			t.Fatal(err)
		}
		src := string(b)
		if strings.Contains(src, "//go:build") || strings.Contains(src, "// +build") || strings.Contains(src, "import \"C\"") || strings.Contains(src, "#cgo") {
			t.Fatalf("%s: build constraint or cgo directive", n)
		}
		f, err := parser.ParseFile(token.NewFileSet(), n, b, parser.ImportsOnly)
		if err != nil {
			t.Fatal(err)
		}
		for _, imp := range f.Imports {
			p, _ := strconv.Unquote(imp.Path.Value)
			if !allowed[p] {
				t.Fatalf("%s imports %q: only the pure parser's stdlib imports are allowed", n, p)
			}
		}
	}
}

// TestNoNativeAccessibilitySourceUnderOneNote walks the whole internal/onenote tree: no Accessibility API
// reference may appear anywhere, and no cgo, Objective-C, C header or assembly source may exist outside
// internal/onenote/pdfimport (whose only cgo file is the PDFKit text-extraction worker, with no Accessibility use).
func TestNoNativeAccessibilitySourceUnderOneNote(t *testing.T) {
	axMarkers := []string{"ApplicationServices", "AXUIElement", "AXIsProcessTrusted", "kAXTrusted", "AXObserver", "AXValueGetValue"}
	err := filepath.WalkDir("..", func(p string, d os.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		inPDF := strings.HasPrefix(filepath.ToSlash(p), "../pdfimport/")
		switch filepath.Ext(p) {
		case ".m", ".mm", ".h", ".c", ".s":
			t.Errorf("native source file %s", p)
		case ".go":
			b, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			src := string(b)
			bad := append([]string(nil), axMarkers...)
			if !inPDF {
				bad = append(bad, "import \"C\"", "#cgo")
			}
			if strings.HasSuffix(p, "_test.go") {
				// test sources may NAME the markers (this guard does); they may not import C.
				bad = []string{"import \"C\""}
				if inPDF {
					bad = nil
				}
			}
			for _, m := range bad {
				if strings.Contains(src, m) {
					t.Errorf("%s contains %q", p, m)
				}
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}
