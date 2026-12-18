//go:build !unix

package pdfimport

// disableCoreDumps is a no-op where RLIMIT_CORE does not exist; this build has no PDF extractor anyway.
func disableCoreDumps() {}
