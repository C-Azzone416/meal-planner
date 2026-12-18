package mcpadapter_test

import (
	"context"
	"errors"
	"strings"
	"testing"

	"github.com/C-Azzone416/meal-planner/internal/mcpadapter"
	"github.com/C-Azzone416/meal-planner/internal/onenote/pdfimport"
)

// fakePDF is a test seam for the adapter's wiring and error mapping only; it records calls.
type fakePDF struct {
	imports, statuses int
	err               error
}

func (f *fakePDF) Status() pdfimport.Status {
	f.statuses++
	return pdfimport.Status{State: "ready", Method: "pdfkit", SourceBound: true}
}
func (f *fakePDF) Import(context.Context) (pdfimport.Result, error) {
	f.imports++
	if f.err != nil {
		return pdfimport.Result{}, f.err
	}
	return pdfimport.Result{Status: "imported", Method: "pdfkit", PageCount: 1, Receipt: "0123456789abcdef", ReviewFile: "pdf-review-0123456789abcdef.json"}, nil
}

func TestPDFToolsAreOptInLazyAndMapEveryCodeToFixedErrors(t *testing.T) {
	if got := toolNames(t, setup(t)); len(got) != 6 {
		t.Fatalf("default tools %v", got)
	}
	f := &fakePDF{}
	e := setup(t, mcpadapter.WithOneNotePDF(f))
	if got := toolNames(t, e); len(got) != 8 {
		t.Fatalf("opted-in tools %v", got)
	}
	if f.imports != 0 || f.statuses != 0 {
		t.Fatalf("called during discovery: %+v", f)
	}
	ops := e.ok(mcpadapter.ToolServerStatus, map[string]any{})["operations"].([]any)
	if len(ops) != 8 || ops[6] != mcpadapter.ToolOneNotePDFStatus || ops[7] != mcpadapter.ToolOneNotePDFImport {
		t.Fatalf("operations %v", ops)
	}
	for _, args := range []map[string]any{{"path": "/x.pdf"}, {"file": "/x.pdf"}, {"url": "https://x"}, {"x": 1}} {
		for _, tool := range []string{mcpadapter.ToolOneNotePDFImport, mcpadapter.ToolOneNotePDFStatus} {
			if res, _ := e.call(tool, args); res == nil || !res.IsError {
				t.Fatalf("%s accepted %v", tool, args)
			}
		}
	}
	if f.imports != 0 || f.statuses != 0 {
		t.Fatalf("schema-invalid calls reached the importer: %+v", f)
	}
	out := e.ok(mcpadapter.ToolOneNotePDFImport, map[string]any{})
	if out["status"] != "imported" || f.imports != 1 {
		t.Fatalf("result %v", out)
	}
	// every closed code maps to a fixed message; an arbitrary error never reaches the result
	for _, c := range pdfimport.Codes() {
		f.err = &pdfimport.Failure{Code: c}
		er := e.fail(mcpadapter.ToolOneNotePDFImport, map[string]any{})
		if er["code"] != "onenote_pdf_"+c || !strings.Contains(er["message"].(string), pdfimport.Message(c)) || strings.HasSuffix(er["message"].(string), "nothing was published") != (c != pdfimport.CodeOutputFailed && c != pdfimport.CodeOutputExists && c != pdfimport.CodeOutputUnsafe) {
			t.Fatalf("code %s -> %v", c, er)
		}
	}
	f.err = errors.New("CANARY-PRIVATE /secret/path/recipe.pdf flour")
	er := e.fail(mcpadapter.ToolOneNotePDFImport, map[string]any{})
	if er["code"] != "onenote_pdf_unavailable" || strings.Contains(er["message"].(string), "CANARY") || strings.Contains(er["message"].(string), "secret") {
		t.Fatalf("raw error leaked: %v", er)
	}
}
