// Package macmig holds ONLY the pure, deterministic recipe-text parser (Parse, Recipe, Ingredient) that the
// synthetic OneNote mock reader uses. It imports the standard library regexp and strings packages and nothing
// else: no file, process, network, Keychain or Accessibility code, no cgo and no build-tagged platform file.
// There is no Accessibility or native OneNote capture backend in this repository and nothing in this package
// can enable one; the guard test in this directory fails if any other source file, import or cgo directive
// appears here, or an Accessibility reference appears anywhere under internal/onenote. (The only native code
// under internal/onenote is the separate PDFKit text-extraction worker in pdfimport.)
package macmig
