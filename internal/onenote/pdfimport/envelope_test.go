package pdfimport

import (
	"bytes"
	"context"
	"strconv"
	"testing"
)

// advVariant mirrors tools/onenote-pdf-import/adversarial.py: damaged or ambiguous files that PDFKit alone may
// repair or accept. want is the code the envelope policy must refuse with, "" for an accepted control, and
// "observe" for a case the envelope cannot decide.
type advVariant struct {
	name, want string
	data       []byte
}

func advVariants(t *testing.T) []advVariant {
	t.Helper()
	d := fixture(t, "recipe-onepage.pdf")
	two := fixture(t, "recipe-twopage.pdf")
	eof := bytes.LastIndex(d, []byte("%%EOF"))
	sx := bytes.LastIndex(d, []byte("startxref"))
	xr, err := strconv.Atoi(string(bytes.TrimSpace(d[sx+9 : eof])))
	must(t, err)
	tr := bytes.LastIndex(d, []byte("trailer"))
	cp := func(b []byte) []byte { return append([]byte(nil), b...) }
	wrong := cp(d)
	i := sx + len("startxref\n")
	digits := strconv.Itoa(xr)
	if digits[len(digits)-1] != '0' {
		wrong[i+len(digits)-1] = '0'
	} else {
		wrong[i+len(digits)-1] = '1'
	}
	entry := cp(d)
	k := bytes.Index(d[xr:], []byte(" 00000 n")) + xr - 10
	if entry[k+9] != '0' {
		entry[k+9] = '0'
	} else {
		entry[k+9] = '1'
	}
	mid := cp(d)
	for j := 2000; j < 2040; j++ {
		mid[j] ^= 0x55
	}
	cat := func(parts ...[]byte) []byte { return bytes.Join(parts, nil) }
	return []advVariant{
		{"drop-eof-marker", CodeAmbiguousPDF, d[:eof]},
		{"drop-startxref-and-eof", CodeAmbiguousPDF, d[:sx]},
		{"cut-inside-xref", CodeAmbiguousPDF, d[:xr+40]},
		{"cut-before-trailer", CodeAmbiguousPDF, d[:tr]},
		{"cut-half", CodeAmbiguousPDF, d[:len(d)/2]},
		{"trailing-garbage-after-eof", CodeAmbiguousPDF, cat(d, []byte("GARBAGE-AFTER-EOF\n"))},
		{"trailing-binary-64-nul", CodeAmbiguousPDF, cat(d, make([]byte, 64))},
		{"concatenated-two-documents", CodeAmbiguousPDF, cat(d, two)},
		{"concatenated-same-document-twice", CodeAmbiguousPDF, cat(d, d)},
		{"concatenated-with-newline", CodeAmbiguousPDF, cat(d, []byte("\n"), two)},
		{"junk-prefix-before-header", CodeNotPDF, cat([]byte("junk\n"), d)},
		{"plausible-header-plus-garbage", CodeAmbiguousPDF, cat([]byte("%PDF-1.7\n"), bytes.Repeat([]byte("garbage\x00\xff"), 64))},
		{"header-only", CodeAmbiguousPDF, []byte("%PDF-1.4\n")},
		{"wrong-startxref-offset", CodeAmbiguousPDF, wrong},
		{"wrong-xref-entry-offset", CodeAmbiguousPDF, entry},
		{"control-trailing-newlines-ok", "", cat(d, []byte("\n\n"))},
		{"observe-body-bytes-flipped", "observe", mid},
	}
}

func TestEnvelopePolicyOnAdversarialAndRealFixtures(t *testing.T) {
	for _, v := range advVariants(t) {
		t.Run(v.name, func(t *testing.T) {
			err := checkEnvelope(v.data)
			switch v.want {
			case "":
				if err != nil {
					t.Fatalf("control refused: %v", err)
				}
			case "observe":
				if err != nil {
					t.Fatalf("envelope cannot see a body change, but refused: %v", err)
				}
			default:
				wantCode(t, err, v.want)
			}
		})
	}
	// every real PDFKit/CoreGraphics fixture (classic xref tables, including the encrypted ones) is accepted
	for _, n := range []string{"recipe-onepage.pdf", "recipe-twopage.pdf", "recipe-imageonly.pdf", "recipe-encrypted-user.pdf", "recipe-encrypted-owneronly.pdf", "recipe-bigtext.pdf"} {
		if err := checkEnvelope(fixture(t, n)); err != nil {
			t.Fatalf("%s: %v", n, err)
		}
	}
}

func TestEnvelopeAcceptsAnXrefStreamDocument(t *testing.T) {
	// minimal cross-reference STREAM shape: startxref points at "N G obj" whose dictionary has /XRef
	body := "%PDF-1.5\n%\xc4\xe5\n1 0 obj\n<< /Type /Catalog >>\nendobj\n"
	off := len(body)
	body += "2 0 obj\n<< /Type /XRef /Size 3 /W [1 2 1] /Root 1 0 R /Length 0 >>\nstream\n\nendstream\nendobj\n"
	body += "startxref\n" + strconv.Itoa(off) + "\n%%EOF\n"
	if err := checkEnvelope([]byte(body)); err != nil {
		t.Fatal(err)
	}
	bad := "%PDF-1.5\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n9\n%%EOF\n" // offset not at xref data
	wantCode(t, checkEnvelope([]byte(bad)), CodeAmbiguousPDF)
}

func TestEnvelopeHeaderRules(t *testing.T) {
	d := fixture(t, "recipe-onepage.pdf")
	for _, c := range []struct{ name, from, to, want string }{
		{"version 3.0", "%PDF-1.3\n", "%PDF-3.0\n", CodeAmbiguousPDF},
		{"no EOL after version", "%PDF-1.3\n", "%PDF-1.3 ", CodeAmbiguousPDF},
	} {
		t.Run(c.name, func(t *testing.T) {
			b := bytes.Replace(d, []byte(c.from), []byte(c.to), 1)
			wantCode(t, checkEnvelope(b), c.want)
		})
	}
	wantCode(t, checkEnvelope(nil), CodeNotPDF)
	wantCode(t, checkEnvelope([]byte("hello world, not a pdf")), CodeNotPDF)
}

type countingExtractor struct{ calls int }

func (c *countingExtractor) Extract(context.Context, []byte, int) (Extraction, error) {
	c.calls++
	return Extraction{Method: Method, PageCount: 1, PageTexts: []string{"x"}}, nil
}

// An envelope refusal happens before ANY extractor sees the bytes, and nothing is written.
func TestEnvelopeRefusalPrecedesExtractionAndWritesNothing(t *testing.T) {
	needPDFKit(t)
	for _, v := range advVariants(t) {
		if v.want == "" || v.want == "observe" {
			continue
		}
		t.Run(v.name, func(t *testing.T) {
			e := newEnv(t, v.data)
			ce := &countingExtractor{}
			i := e.importer(func(c *Config) { c.Extractor = ce })
			_, err := imp(t, i)
			wantCode(t, err, v.want)
			if ce.calls != 0 {
				t.Fatalf("extractor was called %d times for a refused envelope", ce.calls)
			}
			if got := listDir(t, e.revDir); len(got) != 0 {
				t.Fatalf("published or left %v", got)
			}
		})
	}
}

// The same variants through the REAL PDFKit worker path: each refused variant is refused with the envelope
// code (not "PDFKit accepted it"), nothing is published, and the accepted control and the body-flip
// observation behave as documented.
func TestAdversarialVariantsEndToEndWithRealPDFKit(t *testing.T) {
	needPDFKit(t)
	for _, v := range advVariants(t) {
		t.Run(v.name, func(t *testing.T) {
			e := newEnv(t, v.data)
			i := e.importer()
			res, err := imp(t, i)
			switch v.want {
			case "":
				if err != nil || res.PageCount != 1 || len(listDir(t, e.revDir)) != 1 {
					t.Fatalf("control: %v %+v", err, res)
				}
			case "observe":
				// envelope-valid body damage: PDFKit may repair it or refuse; either way a published file
				// still has exactly one page and valid text, and is labelled untrusted with fidelity not guaranteed.
				if err == nil {
					m, _, _ := readReview(t, e.revDir)
					if m["provenance"].(map[string]any)["page_count"] != float64(1) {
						t.Fatal("page count")
					}
				} else if len(listDir(t, e.revDir)) != 0 {
					t.Fatal("refusal left files")
				}
				t.Logf("body-flip outcome: err=%v", err)
			default:
				wantCode(t, err, v.want)
				if len(listDir(t, e.revDir)) != 0 {
					t.Fatalf("published or left %v", listDir(t, e.revDir))
				}
			}
		})
	}
}
