//go:build !(darwin && cgo)

package pdfimport

// No alternate parser: builds without darwin+cgo have an unavailable stub.
const available = false

type extractResult struct {
	code  string
	pages int
	texts []string
	// proof counters (always zero here)
	pageCalls, stringReads int
}

func extractPDFKit([]byte, int) extractResult { return extractResult{code: CodeUnavailable} }
