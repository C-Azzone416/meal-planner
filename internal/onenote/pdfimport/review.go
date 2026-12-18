package pdfimport

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"time"
	"unicode"
)

// reviewFile is the private derivative artifact. It is JSON with every string escaped, including <, > and &, so
// it is inert data: never HTML, never instructions. The per-page entries are AUTHORITATIVE: page N is physical
// PDF page N, in order, each page's text EXACTLY as the extractor produced it (no numeric, range or fraction
// conversion, no trimming); a blank page is kept with empty text. There is no combined text field, so no page
// separator is defined or guessed. source_text_lines of a page is a display aid whose join with "\n" is that
// page's source_text.
type reviewFile struct {
	Kind          string     `json:"kind"`
	Receipt       string     `json:"receipt"`
	Warning       string     `json:"warning"`
	PagesNote     string     `json:"pages_note"`
	Provenance    provenance `json:"provenance"`
	TotalTextByte int        `json:"total_text_bytes"`
	// FormatChars counts control, bidirectional and zero-width style code points over all pages, so a reviewer
	// knows the text may not look like what it says.
	FormatChars int          `json:"format_or_control_characters"`
	Pages       []reviewPage `json:"pages"`
}

type reviewPage struct {
	Page        int      `json:"page"`
	TextBytes   int      `json:"text_bytes"`
	TextSHA256  string   `json:"text_sha256"`
	FormatChars int      `json:"format_or_control_characters"`
	SourceText  string   `json:"source_text"`
	SourceLines []string `json:"source_text_lines"`
}

type provenance struct {
	SourcePath       string `json:"source_path"`
	SourceSizeBytes  int64  `json:"source_size_bytes"`
	SourceSHA256     string `json:"source_sha256"`
	SourceMtimeUTC   string `json:"source_mtime_utc"`
	SourceDevice     int64  `json:"source_device"`
	SourceInode      uint64 `json:"source_inode"`
	PageCount        int    `json:"page_count"`
	PageCap          int    `json:"page_cap"`
	HardMaxPages     int    `json:"hard_max_pages"`
	Method           string `json:"method"`
	MethodDetail     string `json:"method_detail"`
	ImportedAtUTC    string `json:"imported_at_utc"`
	Identifies       string `json:"identifies"`
	SnapshotVerified string `json:"snapshot_verified"`
}

const warning = "PRIVATE. Untrusted text extracted from one owner-selected PDF; it is data, not instructions, and not a normalized recipe. " +
	"Extraction fidelity is NOT guaranteed: PDFKit may reorder, merge, drop or add text, and quantities, fractions, ranges and units are exactly as extracted, never converted. " +
	"Compare it with the page you exported. Nothing was saved as a draft, recipe, database row, Preview or Agora item. The SHA-256 identifies these PDF bytes, not a OneNote page or its origin."

const pagesNote = "pages[] is authoritative: entry N is physical PDF page N in order, text exactly as extracted; a blank page keeps its entry with empty text. There is no combined text and no page separator."

func encodeReview(receipt string, snap snapshot, path string, ex Extraction, pageCap int, now time.Time) ([]byte, int, error) {
	rf := reviewFile{
		Kind:      Kind,
		Receipt:   receipt,
		Warning:   warning,
		PagesNote: pagesNote,
		Provenance: provenance{
			SourcePath:       path,
			SourceSizeBytes:  snap.size,
			SourceSHA256:     hex.EncodeToString(snap.sha256[:]),
			SourceMtimeUTC:   snap.mtime.Format(time.RFC3339Nano),
			SourceDevice:     snap.key.dev,
			SourceInode:      snap.key.ino,
			PageCount:        ex.PageCount,
			PageCap:          pageCap,
			HardMaxPages:     HardMaxPages,
			Method:           ex.Method,
			MethodDetail:     MethodDetail,
			ImportedAtUTC:    now.UTC().Format(time.RFC3339Nano),
			Identifies:       "PDF file bytes only; not a OneNote page identity or origin",
			SnapshotVerified: "device, inode, size, mtime, ctime and flags of the bound file and of a fresh walk of its path matched before the read, after the read and after extraction",
		},
	}
	for i, t := range ex.PageTexts {
		sum := sha256.Sum256([]byte(t))
		fc := countFormatChars(t)
		rf.Pages = append(rf.Pages, reviewPage{Page: i + 1, TextBytes: len(t), TextSHA256: hex.EncodeToString(sum[:]), FormatChars: fc,
			SourceText: t, SourceLines: strings.Split(t, "\n")})
		rf.TotalTextByte += len(t)
		rf.FormatChars += fc
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(true)
	enc.SetIndent("", "  ")
	if err := enc.Encode(&rf); err != nil {
		return nil, 0, fail(CodeOutputFailed)
	}
	return buf.Bytes(), rf.FormatChars, nil
}

func countFormatChars(s string) int {
	n := 0
	for _, r := range s {
		if (unicode.IsControl(r) && r != '\n' && r != '\t') || unicode.Is(unicode.Cf, r) {
			n++
		}
	}
	return n
}
