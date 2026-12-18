//go:build darwin

package pdfimport

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"

	"golang.org/x/sys/unix"
)

// ---- M1: 1..4 physical pages from ONE file; hard maximum 4; cap checked before any page is read ----

// wantPageText mirrors tools/onenote-pdf-import/gen-fixtures.swift pageLines for the pagination fixtures.
func pageCanary(k, n int) string { return fmt.Sprintf("CANARY-PG%d-OF%d-5b2e", k, n) }

func reviewPages(t *testing.T, m map[string]any) []map[string]any {
	t.Helper()
	var out []map[string]any
	for _, p := range m["pages"].([]any) {
		out = append(out, p.(map[string]any))
	}
	return out
}

func TestPaginationPositivesExactPerPageThroughRealPDFKit(t *testing.T) {
	needPDFKit(t)
	for _, c := range []struct {
		fixture string
		pages   int
		blank   int // 1-based blank page, 0 none
	}{{"recipe-onepage.pdf", 1, 0}, {"recipe-twopage.pdf", 2, 0}, {"recipe-threepage.pdf", 3, 0}, {"recipe-fourpage.pdf", 4, 0}, {"recipe-threepage-blank-middle.pdf", 3, 2}} {
		t.Run(c.fixture, func(t *testing.T) {
			data := fixture(t, c.fixture)
			e := newEnv(t, data)
			res, err := imp(t, e.importer())
			if err != nil {
				t.Fatal(err)
			}
			if res.PageCount != c.pages || res.PageCap != 4 {
				t.Fatalf("result %+v", res)
			}
			m, fi, raw := readReview(t, e.revDir)
			if fi.Mode().Perm() != 0o600 {
				t.Fatalf("mode %v", fi.Mode())
			}
			sum := sha256.Sum256(data)
			prov := m["provenance"].(map[string]any)
			if prov["page_count"] != float64(c.pages) || prov["page_cap"] != float64(4) || prov["hard_max_pages"] != float64(4) ||
				prov["source_sha256"] != hex.EncodeToString(sum[:]) || prov["method"] != "pdfkit" {
				t.Fatalf("provenance %v", prov)
			}
			pgs := reviewPages(t, m)
			if len(pgs) != c.pages {
				t.Fatalf("pages %d want %d", len(pgs), c.pages)
			}
			total := 0
			for i, pg := range pgs {
				txt := pg["source_text"].(string)
				total += len(txt)
				if pg["page"] != float64(i+1) || pg["text_bytes"] != float64(len(txt)) {
					t.Fatalf("page entry %v", pg)
				}
				psum := sha256.Sum256([]byte(txt))
				if pg["text_sha256"] != hex.EncodeToString(psum[:]) {
					t.Fatalf("page %d text sha", i+1)
				}
				switch {
				case c.blank == i+1:
					if txt != "" {
						t.Fatalf("blank page %d has text %q", i+1, txt)
					}
				case c.fixture == "recipe-onepage.pdf":
					if !strings.Contains(txt, canaryText) || !strings.Contains(txt, "1 1/2 cups flour") {
						t.Fatalf("page 1 text %q", txt)
					}
				case c.fixture == "recipe-twopage.pdf":
					if i == 1 && txt != "Second page "+canaryText+"\nMore text" {
						t.Fatalf("page 2 text %q", txt)
					}
				default:
					// exact per-page text: its own canary, never another page's
					if !strings.Contains(txt, pageCanary(i+1, c.pages)) || !strings.Contains(txt, fmt.Sprintf("Step %d: item-%d to taste", i+1, i+1)) {
						t.Fatalf("page %d text %q", i+1, txt)
					}
					for k := 1; k <= c.pages; k++ {
						if k != i+1 && strings.Contains(txt, pageCanary(k, c.pages)) {
							t.Fatalf("page %d carries page %d's text (order or merge)", i+1, k)
						}
					}
					if i == 0 && (!strings.Contains(txt, "Makes 2–3 portions") || !strings.Contains(txt, "½ tsp salt") || !strings.Contains(txt, "1 1/2 cups flour")) {
						t.Fatalf("page 1 quantities %q", txt)
					}
				}
			}
			if m["total_text_bytes"] != float64(total) || res.TextBytes != total {
				t.Fatalf("totals %v %d %d", m["total_text_bytes"], res.TextBytes, total)
			}
			if _, ok := m["source_text"]; ok {
				t.Fatal("combined text field present")
			}
			if !bytes.Contains(raw, []byte("pages_note")) {
				t.Fatal("pages_note missing")
			}
		})
	}
}

func TestPaginationRefusalsAtDefaultAndStricterCaps(t *testing.T) {
	needPDFKit(t)
	for _, c := range []struct {
		name, fixture string
		cap           int // 0 = default 4
		want          string
	}{
		{"5 pages at the default", "recipe-fivepage.pdf", 0, CodeTooManyPages},
		{"5 pages at cap 4", "recipe-fivepage.pdf", 4, CodeTooManyPages},
		{"2 pages at cap 1", "recipe-twopage.pdf", 1, CodeTooManyPages},
		{"3 pages at cap 2", "recipe-threepage.pdf", 2, CodeTooManyPages},
		{"4 pages at cap 3", "recipe-fourpage.pdf", 3, CodeTooManyPages},
		{"1 page at cap 1 passes", "recipe-onepage.pdf", 1, ""},
		{"3 pages at cap 3 passes", "recipe-threepage.pdf", 3, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := newEnv(t, fixture(t, c.fixture))
			i := e.importer(func(cf *Config) { cf.MaxPages = c.cap })
			_, err := imp(t, i)
			if c.want == "" {
				if err != nil {
					t.Fatal(err)
				}
				return
			}
			wantCode(t, err, c.want)
			if strings.Contains(err.Error(), canaryText) || len(listDir(t, e.revDir)) != 0 {
				t.Fatalf("leak or output: %v %v", err, listDir(t, e.revDir))
			}
		})
	}
}

func TestInvalidPageCapIsRefusedBeforeAnythingIsOpened(t *testing.T) {
	for _, n := range []int{-1, 5, 6, 100} {
		// the source and review dir do not exist: only the cap can be the reason
		_, err := New(Config{File: "/nonexistent-src/x.pdf", ReviewDir: "/nonexistent-rev", MaxPages: n, Extractor: okExtractor{"x"}})
		wantCode(t, err, CodeInvalidPageCap)
	}
	needPDFKit(t)
	e := newEnv(t, fixture(t, "recipe-onepage.pdf"))
	for _, n := range []int{0, 1, 2, 3, 4} {
		i, err := New(e.cfg(func(c *Config) { c.MaxPages = n }))
		must(t, err)
		want := n
		if n == 0 {
			want = DefaultMaxPages
		}
		if i.Status().MaxPages != want || i.Status().HardMaxPages != 4 {
			t.Fatalf("cap %d status %+v", n, i.Status())
		}
		i.Close()
	}
}

type workerReply struct {
	V         int      `json:"v"`
	Code      string   `json:"code"`
	Pages     int      `json:"pages"`
	Cap       int      `json:"cap"`
	PageTexts []string `json:"page_texts"`
}

func runWorkerOn(t *testing.T, stdin []byte) workerReply {
	t.Helper()
	var out, errb bytes.Buffer
	if code := RunWorker(bytes.NewReader(stdin), &out, &errb); code != 0 || errb.Len() != 0 {
		t.Fatalf("worker exit %d stderr %q", code, errb.String())
	}
	var r workerReply
	must(t, json.Unmarshal(out.Bytes(), &r))
	return r
}

func TestWorkerValidatesTheCapItself(t *testing.T) {
	needPDFKit(t)
	pdf := fixture(t, "recipe-twopage.pdf")
	for _, hdr := range []string{"", "cap=0\n", "cap=5\n", "cap=9\n", "cap=04\n", "cap=-1\n", "cap=+4\n", "cap= 4\n", "cap=4", "cap=4\r\n", "CAP=4\n", "cap=\n", "cap=44\n"} {
		r := runWorkerOn(t, append([]byte(hdr), pdf...))
		if r.Code != CodeInvalidPageCap || r.PageTexts != nil || r.Pages != 0 {
			t.Fatalf("header %q: %+v", hdr, r)
		}
	}
	if r := runWorkerOn(t, append([]byte("cap=4\n"), pdf...)); r.Code != "" || r.Pages != 2 || len(r.PageTexts) != 2 || r.Cap != 4 {
		t.Fatalf("cap 4: %+v", r)
	}
	r := runWorkerOn(t, append([]byte("cap=1\n"), pdf...))
	if r.Code != CodeTooManyPages || r.Pages != 2 || r.PageTexts != nil || r.Cap != 1 {
		t.Fatalf("cap 1: %+v", r)
	}
	// the parent also refuses to even start a worker for an invalid cap
	ce, err := NewChildExtractor()
	must(t, err)
	for _, n := range []int{0, 5, -1} {
		_, err := ce.Extract(context.Background(), pdf, n)
		wantCode(t, err, CodeInvalidPageCap)
	}
	_, err = ce.Extract(context.Background(), pdf, 1)
	wantCode(t, err, CodeTooManyPages)
}

// The PDFKit proof counters (never serialized): no pageAtIndex: and no PDFPage.string before the cap check.
func TestNoPageIsReadBeforeTheCapCheck(t *testing.T) {
	needPDFKit(t)
	for _, c := range []struct {
		fixture                 string
		cap                     int
		code                    string
		pages, pageCalls, reads int
	}{
		{"recipe-fivepage.pdf", 4, CodeTooManyPages, 5, 0, 0},
		{"recipe-threepage.pdf", 2, CodeTooManyPages, 3, 0, 0},
		{"recipe-twopage.pdf", 1, CodeTooManyPages, 2, 0, 0},
		{"recipe-threepage.pdf", 3, "", 3, 3, 3},
		{"recipe-onepage.pdf", 1, "", 1, 1, 1},
		{"recipe-encrypted-user.pdf", 4, CodeEncrypted, 0, 0, 0},
		{"recipe-onepage.pdf", 0, CodeInvalidPageCap, 0, 0, 0},
		{"recipe-onepage.pdf", 5, CodeInvalidPageCap, 0, 0, 0},
	} {
		r := extractPDFKit(fixture(t, c.fixture), c.cap)
		if r.code != c.code || r.pages != c.pages || r.pageCalls != c.pageCalls || r.stringReads != c.reads {
			t.Fatalf("%s cap %d: %+v", c.fixture, c.cap, r)
		}
		if c.code == "" && len(r.texts) != c.pages {
			t.Fatalf("texts %d", len(r.texts))
		}
	}
}

// ---- F-LOCAL: MNT_LOCAL and SF_DATALESS, through narrow test seams ----

func keyOfFD(fd int) (fileKey, bool) {
	var st unix.Stat_t
	if unix.Fstat(fd, &st) != nil {
		return fileKey{}, false
	}
	return fileKey{dev: int64(st.Dev), ino: st.Ino}, true
}

// notLocalFor makes fstatfs report "not local" for the one inode key and passes every other descriptor through.
func notLocalFor(t *testing.T, key *fileKey) {
	t.Helper()
	orig := fstatfsFn
	t.Cleanup(func() { fstatfsFn = orig })
	fstatfsFn = func(fd int, sfs *unix.Statfs_t) error {
		err := orig(fd, sfs)
		if k, ok := keyOfFD(fd); ok && key != nil && k == *key {
			sfs.Flags &^= unix.MNT_LOCAL
		}
		return err
	}
}

func datalessFor(t *testing.T, key *fileKey) {
	t.Helper()
	statFlagsHook = func(fd int, flags uint32) uint32 {
		if k, ok := keyOfFD(fd); ok && key != nil && k == *key {
			return flags | unix.SF_DATALESS
		}
		return flags
	}
	t.Cleanup(func() { statFlagsHook = nil })
}

func inodeKey(t *testing.T, path string) *fileKey {
	t.Helper()
	var st unix.Stat_t
	must(t, unix.Stat(path, &st))
	return &fileKey{dev: int64(st.Dev), ino: st.Ino}
}

func TestRealTempFilesystemReportsLocalAndPassesThrough(t *testing.T) {
	dir := realTemp(t)
	fd, err := unix.Open(dir, unix.O_RDONLY|unix.O_DIRECTORY, 0)
	must(t, err)
	defer unix.Close(fd)
	var sfs unix.Statfs_t
	must(t, unix.Fstatfs(fd, &sfs))
	if sfs.Flags&unix.MNT_LOCAL == 0 {
		t.Skip("this temp filesystem does not report MNT_LOCAL")
	}
	must(t, localCheck(fd))
	// a hook for some OTHER inode changes nothing
	other := &fileKey{dev: 1, ino: 1}
	notLocalFor(t, other)
	must(t, localCheck(fd))
	// fstatfs failure fails closed
	fstatfsFn = func(int, *unix.Statfs_t) error { return unix.EIO }
	wantCode(t, localCheck(fd), CodeNotLocal)
}

func TestNotLocalSourceOrReviewDirIsRefusedAtBind(t *testing.T) {
	needPDFKit(t)
	e := newEnv(t, fixture(t, "recipe-onepage.pdf"))
	notLocalFor(t, inodeKey(t, e.revDir))
	_, err := New(e.cfg())
	wantCode(t, err, CodeNotLocal)
	if strings.Contains(err.Error(), e.root) {
		t.Fatal("path in message")
	}
	notLocalFor(t, inodeKey(t, e.pdf))
	_, err = bindSource(e.pdf)
	wantCode(t, err, CodeNotLocal)
}

func TestDatalessSourceIsRefusedAtBind(t *testing.T) {
	needPDFKit(t)
	e := newEnv(t, fixture(t, "recipe-onepage.pdf"))
	datalessFor(t, inodeKey(t, e.pdf))
	_, err := New(e.cfg())
	wantCode(t, err, CodeNotLocal)
}

func TestLocalnessChangeAfterBindIsRefusedAtEveryVerifyAndPublish(t *testing.T) {
	needPDFKit(t)
	data := fixture(t, "recipe-onepage.pdf")
	for _, c := range []struct{ name, phase, what string }{
		{"source not local before import", "before", "source"},
		{"source not local after snapshot", "snapshot", "source"},
		{"source not local after extraction", "extract", "source"},
		{"source dataless before import", "before", "dataless"},
		{"source dataless after snapshot", "snapshot", "dataless"},
		{"source dataless after extraction", "extract", "dataless"},
		{"review dir not local before import", "before", "review"},
		{"review dir not local just before publish", "extract", "review"},
	} {
		t.Run(c.name, func(t *testing.T) {
			e := newEnv(t, data)
			var target fileKey
			flip := func() {
				switch c.what {
				case "source":
					k := *inodeKey(t, e.pdf)
					target = k
					notLocalFor(t, &target)
				case "dataless":
					k := *inodeKey(t, e.pdf)
					target = k
					datalessFor(t, &target)
				case "review":
					k := *inodeKey(t, e.revDir)
					target = k
					notLocalFor(t, &target)
				}
			}
			var hooks *Hooks
			switch c.phase {
			case "snapshot":
				hooks = &Hooks{AfterSnapshot: flip}
			case "extract":
				hooks = &Hooks{AfterExtract: flip}
			}
			i := e.importer(func(cf *Config) { cf.Hooks = hooks })
			if c.phase == "before" {
				flip()
			}
			_, err := imp(t, i)
			wantCode(t, err, CodeNotLocal)
			if got := listDir(t, e.revDir); len(got) != 0 {
				t.Fatalf("published or left %v", got)
			}
			if strings.Contains(err.Error(), e.root) {
				t.Fatal("path in message")
			}
		})
	}
}

var _ = os.Getpid
