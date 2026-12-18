//go:build darwin

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Real-process proof: a cgo-built mealplanner-mcp binary (real PDFKit, real worker re-exec, real stdio), and
// the CGO_ENABLED=0 binary, which must refuse the feature at launch. Synthetic PDFs only.

var (
	cgoBinOnce sync.Once
	cgoBinPath string
	cgoBinErr  string
)

func cgoBinary(t *testing.T) string {
	t.Helper()
	cgoBinOnce.Do(func() {
		dir, err := os.MkdirTemp("", "pdfimport-r2-native-testbuild-") // task-named and deliberately NOT removed (no-deletion rule); each run leaves one build
		if err != nil {
			cgoBinErr = err.Error()
			return
		}
		cgoBinPath = filepath.Join(dir, "mealplanner-mcp")
		cmd := exec.Command("go", "build", "-o", cgoBinPath, ".")
		cmd.Env = append(os.Environ(), "CGO_ENABLED=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			cgoBinErr = "cgo build failed: " + err.Error() + "\n" + string(out)
		}
	})
	if cgoBinErr != "" {
		t.Fatal(cgoBinErr)
	}
	return cgoBinPath
}

// runBin runs bin with args, feeds stdin and returns stdout, stderr and the exit code.
func runBin(t *testing.T, bin, stdin string, args ...string) (string, string, int) {
	t.Helper()
	cmd := exec.Command(bin, args...)
	cmd.Stdin = strings.NewReader(stdin)
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	done := make(chan error, 1)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { done <- cmd.Wait() }()
	select {
	case <-done:
	case <-time.After(60 * time.Second):
		cmd.Process.Kill()
		t.Fatal("process did not exit")
	}
	return out.String(), errb.String(), cmd.ProcessState.ExitCode()
}

func frames(t *testing.T, stdout string) map[int]map[string]any {
	t.Helper()
	resp := map[int]map[string]any{}
	for _, line := range strings.Split(strings.TrimSpace(stdout), "\n") {
		if line == "" {
			continue
		}
		var m map[string]any
		if err := json.Unmarshal([]byte(line), &m); err != nil {
			t.Fatalf("stdout carries a non-JSON line (%d bytes)", len(line))
		}
		if id, ok := m["id"].(float64); ok {
			resp[int(id)] = m
		}
	}
	return resp
}

func toolCallFrame(id int, name string) string {
	b, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": id, "method": "tools/call", "params": map[string]any{"name": name, "arguments": map[string]any{}}})
	return string(b) + "\n"
}

func TestPDFNativeBinaryEndToEndAndPrivacy(t *testing.T) {
	bin := cgoBinary(t)
	for _, c := range []struct {
		name, fixture string
		flags         []string
		wantCode      string
		wantPages     int
	}{
		{"1 page", "recipe-onepage.pdf", nil, "", 1},
		{"2 pages", "recipe-twopage.pdf", nil, "", 2},
		{"3 pages", "recipe-threepage.pdf", nil, "", 3},
		{"4 pages", "recipe-fourpage.pdf", nil, "", 4},
		{"3 pages blank middle", "recipe-threepage-blank-middle.pdf", nil, "", 3},
		{"3 pages at cap 3", "recipe-threepage.pdf", []string{"--pdf-max-pages", "3"}, "", 3},
		{"5 pages at the default", "recipe-fivepage.pdf", nil, "onenote_pdf_too_many_pages", 0},
		{"2 pages at cap 1", "recipe-twopage.pdf", []string{"--pdf-max-pages", "1"}, "onenote_pdf_too_many_pages", 0},
		{"image only", "recipe-imageonly.pdf", nil, "onenote_pdf_no_text", 0},
		{"encrypted", "recipe-encrypted-user.pdf", nil, "onenote_pdf_encrypted", 0},
		{"truncated", "recipe-onepage.pdf", nil, "onenote_pdf_ambiguous_pdf", 0},
		{"same document twice", "recipe-onepage.pdf", nil, "onenote_pdf_ambiguous_pdf", 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			data := pdfFixture(t, c.fixture)
			switch c.name {
			case "truncated":
				data = data[:len(data)/3]
			case "same document twice":
				data = append(append([]byte{}, data...), data...)
			}
			e := newPDFEnv(t, data)
			in := initFrames + toolCallFrame(3, "onenote_pdf_import") + toolCallFrame(4, "onenote_pdf_status") + toolCallFrame(5, "draft_list")
			args := append([]string{"--data-dir", e.dataDir, "--onenote-pdf-file", e.pdf, "--pdf-review-dir", e.rev}, c.flags...)
			stdout, stderr, code := runBin(t, bin, in, args...)
			if code != 0 {
				t.Fatalf("exit %d, stderr %d bytes", code, len(stderr))
			}
			resp := frames(t, stdout)
			res := resp[3]["result"].(map[string]any)
			sc, _ := res["structuredContent"].(map[string]any)
			if c.wantCode == "" {
				if res["isError"] == true || sc["status"] != "imported" || sc["method"] != "pdfkit" || sc["page_count"] != float64(c.wantPages) {
					t.Fatalf("import %v", res)
				}
				names := e.reviewFiles()
				if len(names) != 1 || names[0] != sc["review_file"] {
					t.Fatalf("files %v", names)
				}
				doc, fi, _ := readReviewDoc(t, e.rev, names[0])
				sum := sha256.Sum256(data)
				if fi.Mode().Perm() != 0o600 || doc.Provenance.Pages != c.wantPages || doc.Provenance.SHA != hex.EncodeToString(sum[:]) || doc.Provenance.Method != "pdfkit" ||
					doc.Provenance.Path != e.pdf || doc.Provenance.Hard != 4 || len(doc.Pages) != c.wantPages {
					t.Fatalf("review %+v mode %v", doc.Provenance, fi.Mode())
				}
				for i, pg := range doc.Pages {
					if pg.Page != i+1 {
						t.Fatalf("page order")
					}
					if c.wantPages >= 3 && c.name != "3 pages blank middle" && !strings.Contains(pg.SourceText, fmt.Sprintf("CANARY-PG%d-OF%d-5b2e", i+1, c.wantPages)) {
						t.Fatalf("page %d text %q", i+1, pg.SourceText)
					}
				}
				if c.name == "3 pages blank middle" && doc.Pages[1].SourceText != "" {
					t.Fatalf("blank page not kept blank: %q", doc.Pages[1].SourceText)
				}
				if c.fixture == "recipe-onepage.pdf" && !strings.Contains(doc.Pages[0].SourceText, "½ tsp salt") {
					t.Fatalf("text %q", doc.Pages[0].SourceText)
				}
			} else if res["isError"] != true || sc["error"].(map[string]any)["code"] != c.wantCode || len(e.reviewFiles()) != 0 {
				t.Fatalf("want %s: %v files %v", c.wantCode, res, e.reviewFiles())
			}
			if dl := resp[5]["result"].(map[string]any)["structuredContent"].(map[string]any); dl["total"] != float64(0) {
				t.Fatalf("drafts exist: %v", dl)
			}
			// nothing private on the real stdout or stderr (PDFKit/CoreGraphics diagnostics included)
			s := &mcServer{out: &mcOut{}, stderr: bytes.NewBufferString(stderr)}
			s.out.all.WriteString(stdout)
			e.noPrivateAnywhere(s, data)
			for _, bad := range []string{"CANARY-PG", "Second page", "Step 1:"} {
				if strings.Contains(stdout+stderr, bad) {
					t.Fatalf("native stdout/stderr leaks %q", bad)
				}
			}
		})
	}
}

func TestPDFNativeMaxPagesFlagMatrixExitsTwoWithoutOpeningTheSource(t *testing.T) {
	bin := cgoBinary(t)
	e := newPDFEnv(t, pdfFixture(t, "recipe-onepage.pdf"))
	missing := filepath.Join(e.root, "no-such-dir", "secret-path-never-opened.pdf")
	for _, v := range []string{"0", "5", "-1", "", "abc", "4.5", "+4", " 4", "04"} {
		stdout, stderr, code := runBin(t, bin, "", "--data-dir", e.dataDir, "--onenote-pdf-file", missing, "--pdf-review-dir", e.rev, "--pdf-max-pages", v)
		if code != 2 || stdout != "" || !strings.Contains(stderr, "(invalid_page_cap)") || strings.Contains(stderr, "secret-path") {
			t.Fatalf("cap %q: code %d stderr %q", v, code, stderr)
		}
	}
	for _, args := range [][]string{{"--pdf-max-pages", "2"}, {"--pdf-max-pages", "2", "--onenote-pdf-file", e.pdf}, {"--pdf-max-pages", "2", "--onenote-mock"}} {
		stdout, stderr, code := runBin(t, bin, "", append([]string{"--data-dir", e.dataDir}, args...)...)
		if code != 2 || stdout != "" || strings.Contains(stderr, e.root) {
			t.Fatalf("%v: code %d stderr %q", args, code, stderr)
		}
	}
}

func TestPDFNativeLaunchRefusalsExitCodeTwo(t *testing.T) {
	cgoBin := cgoBinary(t)
	e := newPDFEnv(t, pdfFixture(t, "recipe-onepage.pdf"))
	for _, bin := range []string{cgoBin} {
		for _, args := range [][]string{
			{"--onenote-pdf-file", "relative.pdf", "--pdf-review-dir", e.rev},
			{"--onenote-pdf-file", e.src, "--pdf-review-dir", e.rev},
			{"--onenote-pdf-file", e.pdf},
			{"--onenote-pdf-file", e.pdf, "--pdf-review-dir", e.rev, "--onenote-mock"},
			{"--internal-pdf-extract-worker", "--data-dir", e.dataDir},
			{"--onenote-pdf-file", e.pdf, "--pdf-review-dir", e.rev, "--pdf-max-pages", "5"},
		} {
			stdout, stderr, code := runBin(t, bin, "", append([]string{"--data-dir", e.dataDir}, args...)...)
			if code != 2 || stdout != "" || strings.Contains(stderr, e.root) {
				t.Fatalf("%v: code %d stdout %q stderr %q", args, code, stdout, stderr)
			}
		}
	}
	// the CGO_ENABLED=0 build has no PDFKit: the feature is a fixed unavailable refusal, never a fallback
	stdout, stderr, code := runBin(t, binPath, "", "--data-dir", e.dataDir, "--onenote-pdf-file", e.pdf, "--pdf-review-dir", e.rev)
	if code != 2 || stdout != "" || !strings.Contains(stderr, "(unavailable)") || strings.Contains(stderr, e.root) {
		t.Fatalf("cgo0: code %d stdout %q stderr %q", code, stdout, stderr)
	}
	// and the default six tools are unchanged for both builds
	for _, bin := range []string{cgoBin, binPath} {
		stdout, _, code := runBin(t, bin, initFrames, "--data-dir", e.dataDir)
		names := listedTools(t, frames(t, stdout))
		if code != 0 || len(names) != 6 || strings.Contains(strings.Join(names, ","), "pdf") {
			t.Fatalf("default tools %v code %d", names, code)
		}
	}
}

func TestPDFNativeWorkerModeIsOnlyTheExactSingleArgument(t *testing.T) {
	bin := cgoBinary(t)
	data := pdfFixture(t, "recipe-onepage.pdf")
	cmd := exec.Command(bin, "--internal-pdf-extract-worker")
	cmd.Stdin = bytes.NewReader(append([]byte("cap=4\n"), data...)) // the cap travels in-band
	var out, errb bytes.Buffer
	cmd.Stdout, cmd.Stderr = &out, &errb
	if err := cmd.Run(); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(out.String(), `{"v":2,"pages":1,"cap":4,"method":"pdfkit","page_texts":[`) || errb.Len() != 0 || strings.Count(out.String(), "\n") != 1 {
		t.Fatalf("worker out %d bytes err %q", out.Len(), errb.String())
	}
}

func TestPDFNativeWorkerRefusesOverCapAndBadCapInBand(t *testing.T) {
	bin := cgoBinary(t)
	two := pdfFixture(t, "recipe-twopage.pdf")
	for _, c := range []struct{ stdin, want string }{
		{"cap=1\n", `"code":"too_many_pages","pages":2,"cap":1}`},
		{"cap=0\n", `"code":"invalid_page_cap"`},
		{"cap=5\n", `"code":"invalid_page_cap"`},
		{"", `"code":"invalid_page_cap"`},
	} {
		cmd := exec.Command(bin, "--internal-pdf-extract-worker")
		cmd.Stdin = bytes.NewReader(append([]byte(c.stdin), two...))
		var out, errb bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &errb
		if err := cmd.Run(); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out.String(), c.want) || strings.Contains(out.String(), "page_texts") || strings.Contains(out.String(), "Second page") {
			t.Fatalf("stdin %q: out %q err %q", c.stdin, out.String(), errb.String())
		}
	}
}
