//go:build !darwin

package pdfimport

// Only macOS has the openat/O_NOFOLLOW binding and the PDFKit extractor. Elsewhere the feature is an
// unavailable stub: no alternate parser and no fallback.

func bindSource(string) (sourceFile, error)   { return nil, fail(CodeUnavailable) }
func bindReviewDir(string) (reviewDir, error) { return nil, fail(CodeUnavailable) }
