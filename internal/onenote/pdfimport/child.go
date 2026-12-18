package pdfimport

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"time"
	"unicode/utf8"
)

// maxWorkerStdout bounds what the parent reads from the worker: the text escapes to at most 6 bytes a byte.
const maxWorkerStdout = 8*MaxTextBytes + 4096

// ChildExtractor runs PDFKit in a fixed child process: the same binary with WorkerArg. The PDF bytes (from the
// already-bound snapshot) go to the child's stdin. The parent captures the child's stdout (bounded JSON) and
// stderr privately: stderr is discarded and never logged, returned or inspected. Process-wide stderr of the MCP
// server is never redirected.
type ChildExtractor struct {
	// Exe and Args are fixed by the program, never by a tool request. Args defaults to {WorkerArg}.
	Exe  string
	Args []string
	// Env is the child's whole environment. Default: PATH, HOME and TMPDIR only.
	Env     []string
	Timeout time.Duration
	exeInfo os.FileInfo
}

// NewChildExtractor resolves the running binary and records its identity.
func NewChildExtractor() (*ChildExtractor, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, fail(CodeUnavailable)
	}
	return newChild(exe)
}

func newChild(exe string) (*ChildExtractor, error) {
	fi, err := os.Stat(exe)
	if err != nil || !fi.Mode().IsRegular() {
		return nil, fail(CodeUnavailable)
	}
	return &ChildExtractor{Exe: exe, exeInfo: fi}, nil
}

func (c *ChildExtractor) env() []string {
	if c.Env != nil {
		return c.Env
	}
	return []string{"PATH=/usr/bin:/bin", "HOME=" + os.Getenv("HOME"), "TMPDIR=" + os.TempDir()}
}

type capBuf struct {
	b   bytes.Buffer
	max int
}

var errCap = errors.New("cap")

func (c *capBuf) Write(p []byte) (int, error) {
	if c.b.Len()+len(p) > c.max {
		return 0, errCap
	}
	return c.b.Write(p)
}

// discard swallows the child's stderr: it is captured privately by the pipe and dropped.
type discard struct{}

func (discard) Write(p []byte) (int, error) { return len(p), nil }

func (c *ChildExtractor) Extract(ctx context.Context, pdf []byte, maxPages int) (Extraction, error) {
	if maxPages < 1 || maxPages > HardMaxPages {
		return Extraction{}, fail(CodeInvalidPageCap)
	}
	if !available {
		return Extraction{}, fail(CodeUnavailable)
	}
	if c.exeInfo != nil {
		fi, err := os.Stat(c.Exe)
		if err != nil || !os.SameFile(fi, c.exeInfo) || fi.Size() != c.exeInfo.Size() || !fi.ModTime().Equal(c.exeInfo.ModTime()) {
			return Extraction{}, fail(CodeExtractFailed)
		}
	}
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = ExtractTimeout
	}
	cctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	args := c.Args
	if args == nil {
		args = []string{WorkerArg}
	}
	cmd := exec.CommandContext(cctx, c.Exe, args...)
	cmd.Dir = "/"
	cmd.Env = c.env()
	cmd.Stdin = io.MultiReader(bytes.NewReader(capHeader(maxPages)), bytes.NewReader(pdf))
	out := &capBuf{max: maxWorkerStdout}
	cmd.Stdout = out
	cmd.Stderr = discard{}
	cmd.WaitDelay = 2 * time.Second
	err := cmd.Run()
	switch {
	case errors.Is(cctx.Err(), context.DeadlineExceeded):
		return Extraction{}, fail(CodeTimeout)
	case ctx.Err() != nil:
		return Extraction{}, fail(CodeCancelled)
	case err != nil:
		return Extraction{}, fail(CodeExtractFailed)
	}
	return parseWorker(out.b.Bytes(), maxPages)
}

// parseWorker strictly decodes the worker's single JSON line. Any deviation is extract_failed with a fixed
// message; the raw bytes are never echoed. The line must also equal the canonical re-marshal of what was
// decoded, which rejects duplicate keys, case-variant keys and non-canonical escapes.
func parseWorker(b []byte, maxPages int) (Extraction, error) {
	if !utf8.Valid(b) { // encoding/json would silently replace bad bytes
		return Extraction{}, fail(CodeExtractFailed)
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var w workerOut
	if err := dec.Decode(&w); err != nil || w.V != workerVersion || w.Cap != maxPages {
		return Extraction{}, fail(CodeExtractFailed)
	}
	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return Extraction{}, fail(CodeExtractFailed)
	}
	if canon, err := json.Marshal(w); err != nil || !bytes.Equal(canon, bytes.TrimRight(b, "\n")) || !bytes.HasSuffix(b, []byte("\n")) {
		return Extraction{}, fail(CodeExtractFailed)
	}
	if w.Code != "" {
		if !workerCodes[w.Code] || len(w.PageTexts) != 0 || w.Method != "" {
			return Extraction{}, fail(CodeExtractFailed)
		}
		return Extraction{}, fail(w.Code)
	}
	if w.Method != Method {
		return Extraction{}, fail(CodeExtractFailed)
	}
	if c := validPages(w.PageTexts, w.Pages, maxPages); c != "" {
		return Extraction{}, fail(c)
	}
	return Extraction{Method: w.Method, PageCount: w.Pages, PageTexts: w.PageTexts}, nil
}
