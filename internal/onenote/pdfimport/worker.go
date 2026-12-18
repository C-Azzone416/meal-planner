package pdfimport

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"unicode/utf8"
)

// WorkerArg is the one fixed argument that makes the mealplanner-mcp binary act as the extraction worker. It is
// only ever passed by ChildExtractor; no MCP tool, argument or configuration can choose a program or argument.
// The page cap travels IN-BAND: the worker's stdin starts with one fixed line "cap=N\n" (N a single digit
// 1..HardMaxPages) followed by the PDF bytes. The worker validates N itself and never trusts the parent.
const WorkerArg = "--internal-pdf-extract-worker"

// workerVersion is the worker JSON version. v2 carries page_texts, one per physical page.
const workerVersion = 2

// Available reports whether this build can extract PDF text (darwin with cgo).
func Available() bool { return available }

// workerOut is the one JSON line the worker writes on stdout. Code is empty on success.
type workerOut struct {
	V         int      `json:"v"`
	Code      string   `json:"code,omitempty"`
	Pages     int      `json:"pages"`
	Cap       int      `json:"cap"`
	Method    string   `json:"method,omitempty"`
	PageTexts []string `json:"page_texts,omitempty"`
}

// workerCodes is every code a worker may report. Anything else from a worker is extract_failed.
var workerCodes = map[string]bool{
	CodeMalformed: true, CodeEncrypted: true, CodeNoPages: true, CodeTooManyPages: true, CodeNoText: true,
	CodeTextInvalid: true, CodeTextTooLarge: true, CodeExtractFailed: true, CodeSourceTooLarge: true,
	CodeUnavailable: true, CodeInvalidPageCap: true,
}

func capHeader(n int) []byte { return []byte("cap=" + string(rune('0'+n)) + "\n") }

// parseCapHeader reads the fixed first line. It accepts exactly "cap=1\n" .. "cap=4\n".
func parseCapHeader(r *bufio.Reader) (int, bool) {
	line, err := r.Peek(6)
	if err != nil || !bytes.HasPrefix(line, []byte("cap=")) || line[5] != '\n' || line[4] < '1' || line[4] > '0'+HardMaxPages {
		return 0, false
	}
	r.Discard(6)
	return int(line[4] - '0'), true
}

// RunWorker is the worker process body: "cap=N\n" then PDF bytes on stdin (bounded), one JSON line on stdout,
// nothing on stderr from this code. PDFKit may write its own diagnostics to the process stderr; the parent
// captures and discards them. The worker takes no path, URL or flag, and creates no NSURL.
func RunWorker(stdin io.Reader, stdout, stderr io.Writer) int {
	disableCoreDumps() // no core file with page text
	br := bufio.NewReader(io.LimitReader(stdin, 6+MaxSourceBytes+1))
	maxPages, ok := parseCapHeader(br)
	var out workerOut
	if !ok {
		out = workerOut{V: workerVersion, Code: CodeInvalidPageCap}
	} else {
		data, err := io.ReadAll(br)
		if err != nil {
			return 3
		}
		if len(data) > MaxSourceBytes {
			out = workerOut{V: workerVersion, Code: CodeSourceTooLarge, Cap: maxPages}
		} else {
			res := extractPDFKit(data, maxPages)
			out = workerOut{V: workerVersion, Code: res.code, Pages: res.pages, Cap: maxPages}
			if res.code == "" {
				out.Method = Method
				out.PageTexts = res.texts
			}
		}
	}
	b, err := json.Marshal(out)
	if err != nil {
		return 3
	}
	if _, err := stdout.Write(append(b, '\n')); err != nil {
		return 3
	}
	return 0
}

// validPages applies the text rules the parent enforces on whatever a worker returns: 1..maxPages pages, valid
// UTF-8 without NUL, a total within MaxTextBytes, and at least one page with non-blank text. A blank page is
// kept as "" so index == physical page.
func validPages(texts []string, pageCount, maxPages int) string {
	switch {
	case pageCount < 1 || len(texts) != pageCount:
		return CodeExtractFailed
	case pageCount > maxPages:
		return CodeTooManyPages
	}
	total, anyText := 0, false
	for _, t := range texts {
		if !utf8.ValidString(t) || bytes.IndexByte([]byte(t), 0) >= 0 {
			return CodeTextInvalid
		}
		total += len(t)
		if total > MaxTextBytes {
			return CodeTextTooLarge
		}
		if len(bytes.TrimSpace([]byte(t))) > 0 {
			anyText = true
		}
	}
	if !anyText {
		return CodeNoText
	}
	return ""
}
