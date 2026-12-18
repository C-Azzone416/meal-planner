package pdfimport

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"sync"
	"time"
)

// Config binds one source file and one private review directory at launch.
type Config struct {
	// File is the one absolute .pdf path the owner selected. Directory, URL, relative, symlinked and
	// non-regular paths are refused at New.
	File string
	// MaxPages is the operator's launch page cap: 0 means DefaultMaxPages, otherwise 1..HardMaxPages. Any other
	// value is refused (invalid_page_cap) before anything is opened.
	MaxPages int
	// ReviewDir is the absolute path of an existing, user-owned 0700 directory for the review file.
	ReviewDir string
	// Extractor defaults to a ChildExtractor on the running binary. Tests replace it.
	Extractor Extractor
	// Now defaults to time.Now.
	Now func() time.Time
	// Hooks are test seams for race tests; nil in production.
	Hooks *Hooks
}

// Hooks lets in-package tests change the world between phases.
type Hooks struct {
	AfterSnapshot func()
	AfterExtract  func()
}

// Importer performs the one-shot import. It is safe for concurrent use; calls are serialized.
type Importer struct {
	mu       sync.Mutex // serializes imports (held across the whole flow)
	smu      sync.Mutex // guards attempts and imported, so Status never waits for an extraction
	src      sourceFile
	maxPages int
	out      reviewDir
	ex       Extractor
	now      func() time.Time
	hooks    *Hooks
	attempts int
	imported int
}

// New binds the source and the review directory. It reads no PDF byte, extracts nothing and writes nothing.
func New(cfg Config) (*Importer, error) {
	maxPages := cfg.MaxPages
	if maxPages == 0 {
		maxPages = DefaultMaxPages
	}
	if maxPages < 1 || maxPages > HardMaxPages {
		return nil, fail(CodeInvalidPageCap)
	}
	if !available {
		return nil, fail(CodeUnavailable)
	}
	ex := cfg.Extractor
	if ex == nil {
		ce, err := NewChildExtractor()
		if err != nil {
			return nil, err
		}
		ex = ce
	}
	src, err := bindSource(cfg.File)
	if err != nil {
		return nil, err
	}
	out, err := bindReviewDir(cfg.ReviewDir)
	if err != nil {
		src.Close()
		return nil, err
	}
	// The review file must not land beside the source PDF.
	if out.Key() == src.ParentKey() {
		src.Close()
		out.Close()
		return nil, fail(CodeOutputUnsafe)
	}
	now := cfg.Now
	if now == nil {
		now = time.Now
	}
	return &Importer{src: src, out: out, ex: ex, now: now, hooks: cfg.Hooks, maxPages: maxPages}, nil
}

// Close releases the bound descriptors. It never deletes anything.
func (i *Importer) Close() {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.src.Close()
	i.out.Close()
}

// Status reports fixed words and counts. It reads no file and runs no extraction.
func (i *Importer) Status() Status {
	i.smu.Lock()
	defer i.smu.Unlock()
	state := "ready"
	left := MaxAttempts - i.attempts
	switch {
	case i.imported > 0:
		state, left = "imported", 0
	case left <= 0:
		state = "budget_spent"
	}
	return Status{Available: available, Method: Method, State: state, SourceBound: true,
		MaxPages: i.maxPages, HardMaxPages: HardMaxPages, MaxSourceBytes: MaxSourceBytes, MaxTextBytes: MaxTextBytes,
		TimeoutSeconds: int(ExtractTimeout / time.Second), ImportsDone: i.imported, AttemptsLeft: left, Notice: Notice}
}

func totalBytes(texts []string) int {
	n := 0
	for _, t := range texts {
		n += len(t)
	}
	return n
}

func newReceipt() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", fail(CodeOutputFailed)
	}
	return hex.EncodeToString(b[:]), nil
}

// Import runs the whole flow for the bound file. Every step refuses with a fixed code before anything is
// published; the review file is created only after the source was re-verified following extraction.
func (i *Importer) Import(ctx context.Context) (Result, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	i.smu.Lock()
	switch {
	case i.imported > 0:
		i.smu.Unlock()
		return Result{}, fail(CodeAlreadyImported)
	case i.attempts >= MaxAttempts:
		i.smu.Unlock()
		return Result{}, fail(CodeBudgetSpent)
	}
	i.attempts++
	i.smu.Unlock()
	if ctx.Err() != nil {
		return Result{}, fail(CodeCancelled)
	}
	snap, err := i.src.Snapshot()
	if err != nil {
		return Result{}, err
	}
	// One complete PDF document, decided on the snapshot bytes before any parser sees them.
	if err := checkEnvelope(snap.data); err != nil {
		return Result{}, err
	}
	if i.hooks != nil && i.hooks.AfterSnapshot != nil {
		i.hooks.AfterSnapshot()
	}
	ex, err := i.ex.Extract(ctx, snap.data, i.maxPages)
	if err != nil {
		if f, ok := err.(*Failure); ok {
			return Result{}, f
		}
		return Result{}, fail(CodeExtractFailed) // any other error text is dropped
	}
	if ex.PageCount < 1 {
		return Result{}, fail(CodeNoPages)
	}
	if c := validPages(ex.PageTexts, ex.PageCount, i.maxPages); c != "" {
		return Result{}, fail(c)
	}
	if i.hooks != nil && i.hooks.AfterExtract != nil {
		i.hooks.AfterExtract()
	}
	if ctx.Err() != nil {
		return Result{}, fail(CodeCancelled)
	}
	// The file and its path must still be exactly what was bound, now that extraction is done.
	if err := i.src.Verify(); err != nil {
		return Result{}, err
	}
	receipt, err := newReceipt()
	if err != nil {
		return Result{}, err
	}
	body, _, err := encodeReview(receipt, snap, i.src.Path(), ex, i.maxPages, i.now())
	if err != nil {
		return Result{}, err
	}
	final := "pdf-review-" + receipt + ".json"
	if err := i.out.Publish(".pdf-review-incomplete-"+receipt, final, body); err != nil {
		return Result{}, err
	}
	i.smu.Lock()
	i.imported++
	i.smu.Unlock()
	return Result{Status: "imported", Method: ex.Method, PageCount: ex.PageCount, PageCap: i.maxPages, SourceBytes: snap.size,
		TextBytes: totalBytes(ex.PageTexts), Receipt: receipt, ReviewFile: final, Notice: Notice}, nil
}
