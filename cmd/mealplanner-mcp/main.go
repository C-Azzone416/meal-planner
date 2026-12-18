// Command mealplanner-mcp is a stdio MCP server for local recipe drafts
// (docs/local-draft-contract.md, section 13). Stdout carries protocol frames only; diagnostics go
// to stderr and never include recipe content or filesystem paths.
//
// Usage: mealplanner-mcp [--data-dir <absolute path>] [--onenote-mock]   |   mealplanner-mcp --version
//
// Shutdown: on stdin EOF, SIGINT or SIGTERM the server stops reading, but first answers every
// request it has already read (see frameGate): the SDK is not told about the EOF until each such
// request has a response on stdout, or until shutdownGrace (5 s) has passed. It exits 0 when
// everything was answered and 1 if the grace period ran out. Malformed or ambiguous frames,
// unsupported or reused request IDs and frames over 4 MiB are rejected before SDK dispatch.
// Earlier accepted requests drain within the grace period, then the process exits 1 with a
// fixed diagnostic (see ids.go); the rejected frame and later frames are not executed.
// Opt-in one-page PDF source-text import: --onenote-pdf-file <absolute .pdf> --pdf-review-dir <absolute 0700 dir>
// [--pdf-max-pages 1..4] (the two path flags required, exclusive with --onenote-mock; see internal/onenote/pdfimport). PDFKit runs in a
// child process: this same binary, re-executed with one fixed hidden argument.
// Data-directory resolution or store errors exit 2 before any protocol traffic. --help prints usage
// to stdout and exits 0.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/C-Azzone416/meal-planner/internal/core/draft"
	"github.com/C-Azzone416/meal-planner/internal/core/version"
	"github.com/C-Azzone416/meal-planner/internal/localstore"
	"github.com/C-Azzone416/meal-planner/internal/mcpadapter"
	"github.com/C-Azzone416/meal-planner/internal/onenote/mockread"
	"github.com/C-Azzone416/meal-planner/internal/onenote/pdfimport"
)

// shutdownGrace bounds how long requests already read may take to be answered after EOF or a
// signal. A variable only so a test-tagged build can shorten it.
var shutdownGrace = 5 * time.Second

// newPDFImporter binds the owner-selected PDF and the private review directory. It reads no PDF byte
// and extracts nothing. A variable only so tests can inject a failing seam.
var newPDFImporter = func(file, reviewDir string, maxPages int) (*pdfimport.Importer, error) {
	return pdfimport.New(pdfimport.Config{File: file, ReviewDir: reviewDir, MaxPages: maxPages})
}

// wrapStore, when set (test-tagged builds only), wraps the store, for example to stall a call.
var wrapStore func(draft.Store) draft.Store

func main() {
	// The hidden PDF extraction worker: the same binary, re-executed by pdfimport.ChildExtractor with this one
	// fixed argument. It reads PDF bytes from stdin and writes one JSON line; it takes no path or flag.
	if len(os.Args) == 2 && os.Args[1] == pdfimport.WorkerArg {
		os.Exit(pdfimport.RunWorker(os.Stdin, os.Stdout, os.Stderr))
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	os.Exit(run(ctx, os.Args[1:], os.Getenv, os.Stdin, os.Stdout, os.Stderr))
}

func run(ctx context.Context, args []string, getenv func(string) string, stdin io.Reader, stdout, stderr io.Writer) int {
	if len(args) > 0 && args[0] == "--version" {
		fmt.Fprintf(stdout, "mealplanner-mcp %s\n", version.Version)
		return 0
	}

	fs := flag.NewFlagSet("mealplanner-mcp", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	const usage = "usage: mealplanner-mcp [--data-dir <absolute path>] [--onenote-mock] [--onenote-pdf-file <absolute path> --pdf-review-dir <absolute path> [--pdf-max-pages 1|2|3|4]] | --version | --help"
	dataDir := fs.String("data-dir", "", "absolute path of the draft data directory")
	oneNoteMock := fs.Bool("onenote-mock", false, "opt in to the SYNTHETIC in-process OneNote mock tools (no network, no real OneNote)")
	pdfFile := fs.String("onenote-pdf-file", "", "absolute path of the ONE owner-exported PDF of one logical page; enables onenote_pdf_status and onenote_pdf_import")
	pdfMaxPages := fs.String("pdf-max-pages", "", "optional stricter page cap for the PDF import: exactly 1, 2, 3 or 4 (default and hard maximum 4); only with --onenote-pdf-file and --pdf-review-dir")
	pdfDir := fs.String("pdf-review-dir", "", "absolute path of the private (0700) directory for the review file; required with --onenote-pdf-file")
	if err := fs.Parse(args); err != nil {
		if errors.Is(err, flag.ErrHelp) {
			fmt.Fprintln(stdout, usage)
			fmt.Fprintln(stdout, "  --data-dir <absolute path>  draft data directory (default: the user config directory; env MEALPLANNER_DATA_DIR)")
			fmt.Fprintln(stdout, "  --onenote-mock  opt in to onenote_mock_status and onenote_mock_read_page: SYNTHETIC in-process fixtures only, no network (default: off)")
			fmt.Fprintln(stdout, "  --onenote-pdf-file <absolute path> --pdf-review-dir <absolute path>  opt in to onenote_pdf_status and onenote_pdf_import: ONE owner-exported PDF of one logical page (at most 4 physical pages), text written only to a private review file (default: off; never combined with --onenote-mock)")
			fmt.Fprintln(stdout, "  --version                   print the version and exit")
			return 0
		}
		fmt.Fprintf(stderr, "mealplanner-mcp: %v\n%s\n", err, usage)
		return 2
	}
	if fs.NArg() > 0 {
		fmt.Fprintln(stderr, usage)
		return 2
	}
	flagSet := false
	pdfFileSet, pdfDirSet, pdfCapSet := false, false, false
	fs.Visit(func(f *flag.Flag) {
		flagSet = flagSet || f.Name == "data-dir"
		pdfFileSet = pdfFileSet || f.Name == "onenote-pdf-file"
		pdfDirSet = pdfDirSet || f.Name == "pdf-review-dir"
		pdfCapSet = pdfCapSet || f.Name == "pdf-max-pages"
	})
	var oneNotePDFOpt []mcpadapter.Option
	if pdfFileSet || pdfDirSet || pdfCapSet {
		if *oneNoteMock {
			fmt.Fprintln(stderr, "mealplanner-mcp: --onenote-pdf-file cannot be combined with --onenote-mock")
			return 2
		}
		if !pdfFileSet || !pdfDirSet {
			fmt.Fprintln(stderr, "mealplanner-mcp: --onenote-pdf-file and --pdf-review-dir must be given together (--pdf-max-pages needs both)")
			return 2
		}
		maxPages := 0 // default cap
		if pdfCapSet {
			// canonical decimal only: exactly "1", "2", "3" or "4" (no "04", "+4", " 4", "4.5", "", "0", "5", "-1")
			switch *pdfMaxPages {
			case "1", "2", "3", "4":
				maxPages = int((*pdfMaxPages)[0] - '0')
			default:
				fmt.Fprintf(stderr, "mealplanner-mcp: the PDF import was refused (%s): %s\n", pdfimport.CodeInvalidPageCap, pdfimport.Message(pdfimport.CodeInvalidPageCap))
				return 2
			}
		}
		imp, err := newPDFImporter(*pdfFile, *pdfDir, maxPages)
		if err != nil {
			// Closed code and fixed message only: never the path, the OS error or any file content.
			var f *pdfimport.Failure
			if errors.As(err, &f) {
				fmt.Fprintf(stderr, "mealplanner-mcp: the PDF import was refused (%s): %s\n", f.Code, f.Error())
			} else {
				fmt.Fprintln(stderr, "mealplanner-mcp: the PDF import was refused")
			}
			return 2
		}
		defer imp.Close()
		oneNotePDFOpt = append(oneNotePDFOpt, mcpadapter.WithOneNotePDF(imp))
	}

	dir, source, err := localstore.ResolveDataDir(*dataDir, flagSet, getenv, os.UserConfigDir)
	if err != nil {
		fmt.Fprintf(stderr, "mealplanner-mcp: %s\n", messageOf(err))
		return 2
	}
	store, err := localstore.Open(dir, localstore.Options{})
	if err != nil {
		fmt.Fprintf(stderr, "mealplanner-mcp: %s\n", messageOf(err))
		return 2
	}

	logger := slog.New(slog.NewTextHandler(stderr, nil))
	var st draft.Store = store
	if wrapStore != nil {
		st = wrapStore(st)
	}
	opts := []mcpadapter.Option{
		mcpadapter.WithDataDirSource(string(source)),
		mcpadapter.WithLogger(logger),
	}
	if *oneNoteMock {
		// The synthetic mock is a fixed in-process backend: no variable, flag, environment or config selects another.
		opts = append(opts, mcpadapter.WithOneNoteMock(mockread.NewSynthetic()))
	}
	opts = append(opts, oneNotePDFOpt...)
	srv := mcpadapter.New(draft.NewService(st), opts...)

	gate := newFrameGate(shutdownGrace)
	gate.start(stdin)
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			gate.Stop() // a signal ends input like EOF: answer what was read, then exit
		case <-done:
		}
	}()

	transport := &mcp.IOTransport{Reader: io.NopCloser(gate), Writer: gate.wrapWriter(stdout)}
	// The server context is not ctx: cancelling it would abandon requests that are still running.
	runDone := make(chan error, 1)
	go func() { runDone <- srv.Run(context.Background(), transport) }()

	select {
	case runErr := <-runDone:
		code := 0
		if reportInputError(gate, logger) {
			code = 1
		} else if runErr != nil && !errors.Is(runErr, context.Canceled) && !errors.Is(runErr, io.EOF) {
			logger.Error("server stopped", "error_type", fmt.Sprintf("%T", runErr))
			code = 1
		}
		if gate.Expired() {
			logger.Error("shutdown grace period elapsed with requests unanswered")
			code = 1
		}
		return code
	case <-gate.DeadlineC():
		reportInputError(gate, logger)
		// A cancelled call may no longer owe a response but still keep Run
		// waiting. Bound session completion independently of pending IDs.
		logger.Error("shutdown grace period elapsed before session completed")
		return 1
	}
}

func reportInputError(gate *frameGate, logger *slog.Logger) bool {
	err := gate.InputError()
	switch err {
	case nil:
		return false
	case errQueueFull, errUnsupportedID, errFrameTooLarge, errAmbiguousEnvelope, errAmbiguousToolParams, errDuplicateID, errIDBudget:
		logger.Error(err.Error()) // fixed text, independent of the frame
	default:
		logger.Error("could not read protocol input")
	}
	return true
}

// messageOf returns the safe message of a draft error, which never contains a path or a value.
func messageOf(err error) string {
	var e *draft.Error
	if errors.As(err, &e) {
		return e.Message
	}
	return "could not open the draft store"
}

type nopWriteCloser struct{ io.Writer }
