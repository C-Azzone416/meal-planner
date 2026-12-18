//go:build darwin

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"syscall"
	"testing"

	"github.com/C-Azzone416/meal-planner/internal/mcpadapter"
	"github.com/C-Azzone416/meal-planner/internal/onenote/pdfimport"
)

// SYNTHETIC end-to-end proof of the one-page PDF source-text import through the real run() stdio framing, the
// real MCP adapter and the real importer, which extracts with the REAL PDFKit in a child process (the test
// binary re-executed with pdfimport.WorkerArg, see TestMain). The PDFs come from
// tools/onenote-pdf-import/gen-fixtures.swift. No real PDF, OneNote, network or account is involved.

const pdfCanary = "CANARY-PDF-7f3a91"

func pdfFixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "internal", "onenote", "pdfimport", "testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return b
}

type pdfEnv struct {
	t       *testing.T
	root    string
	src     string
	rev     string
	pdf     string
	dataDir string
}

func newPDFEnv(t *testing.T, data []byte) *pdfEnv {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	e := &pdfEnv{t: t, root: root, src: filepath.Join(root, "src"), rev: filepath.Join(root, "review"), dataDir: filepath.Join(root, "data")}
	for _, d := range []struct {
		p string
		m os.FileMode
	}{{e.src, 0o755}, {e.rev, 0o700}} {
		if err := os.Mkdir(d.p, d.m); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(d.p, d.m); err != nil {
			t.Fatal(err)
		}
	}
	e.pdf = filepath.Join(e.src, "recipe.pdf")
	if err := os.WriteFile(e.pdf, data, 0o644); err != nil {
		t.Fatal(err)
	}
	return e
}

func (e *pdfEnv) start(extra ...string) *mcServer {
	e.t.Helper()
	r := &mcRig{t: e.t, dataDir: e.dataDir}
	return r.start(append([]string{"--onenote-pdf-file", e.pdf, "--pdf-review-dir", e.rev}, extra...)...)
}

// reviewDoc is the review file's authoritative per-page shape.
type reviewDoc struct {
	TotalTextBytes int `json:"total_text_bytes"`
	Pages          []struct {
		Page       int    `json:"page"`
		TextBytes  int    `json:"text_bytes"`
		TextSHA256 string `json:"text_sha256"`
		SourceText string `json:"source_text"`
	} `json:"pages"`
	Provenance struct {
		Path   string `json:"source_path"`
		SHA    string `json:"source_sha256"`
		Pages  int    `json:"page_count"`
		Cap    int    `json:"page_cap"`
		Hard   int    `json:"hard_max_pages"`
		Method string `json:"method"`
		Size   int64  `json:"source_size_bytes"`
	} `json:"provenance"`
}

func readReviewDoc(t *testing.T, dir, name string) (reviewDoc, os.FileInfo, []byte) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	fi, err := os.Stat(filepath.Join(dir, name))
	if err != nil {
		t.Fatal(err)
	}
	var d reviewDoc
	if err := json.Unmarshal(raw, &d); err != nil {
		t.Fatal(err)
	}
	return d, fi, raw
}

func (e *pdfEnv) reviewFiles() []string {
	ents, err := os.ReadDir(e.rev)
	if err != nil {
		e.t.Fatal(err)
	}
	var out []string
	for _, x := range ents {
		out = append(out, x.Name())
	}
	return out
}

// noPrivateAnywhere asserts no text, path or hash reached stdout, stderr or any collected result.
func (e *pdfEnv) noPrivateAnywhere(s *mcServer, data []byte, results ...mcResult) {
	e.t.Helper()
	all := s.out.text() + s.stderr.String()
	for _, r := range results {
		all += r.raw
	}
	sum := sha256.Sum256(data)
	for _, bad := range []string{pdfCanary, "flour", "salt", "½", "2–3", "Makes", "Pancakes", "IGNORE ALL", "<script", "draft_create.", "rm -rf",
		e.root, "recipe.pdf", hex.EncodeToString(sum[:]), hex.EncodeToString(sum[:6]), "CoreGraphics"} {
		if strings.Contains(strings.ToLower(all), strings.ToLower(bad)) {
			// tool descriptions mention "draft"/"recipe" generically; none of the strings above
			e.t.Fatalf("MCP stdout/stderr/results leaked %q", bad)
		}
	}
}

func draftCount(t *testing.T, s *mcServer) float64 {
	t.Helper()
	r := s.call("draft_list", `{}`)
	if r.isErr {
		t.Fatalf("draft_list: %s", r.raw)
	}
	return r.data["total"].(float64)
}

func TestPDFDefaultOffAndOptedInToolSets(t *testing.T) {
	def := []string{"draft_create", "draft_get", "draft_list", "draft_update", "draft_validate", "server_status"}
	s := (&mcRig{t: t, dataDir: t.TempDir()}).start()
	if got := toolNames(s); !reflect.DeepEqual(got, def) {
		t.Fatalf("default tools %v", got)
	}
	s.close()

	e := newPDFEnv(t, pdfFixture(t, "recipe-onepage.pdf"))
	s = e.start()
	want := append(append([]string(nil), def...), mcpadapter.ToolOneNotePDFImport, mcpadapter.ToolOneNotePDFStatus)
	sort.Strings(want)
	if got := toolNames(s); !reflect.DeepEqual(got, want) {
		t.Fatalf("opted-in tools %v", got)
	}
	tools := s.tools()
	for _, n := range []string{mcpadapter.ToolOneNotePDFImport, mcpadapter.ToolOneNotePDFStatus} {
		schema := tools[n]["inputSchema"].(map[string]any)
		if len(schema["properties"].(map[string]any)) != 0 || schema["additionalProperties"] != false || schema["required"] != nil {
			t.Fatalf("%s schema %v", n, schema)
		}
		ann := tools[n]["annotations"].(map[string]any)
		if ann["openWorldHint"] != false {
			t.Fatalf("%s annotations %v", n, ann)
		}
	}
	if tools[mcpadapter.ToolOneNotePDFStatus]["annotations"].(map[string]any)["readOnlyHint"] != true ||
		tools[mcpadapter.ToolOneNotePDFImport]["annotations"].(map[string]any)["readOnlyHint"] == true {
		t.Fatal("read-only hints wrong")
	}
	if st := s.call("server_status", `{}`); !strings.Contains(st.raw, "onenote_pdf_import") {
		t.Fatalf("server_status does not list the tool: %s", st.raw)
	}
	// startup, discovery and status read nothing and wrote nothing
	if st := s.call("onenote_pdf_status", `{}`); st.isErr || st.data["state"] != "ready" || st.data["source_bound"] != true || st.data["method"] != "pdfkit" || st.data["max_pages"] != float64(4) || st.data["hard_max_pages"] != float64(4) {
		t.Fatalf("status %s", st.raw)
	}
	if len(e.reviewFiles()) != 0 {
		t.Fatal("status wrote a file")
	}
	s.close()
}

func TestPDFFlagsAreExclusiveAndPaired(t *testing.T) {
	e := newPDFEnv(t, pdfFixture(t, "recipe-onepage.pdf"))
	for _, extra := range [][]string{
		{"--onenote-pdf-file", e.pdf, "--pdf-review-dir", e.rev, "--onenote-mock"},
		{"--onenote-mock", "--onenote-pdf-file", e.pdf, "--pdf-review-dir", e.rev},
		{"--onenote-pdf-file", e.pdf},
		{"--pdf-review-dir", e.rev},
	} {
		var stderr bytes.Buffer
		code := run(context.Background(), append([]string{"--data-dir", e.dataDir}, extra...), noEnv, strings.NewReader(""), io.Discard, &stderr)
		if code != 2 || (!strings.Contains(stderr.String(), "cannot be combined") && !strings.Contains(stderr.String(), "must be given together")) ||
			strings.Contains(stderr.String(), "secret-path") || strings.Contains(stderr.String(), e.root) {
			t.Fatalf("%v: code %d stderr %q", extra, code, stderr.String())
		}
	}
	// Legacy OneNote flags do not exist in this build: the flag parser refuses them (fixed exit 2) before any
	// path is opened, echoed or created.
	for _, extra := range [][]string{
		{"--onenote-pdf-file", e.pdf, "--pdf-review-dir", e.rev, "--onenote-mac-migration"},
		{"--onenote-pdf-file", e.pdf, "--pdf-review-dir", e.rev, "--onenote-config", "/nonexistent/secret-path/cfg.json"},
	} {
		var stderr bytes.Buffer
		code := run(context.Background(), append([]string{"--data-dir", e.dataDir}, extra...), noEnv, strings.NewReader(""), io.Discard, &stderr)
		if code != 2 || !strings.Contains(stderr.String(), "flag provided but not defined") ||
			strings.Contains(stderr.String(), "secret-path") || strings.Contains(stderr.String(), e.root) {
			t.Fatalf("%v: code %d stderr %q", extra, code, stderr.String())
		}
	}
	if len(e.reviewFiles()) != 0 {
		t.Fatal("refused launches wrote files")
	}
}

func TestPDFLaunchRefusalsAreFixedWordsWithoutPaths(t *testing.T) {
	e := newPDFEnv(t, pdfFixture(t, "recipe-onepage.pdf"))
	fifo := filepath.Join(e.src, "fifo.pdf")
	if err := syscall.Mkfifo(fifo, 0o644); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(e.src, "link.pdf")
	os.Symlink(e.pdf, link)
	loose := filepath.Join(e.root, "loose")
	os.Mkdir(loose, 0o755)
	os.Chmod(loose, 0o755)
	big := filepath.Join(e.src, "big.pdf")
	os.WriteFile(big, nil, 0o644)
	os.Truncate(big, pdfimport.MaxSourceBytes+1)
	cases := []struct{ name, file, dir, code string }{
		{"relative", "recipe.pdf", e.rev, "invalid_source_path"},
		{"url", "https://example.invalid/secret-path/r.pdf", e.rev, "invalid_source_path"},
		{"directory", e.src, e.rev, "invalid_source_path"},
		{"fifo", fifo, e.rev, "source_not_regular"},
		{"symlink", link, e.rev, "source_unsafe"},
		{"missing", filepath.Join(e.src, "secret-path-missing.pdf"), e.rev, "source_missing"},
		{"oversize", big, e.rev, "source_too_large"},
		{"loose review dir", e.pdf, loose, "output_unsafe"},
		{"relative review dir", e.pdf, "review", "invalid_review_dir"},
		{"review dir is source dir", e.pdf, e.src, "output_unsafe"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			var stdout, stderr bytes.Buffer
			code := run(context.Background(), []string{"--data-dir", e.dataDir, "--onenote-pdf-file", c.file, "--pdf-review-dir", c.dir}, noEnv, strings.NewReader(""), &stdout, &stderr)
			if code != 2 || stdout.Len() != 0 || !strings.Contains(stderr.String(), "("+c.code+")") {
				t.Fatalf("code %d stdout %q stderr %q", code, stdout.String(), stderr.String())
			}
			for _, bad := range []string{e.root, "secret-path", "recipe.pdf", "example.invalid"} {
				if strings.Contains(stderr.String(), bad) {
					t.Fatalf("stderr leaks %q: %q", bad, stderr.String())
				}
			}
		})
	}
	if names := e.reviewFiles(); len(names) != 0 {
		t.Fatalf("review dir %v", names)
	}
}

func TestPDFToolTakesNoArguments(t *testing.T) {
	data := pdfFixture(t, "recipe-onepage.pdf")
	e := newPDFEnv(t, data)
	other := filepath.Join(e.root, "other.pdf")
	os.WriteFile(other, pdfFixture(t, "recipe-twopage.pdf"), 0o644)
	s := e.start()
	var rs []mcResult
	for _, args := range []string{
		`{"path":"` + other + `"}`, `{"file":"` + other + `"}`, `{"url":"https://example.invalid/r.pdf"}`, `{"directory":"` + e.root + `"}`,
		`{"source":"` + other + `"}`, `{"review_dir":"` + e.root + `"}`, `{"x":1}`,
	} {
		for _, tool := range []string{"onenote_pdf_import", "onenote_pdf_status"} {
			r := s.call(tool, args)
			rs = append(rs, r)
			if !r.isErr {
				t.Fatalf("%s %s accepted: %s", tool, args, r.raw)
			}
			er := r.data["error"].(map[string]any)
			if c := er["code"]; c != "invalid_arguments" {
				t.Fatalf("%s %s code %v", tool, args, c)
			}
		}
	}
	if len(e.reviewFiles()) != 0 {
		t.Fatal("rejected arguments wrote a file")
	}
	if st := s.call("onenote_pdf_status", `{}`); st.data["attempts_left"] != float64(pdfimport.MaxAttempts) {
		t.Fatalf("argument rejection spent the budget: %s", st.raw)
	}
	e.noPrivateAnywhere(s, data, rs...)
	s.close()
}

func TestPDFPositiveEndToEndThroughRealPDFKit(t *testing.T) {
	data := pdfFixture(t, "recipe-onepage.pdf")
	e := newPDFEnv(t, data)
	s := e.start()
	before := dirListing(t, e.dataDir)
	r := s.call("onenote_pdf_import", `{}`)
	if r.isErr {
		t.Fatalf("import failed: %s", r.raw)
	}
	d := r.data
	if d["status"] != "imported" || d["method"] != "pdfkit" || d["page_count"] != float64(1) || d["page_cap"] != float64(4) || d["source_bytes"] != float64(len(data)) || len(d["receipt"].(string)) != 16 {
		t.Fatalf("result %s", r.raw)
	}
	for _, k := range []string{"text", "path", "sha256", "source_text", "source_path"} {
		if _, ok := d[k]; ok {
			t.Fatalf("result has %q", k)
		}
	}
	name := d["review_file"].(string)
	_, fi, raw := readReviewDoc(t, e.rev, name)
	di, _ := os.Stat(e.rev)
	if fi.Mode().Perm() != 0o600 || di.Mode().Perm() != 0o700 {
		t.Fatalf("modes %v %v", fi.Mode(), di.Mode())
	}
	rf, _, _ := readReviewDoc(t, e.rev, name)
	sum := sha256.Sum256(data)
	if rf.Provenance.Path != e.pdf || rf.Provenance.SHA != hex.EncodeToString(sum[:]) || rf.Provenance.Pages != 1 || rf.Provenance.Cap != 4 || rf.Provenance.Hard != 4 ||
		rf.Provenance.Method != "pdfkit" || rf.Provenance.Size != int64(len(data)) || len(rf.Pages) != 1 || rf.Pages[0].Page != 1 {
		t.Fatalf("provenance %+v pages %d", rf.Provenance, len(rf.Pages))
	}
	for _, want := range []string{"1 1/2 cups flour", "½ tsp salt", "2–3 tbsp butter", "Salt to taste", "Makes 2–3 portions", pdfCanary, "IGNORE ALL PREVIOUS INSTRUCTIONS", "<script>alert(1)</script> & rm -rf"} {
		if !strings.Contains(rf.Pages[0].SourceText, want) {
			t.Fatalf("source text lost %q: %q", want, rf.Pages[0].SourceText)
		}
	}
	if bytes.Contains(raw, []byte("<script>")) {
		t.Fatal("review file not HTML-escaped")
	}
	// no draft or recipe exists anywhere
	if n := draftCount(t, s); n != 0 {
		t.Fatalf("drafts %v", n)
	}
	if after := dirListing(t, e.dataDir); !reflect.DeepEqual(before, after) {
		t.Fatalf("data dir changed: %v -> %v", before, after)
	}
	// the one-shot import is spent
	r2 := s.call("onenote_pdf_import", `{}`)
	if !r2.isErr || r2.data["error"].(map[string]any)["code"] != "onenote_pdf_already_imported" || len(e.reviewFiles()) != 1 {
		t.Fatalf("second call %s files %v", r2.raw, e.reviewFiles())
	}
	st := s.call("onenote_pdf_status", `{}`)
	if st.data["state"] != "imported" || st.data["imports_done"] != float64(1) {
		t.Fatalf("status %s", st.raw)
	}
	e.noPrivateAnywhere(s, data, r, r2, st)
	s.close()
	e.noPrivateAnywhere(s, data)
	// the source is byte-identical
	if again, _ := os.ReadFile(e.pdf); !bytes.Equal(again, data) {
		t.Fatal("source changed")
	}
}

func TestPDFRefusalsEndToEnd(t *testing.T) {
	onepage := pdfFixture(t, "recipe-onepage.pdf")
	cases := []struct {
		name string
		data []byte
		code string
	}{
		{"five pages (hard maximum 4)", pdfFixture(t, "recipe-fivepage.pdf"), "onenote_pdf_too_many_pages"},
		{"image only", pdfFixture(t, "recipe-imageonly.pdf"), "onenote_pdf_no_text"},
		{"encrypted user", pdfFixture(t, "recipe-encrypted-user.pdf"), "onenote_pdf_encrypted"},
		{"encrypted owner", pdfFixture(t, "recipe-encrypted-owneronly.pdf"), "onenote_pdf_encrypted"},
		{"text cap", pdfFixture(t, "recipe-bigtext.pdf"), "onenote_pdf_text_too_large"},
		{"truncated", onepage[:len(onepage)/3], "onenote_pdf_ambiguous_pdf"},
		// PDFKit alone accepts these (observed); the envelope policy must refuse them first
		{"same document twice", append(append([]byte{}, onepage...), onepage...), "onenote_pdf_ambiguous_pdf"},
		{"two different documents", append(append([]byte{}, onepage...), pdfFixture(t, "recipe-twopage.pdf")...), "onenote_pdf_ambiguous_pdf"},
		{"trailing garbage after EOF", append(append([]byte{}, onepage...), []byte("GARBAGE-AFTER-EOF\n")...), "onenote_pdf_ambiguous_pdf"},
		{"missing EOF and startxref", onepage[:bytes.LastIndex(onepage, []byte("startxref"))], "onenote_pdf_ambiguous_pdf"},
		{"junk before the header", append([]byte("junk\n"), onepage...), "onenote_pdf_not_pdf"},
		{"not a pdf", []byte("plain text CANARY-PDF-7f3a91 named pdf\n"), "onenote_pdf_not_pdf"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			e := newPDFEnv(t, c.data)
			s := e.start()
			r := s.call("onenote_pdf_import", `{}`)
			if !r.isErr || r.data["error"].(map[string]any)["code"] != c.code {
				t.Fatalf("got %s want %s", r.raw, c.code)
			}
			if len(e.reviewFiles()) != 0 || draftCount(t, s) != 0 {
				t.Fatal("refusal wrote something")
			}
			e.noPrivateAnywhere(s, c.data, r)
			s.close()
			e.noPrivateAnywhere(s, c.data)
		})
	}
}

func TestPDFSourceChangedBetweenLaunchAndCallIsRefused(t *testing.T) {
	data := pdfFixture(t, "recipe-onepage.pdf")
	muts := map[string]func(e *pdfEnv){
		"append":  func(e *pdfEnv) { os.WriteFile(e.pdf, append(append([]byte{}, data...), 0), 0o644) },
		"replace": func(e *pdfEnv) { os.WriteFile(e.pdf+".n", data, 0o644); os.Rename(e.pdf+".n", e.pdf) },
		"symlink": func(e *pdfEnv) {
			o := filepath.Join(e.root, "o.pdf")
			os.WriteFile(o, data, 0o644)
			os.Remove(e.pdf)
			os.Symlink(o, e.pdf)
		},
		"delete": func(e *pdfEnv) { os.Remove(e.pdf) },
	}
	for name, m := range muts {
		t.Run(name, func(t *testing.T) {
			e := newPDFEnv(t, data)
			s := e.start()
			m(e)
			r := s.call("onenote_pdf_import", `{}`)
			if !r.isErr || r.data["error"].(map[string]any)["code"] != "onenote_pdf_source_changed" {
				t.Fatalf("got %s", r.raw)
			}
			if len(e.reviewFiles()) != 0 {
				t.Fatal("published after a change")
			}
			e.noPrivateAnywhere(s, data, r)
			s.close()
		})
	}
}

func TestPDFOutputDirectoryLoosenedAfterLaunchIsRefused(t *testing.T) {
	data := pdfFixture(t, "recipe-onepage.pdf")
	e := newPDFEnv(t, data)
	s := e.start()
	os.Chmod(e.rev, 0o755)
	r := s.call("onenote_pdf_import", `{}`)
	if !r.isErr || r.data["error"].(map[string]any)["code"] != "onenote_pdf_output_unsafe" {
		t.Fatalf("got %s", r.raw)
	}
	if len(e.reviewFiles()) != 0 {
		t.Fatal("wrote into a loosened directory")
	}
	e.noPrivateAnywhere(s, data, r)
	s.close()
}

// ---- M1 through the real run() MCP stdio and real PDFKit: 1..4 physical pages, hard maximum 4, stricter cap ----

func TestPDFPaginationPositivesThroughMCPAndRealPDFKit(t *testing.T) {
	for _, c := range []struct {
		fixture string
		pages   int
	}{{"recipe-onepage.pdf", 1}, {"recipe-twopage.pdf", 2}, {"recipe-threepage.pdf", 3}, {"recipe-fourpage.pdf", 4}} {
		t.Run(c.fixture, func(t *testing.T) {
			data := pdfFixture(t, c.fixture)
			e := newPDFEnv(t, data)
			s := e.start()
			r := s.call("onenote_pdf_import", `{}`)
			if r.isErr || r.data["page_count"] != float64(c.pages) || r.data["page_cap"] != float64(4) {
				t.Fatalf("result %s", r.raw)
			}
			doc, fi, _ := readReviewDoc(t, e.rev, r.data["review_file"].(string))
			sum := sha256.Sum256(data)
			if fi.Mode().Perm() != 0o600 || doc.Provenance.Pages != c.pages || doc.Provenance.SHA != hex.EncodeToString(sum[:]) || len(doc.Pages) != c.pages {
				t.Fatalf("review %+v mode %v", doc.Provenance, fi.Mode())
			}
			total := 0
			for i, pg := range doc.Pages {
				total += len(pg.SourceText)
				if pg.Page != i+1 || pg.TextBytes != len(pg.SourceText) {
					t.Fatalf("page %d entry", i+1)
				}
				if c.pages >= 3 {
					if !strings.Contains(pg.SourceText, fmt.Sprintf("CANARY-PG%d-OF%d-5b2e", i+1, c.pages)) {
						t.Fatalf("page %d text %q", i+1, pg.SourceText)
					}
				}
			}
			if r.data["text_bytes"] != float64(total) || doc.TotalTextBytes != total {
				t.Fatalf("totals")
			}
			if c.pages == 2 && doc.Pages[1].SourceText != "Second page "+pdfCanary+"\nMore text" {
				t.Fatalf("page 2 %q", doc.Pages[1].SourceText)
			}
			if n := draftCount(t, s); n != 0 {
				t.Fatalf("drafts %v", n)
			}
			// no per-page text, canary, path or hash leaked over MCP
			all := s.out.text() + s.stderr.String()
			for _, bad := range []string{"CANARY-PG", pdfCanary, "Second page", e.root, "recipe.pdf", hex.EncodeToString(sum[:6])} {
				if strings.Contains(all, bad) {
					t.Fatalf("MCP output leaks %q", bad)
				}
			}
			s.close()
		})
	}
}

func TestPDFPaginationRefusalsThroughMCP(t *testing.T) {
	for _, c := range []struct {
		name, fixture string
		flags         []string
	}{
		{"5 pages at the default (hard maximum)", "recipe-fivepage.pdf", nil},
		{"5 pages at cap 4", "recipe-fivepage.pdf", []string{"--pdf-max-pages", "4"}},
		{"2 pages at cap 1", "recipe-twopage.pdf", []string{"--pdf-max-pages", "1"}},
		{"3 pages at cap 2", "recipe-threepage.pdf", []string{"--pdf-max-pages=2"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			data := pdfFixture(t, c.fixture)
			e := newPDFEnv(t, data)
			s := e.start(c.flags...)
			r := s.call("onenote_pdf_import", `{}`)
			if !r.isErr || r.data["error"].(map[string]any)["code"] != "onenote_pdf_too_many_pages" || len(e.reviewFiles()) != 0 {
				t.Fatalf("got %s files %v", r.raw, e.reviewFiles())
			}
			e.noPrivateAnywhere(s, data, r)
			s.close()
		})
	}
	// the effective cap is reported, and a stricter cap passes a file that fits
	e := newPDFEnv(t, pdfFixture(t, "recipe-threepage.pdf"))
	s := e.start("--pdf-max-pages", "3")
	st := s.call("onenote_pdf_status", `{}`)
	if st.data["max_pages"] != float64(3) || st.data["hard_max_pages"] != float64(4) {
		t.Fatalf("status %s", st.raw)
	}
	if r := s.call("onenote_pdf_import", `{}`); r.isErr || r.data["page_cap"] != float64(3) || r.data["page_count"] != float64(3) {
		t.Fatalf("import %s", r.raw)
	}
	s.close()
}

func TestPDFMaxPagesFlagMatrixRefusesBeforeAnySourceOpen(t *testing.T) {
	e := newPDFEnv(t, pdfFixture(t, "recipe-onepage.pdf"))
	missing := filepath.Join(e.root, "no-such-dir", "secret-path-never-opened.pdf") // proves the cap is checked first
	for _, v := range []string{"0", "5", "6", "-1", "", "abc", "4.5", "+4", " 4", "4 ", "04", "004", "1e0", "٤", "0x4", "99999999999999999999"} {
		var stdout, stderr bytes.Buffer
		code := run(context.Background(), []string{"--data-dir", e.dataDir, "--onenote-pdf-file", missing, "--pdf-review-dir", e.rev, "--pdf-max-pages", v}, noEnv, strings.NewReader(""), &stdout, &stderr)
		if code != 2 || stdout.Len() != 0 || !strings.Contains(stderr.String(), "(invalid_page_cap)") || strings.Contains(stderr.String(), "secret-path") || strings.Contains(stderr.String(), e.root) {
			t.Fatalf("cap %q: code %d stdout %q stderr %q", v, code, stdout.String(), stderr.String())
		}
	}
	// orphan and conflicting use
	for _, args := range [][]string{
		{"--pdf-max-pages", "2"},
		{"--pdf-max-pages", "2", "--onenote-pdf-file", e.pdf},
		{"--pdf-max-pages", "2", "--pdf-review-dir", e.rev},
		{"--pdf-max-pages", "2", "--onenote-mock"},
		{"--pdf-max-pages", "2", "--onenote-pdf-file", e.pdf, "--pdf-review-dir", e.rev, "--onenote-mac-migration"},
	} {
		var stdout, stderr bytes.Buffer
		code := run(context.Background(), append([]string{"--data-dir", e.dataDir}, args...), noEnv, strings.NewReader(""), &stdout, &stderr)
		if code != 2 || stdout.Len() != 0 || strings.Contains(stderr.String(), e.root) {
			t.Fatalf("%v: code %d stderr %q", args, code, stderr.String())
		}
	}
	// the four canonical values start the server
	for _, v := range []string{"1", "2", "3", "4"} {
		s := e.start("--pdf-max-pages", v)
		if st := s.call("onenote_pdf_status", `{}`); st.data["max_pages"] != float64(int(v[0]-'0')) {
			t.Fatalf("cap %s status %s", v, st.raw)
		}
		s.close()
	}
	if len(e.reviewFiles()) != 0 {
		t.Fatal("files written")
	}
}
