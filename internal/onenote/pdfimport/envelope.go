package pdfimport

import (
	"bytes"
	"strconv"
)

// The envelope policy runs on the immutable snapshot BEFORE any extraction. PDFKit (like most viewers) repairs
// and accepts truncated, concatenated and trailing-garbage files, so "PDFKit opened it" is NOT evidence of one
// complete PDF. This is a deliberately conservative, minimal structural check, not full PDF validation. It
// accepts a file only if ALL hold:
//
//  1. the file starts at byte 0 with %PDF-1.d or %PDF-2.d followed by CR or LF;
//  2. %PDF- occurs exactly once in the whole file (so two concatenated documents, or an embedded PDF, refuse);
//  3. the last %%EOF is followed only by at most 16 bytes of whitespace or NUL;
//  4. the last startxref before it is followed only by one decimal offset, and that offset lies inside the file
//     and before the startxref keyword;
//  5. that offset points exactly at either an "xref" table or an "N G obj" cross-reference stream whose
//     dictionary has /XRef within 512 bytes;
//  6. for a classic xref table, every subsection is well formed, the table ends with the trailer keyword, and
//     every in-use ("n") entry's offset points at "<object number> <generation> obj".
//
// It does not check object bodies, streams, fonts, the page tree or hybrid/previous (/Prev) tables, so a file
// with a damaged body can still pass and PDFKit may then repair or garble it; that is why the text is also
// bounded, labelled untrusted and "fidelity not guaranteed". Classic incremental updates (/Prev) pass: only the
// newest classic table is checked, and xref streams get the weaker shape check above. It can falsely refuse a
// valid file: several documents in one file, an embedded PDF attachment (a second %PDF- marker), a table whose
// offsets are off by even one byte, an "N G obj" with spacing other than one space, a nonstandard header or more
// than 16 trailing bytes. Such a refusal is intended: the owner re-exports (File > Save as PDF) instead of the
// server guessing.

const (
	maxTrailing  = 16
	maxXrefRows  = 200000
	xrefStreamAt = 512
)

func isWS(c byte) bool { return c == ' ' || c == '\t' || c == '\r' || c == '\n' || c == 0 || c == '\f' }

func ambiguous() error { return fail(CodeAmbiguousPDF) }

func checkEnvelope(d []byte) error {
	// 1. header at byte 0
	if !bytes.HasPrefix(d, []byte("%PDF-")) {
		return fail(CodeNotPDF)
	}
	if len(d) < 9 || !((d[5] == '1' || d[5] == '2') && d[6] == '.' && d[7] >= '0' && d[7] <= '9' && (d[8] == '\n' || d[8] == '\r')) {
		return ambiguous()
	}
	// 2. exactly one header
	if bytes.Count(d, []byte("%PDF-")) != 1 {
		return ambiguous()
	}
	// 3. last %%EOF, then only a little whitespace
	eof := bytes.LastIndex(d, []byte("%%EOF"))
	if eof < 0 {
		return ambiguous()
	}
	for _, c := range d[eof+5:] {
		if !isWS(c) {
			return ambiguous()
		}
	}
	if len(d)-(eof+5) > maxTrailing {
		return ambiguous()
	}
	// 4. startxref <offset> %%EOF
	sx := bytes.LastIndex(d[:eof], []byte("startxref"))
	if sx < 0 {
		return ambiguous()
	}
	num := bytes.TrimFunc(d[sx+len("startxref"):eof], func(r rune) bool { return r < 128 && isWS(byte(r)) })
	if len(num) == 0 || len(num) > 12 {
		return ambiguous()
	}
	for _, c := range num {
		if c < '0' || c > '9' {
			return ambiguous()
		}
	}
	off, err := strconv.ParseInt(string(num), 10, 64)
	if err != nil || off <= 0 || off >= int64(sx) {
		return ambiguous()
	}
	// 5/6. the offset must point exactly at the cross-reference data
	at := d[off:sx]
	if bytes.HasPrefix(at, []byte("xref")) {
		return checkClassicXref(d, int(off)+4, sx)
	}
	n, g, ok := objHeader(at)
	_, _ = n, g
	if ok && bytes.Contains(at[:min(len(at), xrefStreamAt)], []byte("/XRef")) {
		return nil
	}
	return ambiguous()
}

// objHeader reports whether b starts with "<int> <int> obj".
func objHeader(b []byte) (num, gen int, ok bool) {
	i := 0
	rd := func() (int, bool) {
		s := i
		for i < len(b) && b[i] >= '0' && b[i] <= '9' && i-s < 10 {
			i++
		}
		if i == s {
			return 0, false
		}
		v, _ := strconv.Atoi(string(b[s:i]))
		return v, true
	}
	var a, c bool
	num, a = rd()
	if !a || i >= len(b) || b[i] != ' ' {
		return 0, 0, false
	}
	i++
	gen, c = rd()
	if !c || !bytes.HasPrefix(b[i:], []byte(" obj")) {
		return 0, 0, false
	}
	return num, gen, true
}

func checkClassicXref(d []byte, pos, limit int) error {
	rows := 0
	next := func() (tok []byte, ok bool) { // whitespace separated token before limit
		for pos < limit && isWS(d[pos]) {
			pos++
		}
		s := pos
		for pos < limit && !isWS(d[pos]) {
			pos++
		}
		return d[s:pos], pos > s
	}
	atoi := func(b []byte, max int) (int, bool) {
		if len(b) == 0 || len(b) > max {
			return 0, false
		}
		v := 0
		for _, c := range b {
			if c < '0' || c > '9' {
				return 0, false
			}
			v = v*10 + int(c-'0')
		}
		return v, true
	}
	for {
		tok, ok := next()
		if !ok {
			return ambiguous()
		}
		if string(tok) == "trailer" {
			return nil
		}
		start, ok1 := atoi(tok, 10)
		ct, ok2 := next()
		count, ok3 := atoi(ct, 10)
		if !ok1 || !ok2 || !ok3 || count < 0 {
			return ambiguous()
		}
		rows += count
		if rows > maxXrefRows {
			return ambiguous()
		}
		for k := 0; k < count; k++ {
			o, a := next()
			gt, b := next()
			ty, c := next()
			offv, x := atoi(o, 10)
			genv, y := atoi(gt, 5)
			if !a || !b || !c || !x || !y || len(ty) != 1 || (ty[0] != 'n' && ty[0] != 'f') {
				return ambiguous()
			}
			if ty[0] == 'n' {
				if offv <= 0 || offv >= len(d) {
					return ambiguous()
				}
				num, gen, ok := objHeader(d[offv:min(len(d), offv+32)])
				if !ok || num != start+k || gen != genv {
					return ambiguous()
				}
			}
		}
	}
}
