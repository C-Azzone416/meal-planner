//go:build !(darwin && cgo)

package pdfimport

import "testing"

func TestUnavailableStub(t *testing.T) {
	if Available() {
		t.Fatal("must be unavailable")
	}
	_, err := New(Config{File: "/x/y.pdf", ReviewDir: "/x/z"})
	wantCode(t, err, CodeUnavailable)
	_, err = New(Config{File: "/x/y.pdf", ReviewDir: "/x/z", MaxPages: 5})
	wantCode(t, err, CodeInvalidPageCap)
	if r := extractPDFKit([]byte("%PDF-1.4"), 4); r.pages != 0 || r.texts != nil || r.code != CodeUnavailable {
		t.Fatal("stub extractor returned data")
	}
}
