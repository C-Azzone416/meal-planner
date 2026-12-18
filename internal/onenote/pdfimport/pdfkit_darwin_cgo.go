//go:build darwin && cgo

package pdfimport

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework Foundation -framework PDFKit
#import <Foundation/Foundation.h>
#import <PDFKit/PDFKit.h>
#include <stdlib.h>
#include <string.h>

enum {
	PDFI_OK = 0, PDFI_MALFORMED = 1, PDFI_ENCRYPTED = 2, PDFI_NOPAGES = 3, PDFI_TOOMANY = 4,
	PDFI_NOTEXT = 5, PDFI_FAIL = 6, PDFI_TEXTINVALID = 7, PDFI_TEXTTOOLARGE = 8, PDFI_BADCAP = 9
};

typedef struct {
	int code;
	long pages;
	char **texts;     // one malloc'd NUL-terminated buffer per page (exact UTF-8), pages entries
	size_t *lens;
	long page_calls;  // number of pageAtIndex: calls (proof counters for tests)
	long string_reads; // number of PDFPage.string reads
} pdfi_result;

static void pdfi_free(pdfi_result *r) {
	if (r->texts) {
		for (long i = 0; i < r->pages; i++) { if (r->texts[i]) free(r->texts[i]); }
		free(r->texts);
	}
	if (r->lens) free(r->lens);
	r->texts = NULL; r->lens = NULL;
}

// Only PDFDocument initWithData:, isEncrypted/isLocked, pageCount, pageAtIndex: and PDFPage.string are called.
// pageCount is checked against the cap BEFORE any pageAtIndex: or .string. No NSURL is ever created, and no
// annotation, action, link or script is touched. Exceptions are caught and everything allocated is freed.
static void pdfi_extract(const void *bytes, size_t n, long cap, size_t maxtotal, pdfi_result *out) {
	memset(out, 0, sizeof(*out));
	if (cap < 1 || cap > 4) { out->code = PDFI_BADCAP; return; }
	@autoreleasepool {
		@try {
			NSData *d = [NSData dataWithBytes:bytes length:n];
			PDFDocument *doc = [[PDFDocument alloc] initWithData:d];
			if (doc == nil) { out->code = PDFI_MALFORMED; return; }
			if (doc.isEncrypted || doc.isLocked) { out->code = PDFI_ENCRYPTED; return; }
			NSUInteger pc = doc.pageCount;
			out->pages = (long)(pc > 1000000 ? 1000000 : pc);
			if (pc == 0) { out->code = PDFI_NOPAGES; return; }
			if (pc > (NSUInteger)cap) { out->code = PDFI_TOOMANY; return; }
			out->texts = (char **)calloc(pc, sizeof(char *));
			out->lens = (size_t *)calloc(pc, sizeof(size_t));
			if (out->texts == NULL || out->lens == NULL) { out->code = PDFI_FAIL; pdfi_free(out); return; }
			size_t total = 0;
			int anytext = 0;
			for (NSUInteger i = 0; i < pc; i++) {
				PDFPage *page = [doc pageAtIndex:i];
				out->page_calls++;
				if (page == nil) { out->code = PDFI_FAIL; pdfi_free(out); return; }
				NSString *s = page.string;
				out->string_reads++;
				size_t len = 0;
				if (s != nil && s.length > 0) {
					len = (size_t)[s lengthOfBytesUsingEncoding:NSUTF8StringEncoding];
					if (len == 0) { out->code = PDFI_TEXTINVALID; pdfi_free(out); return; } // lone surrogate etc.
					if (len > maxtotal || total + len > maxtotal) { out->code = PDFI_TEXTTOOLARGE; pdfi_free(out); return; }
				}
				char *buf = (char *)malloc(len + 1);
				if (buf == NULL) { out->code = PDFI_FAIL; pdfi_free(out); return; }
				if (len > 0) {
					NSData *u = [s dataUsingEncoding:NSUTF8StringEncoding allowLossyConversion:NO];
					if (u == nil || u.length != len) { free(buf); out->code = PDFI_TEXTINVALID; pdfi_free(out); return; }
					memcpy(buf, u.bytes, len);
					anytext = 1;
				}
				buf[len] = 0;
				out->texts[i] = buf; out->lens[i] = len; total += len;
			}
			if (!anytext) { out->code = PDFI_NOTEXT; pdfi_free(out); return; }
			out->code = PDFI_OK;
		} @catch (NSException *e) {
			out->code = PDFI_FAIL;
			pdfi_free(out);
		}
	}
}
*/
import "C"

import "unsafe"

// available reports whether this build can extract PDF text.
const available = true

// extractResult is the worker-side outcome. code is "" on success.
type extractResult struct {
	code  string
	pages int
	texts []string
	// proof counters, never serialized: how often PDFKit was asked for a page and for its text
	pageCalls, stringReads int
}

// extractPDFKit runs PDFKit on the bytes with the validated page cap. It is called ONLY inside the worker.
func extractPDFKit(pdf []byte, maxPages int) extractResult {
	if len(pdf) == 0 {
		return extractResult{code: CodeMalformed}
	}
	var res C.pdfi_result
	C.pdfi_extract(unsafe.Pointer(&pdf[0]), C.size_t(len(pdf)), C.long(maxPages), C.size_t(MaxTextBytes), &res)
	defer C.pdfi_free(&res)
	out := extractResult{pages: int(res.pages), pageCalls: int(res.page_calls), stringReads: int(res.string_reads)}
	switch res.code {
	case C.PDFI_OK:
		n := int(res.pages)
		texts := unsafe.Slice(res.texts, n)
		lens := unsafe.Slice(res.lens, n)
		for i := 0; i < n; i++ {
			out.texts = append(out.texts, C.GoStringN(texts[i], C.int(lens[i])))
		}
		return out
	case C.PDFI_MALFORMED:
		out.code = CodeMalformed
	case C.PDFI_ENCRYPTED:
		out.code = CodeEncrypted
	case C.PDFI_NOPAGES:
		out.code = CodeNoPages
	case C.PDFI_TOOMANY:
		out.code = CodeTooManyPages
	case C.PDFI_NOTEXT:
		out.code = CodeNoText
	case C.PDFI_TEXTINVALID:
		out.code = CodeTextInvalid
	case C.PDFI_TEXTTOOLARGE:
		out.code = CodeTextTooLarge
	case C.PDFI_BADCAP:
		out.code = CodeInvalidPageCap
	default:
		out.code = CodeExtractFailed
	}
	return out
}
