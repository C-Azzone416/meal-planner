package pageshape

import (
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
)

func TestValidPageID(t *testing.T) {
	good := []string{"12345678", "1-ABC!def_ghi-0001", strings.Repeat("a", 256)}
	bad := []string{"", "1234567", strings.Repeat("a", 257), "abcd efgh", "abcdefgh\n", "abc/defgh", "abc%20defgh", "ÄÖÜabcdefgh", "abcdefgh\x00", "a.b.c.d.e.f.g"}
	for _, s := range good {
		if !ValidPageID(s) {
			t.Errorf("%q must be valid", s)
		}
	}
	for _, s := range bad {
		if ValidPageID(s) {
			t.Errorf("%q must be invalid", s)
		}
	}
}

func TestDecodeListIsStrict(t *testing.T) {
	ok := `{"value":[{"id":"12345678"}],"@odata.nextLink":"https://x.invalid/n"}`
	p, next, err := DecodeList([]byte(ok), 5)
	if err != nil || len(p) != 1 || next != "https://x.invalid/n" || p[0].PageID() != "12345678" {
		t.Fatalf("%v %v %q", p, err, next)
	}
	if p, next, err := DecodeList([]byte(`{"value":[]}`), 5); err != nil || p == nil || len(p) != 0 || next != "" {
		t.Fatalf("empty array is a valid envelope: %v %v %q", p, err, next)
	}
	for name, body := range map[string]string{
		"empty object":    `{}`,
		"null value":      `{"value":null}`,
		"object value":    `{"value":{}}`,
		"string value":    `{"value":"x"}`,
		"not json":        `value`,
		"array body":      `[]`,
		"non-object item": `{"value":[5]}`,
		"id not string":   `{"value":[{"id":5}]}`,
		"over the limit":  `{"value":[{},{},{}]}`,
		"nextLink number": `{"value":[],"@odata.nextLink":5}`,
		"empty body":      ``,
	} {
		if _, _, err := DecodeList([]byte(body), 2); err == nil {
			t.Errorf("%s accepted", name)
		}
	}
	if !NoProgress("x", 0) || NoProgress("", 0) || NoProgress("x", 1) {
		t.Fatal("NoProgress")
	}
}

func TestDecodePageAndContainment(t *testing.T) {
	p, err := DecodePage([]byte(`{"id":"abcdefgh","title":"T","lastModifiedDateTime":"2026-01-01T00:00:00Z","parentNotebook":{"id":"nb"},"parentSection":{"id":"sec"}}`))
	if err != nil || p.PageID() != "abcdefgh" || p.TitleText() != "T" || p.ModifiedText() == "" {
		t.Fatalf("%+v %v", p, err)
	}
	if !p.InScope("nb", "sec") || p.InScope("nb", "other") || p.InScope("other", "sec") || p.InScope("", "") {
		t.Fatal("containment")
	}
	for name, body := range map[string]string{
		"no section":    `{"id":"abcdefgh","parentNotebook":{"id":"nb"}}`,
		"no notebook":   `{"id":"abcdefgh","parentSection":{"id":"sec"}}`,
		"null section":  `{"parentNotebook":{"id":"nb"},"parentSection":null}`,
		"empty section": `{"parentNotebook":{"id":"nb"},"parentSection":{}}`,
		"id not string": `{"parentNotebook":{"id":5},"parentSection":{"id":"sec"}}`,
	} {
		q, err := DecodePage([]byte(body))
		if err == nil && q.InScope("nb", "sec") {
			t.Errorf("%s: contained", name)
		}
	}
	if _, err := DecodePage([]byte(`[1]`)); err == nil {
		t.Fatal("array accepted as a page")
	}
	var zero *Ref
	if zero.Is("x") || zero.Is("") {
		t.Fatal("nil ref")
	}
}

func TestLinkHrefsIsLazyAndStrictOnlyWhenAsked(t *testing.T) {
	p, err := DecodePage([]byte(`{"links":"not an object","id":"abcdefgh"}`))
	if err != nil {
		t.Fatalf("an unrequested links member must not break decoding: %v", err)
	}
	if c, w := p.LinkHrefs(); c != nil || w != nil {
		t.Fatal("bad links produced hrefs")
	}
	p, _ = DecodePage([]byte(`{"links":{"oneNoteClientUrl":{"href":"a"},"oneNoteWebUrl":{}}}`))
	if c, w := p.LinkHrefs(); c == nil || *c != "a" || w != nil {
		t.Fatalf("%v %v", c, w)
	}
}

func TestIDsValid(t *testing.T) {
	id := func(s string) Page { return Page{ID: &s} }
	if !IDsValid([]Page{id("abcdefgh"), id("bcdefghi")}) {
		t.Fatal("distinct valid ids refused")
	}
	for name, ps := range map[string][]Page{
		"duplicate": {id("abcdefgh"), id("abcdefgh")}, "empty": {id("")}, "missing": {{}}, "short": {id("abc")},
	} {
		if IDsValid(ps) {
			t.Errorf("%s accepted", name)
		}
	}
}

func TestImportGuard(t *testing.T) {
	allowed := map[string]bool{"encoding/json": true, "errors": true, "regexp": true}
	files, _ := filepath.Glob("*.go")
	fset := token.NewFileSet()
	for _, f := range files {
		if strings.HasSuffix(f, "_test.go") {
			continue
		}
		src, _ := os.ReadFile(f)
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
