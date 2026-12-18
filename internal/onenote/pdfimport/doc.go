// Package pdfimport is the owner-run, default-OFF PDF source-text import. The owner exports ONE logical OneNote
// page to a PDF herself (OneNote: File > Save as PDF, selected page only) and starts mealplanner-mcp with exactly
// one bound file (--onenote-pdf-file ABS), one private review directory (--pdf-review-dir ABS) and, optionally, a
// stricter page cap (--pdf-max-pages 1|2|3|4).
//
// Pages: one OneNote page regularly prints to 2-3 physical PDF sheets, so the file may have 1..4 physical pages.
// HardMaxPages (4) is a constant: no tool, flag, environment variable or configuration can raise it, and the
// default cap is 4. A file with more pages than the effective cap is refused (too_many_pages) BEFORE any page is
// read; the worker receives the validated cap in-band, re-validates it, checks pageCount against it before
// touching any page, and then extracts EVERY page. The text of each page is kept verbatim in its own entry (a blank
// page keeps an empty entry, so index == physical page); nothing is silently reduced to page 0. The total text of
// all pages is bounded by MaxTextBytes, the file by MaxSourceBytes.
//
// What it does: on one explicit tool call it takes a bounded immutable snapshot of the bound file, applies a
// strict single-document envelope policy, extracts the text of each page with PDFKit in a fixed child process,
// re-verifies that the file and its path did not change, and writes the per-page text plus provenance (path, size,
// SHA-256, page_count, page_cap, method) to a new 0600 file in the bound 0700 directory, using a temp file and an
// atomic no-replace rename. The MCP result is fixed words, counts and an opaque receipt: never text, path or hash.
//
// What it does not do: no draft_create, database, recipe, Preview or Agora write; no network, OCR, upload or
// cloud request by this program; no URL, link, annotation, action or script handling; no parsing into a
// normalized recipe (the review file is source text only, with fidelity NOT guaranteed); no other path from a tool
// request (the tools take {}); no cleanup of any file. The SHA-256 identifies the PDF bytes, not a OneNote page or
// its origin, and no OneNote page identity is attested.
//
// Honest limits:
//   - Local files only, best effort: the source and the review directory must report a local filesystem
//     (MNT_LOCAL) and the source must not be a dataless File Provider placeholder (SF_DATALESS), else not_local.
//     MNT_LOCAL is the filesystem's own report (a FUSE or userspace filesystem may claim local). This program makes
//     no network call, but the operating system can: a local folder that a sync client (iCloud Drive, OneDrive,
//     Dropbox) or Time Machine copies is uploaded or backed up outside this program's control and undetectably.
//   - The file bytes are read through a descriptor bound at launch and checked against a fresh path walk before the
//     read, after the read and after extraction; a change between the last check and the rename of the review file
//     is not observed (the review file then still describes exactly the bytes read).
//   - This program never logs or returns PDFKit/CoreGraphics diagnostics (the worker's stderr goes to a private
//     pipe and is dropped), but macOS may itself record framework diagnostics in the unified log, or a crash report
//     if the worker crashes (core files are disabled for the worker).
//   - PDFKit is Apple's parser: a hostile PDF could crash or confuse it (that fails the call, not the server), and
//     the worker has no memory limit beyond its 30 s timeout.
//   - The envelope check is minimal and not a PDF validator: it accepts classic incremental updates and checks only
//     the newest classic xref table (xref streams are only shape-checked), and it does not look at object bodies.
//     Realistic false refusals: several documents in one file, an embedded PDF attachment, a non-standard "N G obj"
//     spacing, a table off by a byte, more than 16 trailing bytes.
//   - The default MCP toolset is unchanged and the tools exist only with the flags.
package pdfimport
