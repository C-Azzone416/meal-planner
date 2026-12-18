package pdfimport

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"
)

// TestHelperWorker is a stand-in worker program for ChildExtractor failure tests; it does nothing in a normal run.
func TestHelperWorker(t *testing.T) {
	mode := os.Getenv("PDFIMPORT_HELPER_MODE")
	if mode == "" {
		return
	}
	switch mode {
	case "ok-with-stderr-noise":
		fmt.Fprintln(os.Stderr, "PRIVATE-STDERR-CANARY /secret/file.pdf "+canaryText)
		fmt.Println(`{"v":2,"pages":1,"cap":4,"method":"pdfkit","page_texts":["1 1/2 cups"]}`)
	case "garbage":
		fmt.Println("PRIVATE-STDOUT-CANARY not json")
	case "exit1":
		fmt.Fprintln(os.Stderr, "PRIVATE-STDERR-CANARY")
		os.Exit(1)
	case "sleep":
		time.Sleep(time.Minute)
	case "huge":
		fmt.Print(strings.Repeat("x", maxWorkerStdout+10))
	case "unknown-field":
		fmt.Println(`{"v":2,"pages":1,"cap":4,"method":"pdfkit","page_texts":["a"],"extra":"PRIVATE-STDOUT-CANARY"}`)
	case "two-values":
		fmt.Println(`{"v":2,"pages":1,"cap":4,"method":"pdfkit","page_texts":["a"]} {"v":2}`)
	case "wrong-version":
		fmt.Println(`{"v":1,"pages":1,"cap":4,"method":"pdfkit","page_texts":["a"]}`)
	case "nul":
		fmt.Println(`{"v":2,"pages":1,"cap":4,"method":"pdfkit","page_texts":["a\u0000b"]}`)
	case "bad-utf8":
		fmt.Print("{\"v\":2,\"pages\":1,\"cap\":4,\"method\":\"pdfkit\",\"page_texts\":[\"a\xffb\"]}\n")
	case "two-pages":
		fmt.Println(`{"v":2,"pages":5,"cap":4,"method":"pdfkit","page_texts":["a","b","c","d","e"]}`)
	case "wrong-method":
		fmt.Println(`{"v":2,"pages":1,"cap":4,"method":"other","page_texts":["a"]}`)
	case "unknown-code":
		fmt.Println(`{"v":2,"code":"PRIVATE-STDOUT-CANARY","pages":1,"cap":4}`)
	case "code-with-text":
		fmt.Println(`{"v":2,"code":"no_text","pages":1,"cap":4,"page_texts":["PRIVATE-STDOUT-CANARY"]}`)
	case "worker-reports-parent-only-code":
		fmt.Println(`{"v":2,"code":"already_imported","pages":0,"cap":4}`)
	case "duplicate-key":
		fmt.Println(`{"v":2,"v":2,"pages":1,"cap":4,"method":"pdfkit","page_texts":["a"]}`)
	case "case-variant-key":
		fmt.Println(`{"v":2,"pages":1,"cap":4,"method":"pdfkit","Page_Texts":["a"]}`)
	case "non-canonical-escape":
		fmt.Println(`{"v":2,"pages":1,"cap":4,"method":"pdfkit","page_texts":["\u0061"]}`)
	case "wrong-cap-echo":
		fmt.Println(`{"v":2,"pages":1,"cap":3,"method":"pdfkit","page_texts":["a"]}`)
	case "count-mismatch":
		fmt.Println(`{"v":2,"pages":2,"cap":4,"method":"pdfkit","page_texts":["a"]}`)
	case "blank":
		fmt.Println(`{"v":2,"pages":1,"cap":4,"method":"pdfkit","page_texts":["  \n "]}`)
	case "echo-stdin-size":
		var n int
		buf := make([]byte, 1<<16)
		for {
			k, err := os.Stdin.Read(buf)
			n += k
			if err != nil {
				break
			}
		}
		fmt.Printf(`{"v":2,"pages":1,"cap":4,"method":"pdfkit","page_texts":["read %d bytes"]}`+"\n", n)
	}
	os.Exit(0)
}

func helper(t *testing.T, mode string, timeout time.Duration) *ChildExtractor {
	t.Helper()
	exe, err := os.Executable()
	must(t, err)
	c, err := newChild(exe)
	must(t, err)
	c.Args = []string{"-test.run=^TestHelperWorker$"}
	c.Env = []string{"PDFIMPORT_HELPER_MODE=" + mode, "PATH=/usr/bin:/bin"}
	c.Timeout = timeout
	return c
}

func TestChildExtractorStrictParsingAndFixedErrors(t *testing.T) {
	needPDFKit(t)
	cases := []struct{ mode, want string }{
		{"garbage", CodeExtractFailed}, {"exit1", CodeExtractFailed}, {"huge", CodeExtractFailed},
		{"unknown-field", CodeExtractFailed}, {"two-values", CodeExtractFailed}, {"wrong-version", CodeExtractFailed},
		{"nul", CodeTextInvalid}, {"bad-utf8", CodeExtractFailed}, {"two-pages", CodeTooManyPages}, {"wrong-method", CodeExtractFailed},
		{"unknown-code", CodeExtractFailed}, {"worker-reports-parent-only-code", CodeExtractFailed}, {"duplicate-key", CodeExtractFailed},
		{"case-variant-key", CodeExtractFailed}, {"non-canonical-escape", CodeExtractFailed}, {"wrong-cap-echo", CodeExtractFailed}, {"count-mismatch", CodeExtractFailed}, {"code-with-text", CodeExtractFailed}, {"blank", CodeNoText},
	}
	for _, c := range cases {
		t.Run(c.mode, func(t *testing.T) {
			_, err := helper(t, c.mode, 20*time.Second).Extract(context.Background(), []byte("%PDF-1.4"), 4)
			wantCode(t, err, c.want)
			if strings.Contains(err.Error(), "CANARY") {
				t.Fatalf("worker output leaked into the error: %v", err)
			}
		})
	}
}

func TestChildExtractorTimeoutKillsWorker(t *testing.T) {
	needPDFKit(t)
	start := time.Now()
	_, err := helper(t, "sleep", 700*time.Millisecond).Extract(context.Background(), []byte("%PDF-1.4"), 4)
	wantCode(t, err, CodeTimeout)
	if time.Since(start) > 15*time.Second {
		t.Fatal("worker was not stopped")
	}
}

func TestChildExtractorCancel(t *testing.T) {
	needPDFKit(t)
	ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	defer cancel()
	c := helper(t, "sleep", 30*time.Second)
	_, err := c.Extract(ctx, []byte("%PDF-1.4"), 4)
	if code(t, err) != CodeCancelled && code(t, err) != CodeTimeout {
		t.Fatalf("code %v", err)
	}
}

func TestChildExtractorStderrNoiseIsDropped(t *testing.T) {
	needPDFKit(t)
	ex, err := helper(t, "ok-with-stderr-noise", 20*time.Second).Extract(context.Background(), []byte("%PDF-1.4"), 4)
	must(t, err)
	if len(ex.PageTexts) != 1 || ex.PageTexts[0] != "1 1/2 cups" || strings.Contains(fmt.Sprint(ex), "CANARY") {
		t.Fatalf("%+v", ex)
	}
}

func TestChildExtractorReceivesAllBytesOnStdin(t *testing.T) {
	needPDFKit(t)
	ex, err := helper(t, "echo-stdin-size", 20*time.Second).Extract(context.Background(), make([]byte, 300000), 4)
	must(t, err)
	if len(ex.PageTexts) != 1 || ex.PageTexts[0] != "read 300006 bytes" { // 300000 PDF bytes + the 6-byte "cap=4\n" header
		t.Fatalf("%q", ex.PageTexts)
	}
}

func TestChildExtractorRefusesAReplacedExecutable(t *testing.T) {
	needPDFKit(t)
	dir := realTemp(t)
	exe := dir + "/worker"
	self, _ := os.Executable()
	data, err := os.ReadFile(self)
	must(t, err)
	must(t, os.WriteFile(exe, data, 0o755))
	c, err := newChild(exe)
	must(t, err)
	must(t, os.WriteFile(exe, append(data, 0), 0o755)) // replaced after launch
	_, err = c.Extract(context.Background(), []byte("%PDF-1.4"), 4)
	wantCode(t, err, CodeExtractFailed)
}

func TestWorkerRefusesOversizeInputAndWritesOnlyJSON(t *testing.T) {
	var out, errb strings.Builder
	code := RunWorker(strings.NewReader("cap=4\n"+strings.Repeat("x", MaxSourceBytes+5)), &out, &errb)
	if code != 0 || errb.Len() != 0 || !strings.Contains(out.String(), `"code":"source_too_large"`) {
		t.Fatalf("code %d out %q err %q", code, out.String(), errb.String())
	}
}

func TestImportCancelledDuringExtractionPublishesNothing(t *testing.T) {
	needPDFKit(t)
	e := newEnv(t, fixture(t, "recipe-onepage.pdf"))
	i := e.importer(func(c *Config) { c.Extractor = helper(t, "sleep", 30*time.Second) })
	ctx, cancel := context.WithTimeout(context.Background(), 400*time.Millisecond)
	defer cancel()
	_, err := i.Import(ctx)
	if c := code(t, err); c != CodeCancelled && c != CodeTimeout {
		t.Fatalf("code %v", err)
	}
	if len(listDir(t, e.revDir)) != 0 {
		t.Fatal("output after cancel")
	}
}
