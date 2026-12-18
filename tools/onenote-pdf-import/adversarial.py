#!/usr/bin/env python3
"""Derive ADVERSARIAL SYNTHETIC PDFs from the synthetic one-page fixture, where PDFKit may repair or accept a
damaged or ambiguous file. Reads only the synthetic fixture you name; writes only into a NEW directory.

  python3 -I adversarial.py --fixture ABS/recipe-onepage.pdf --two-page ABS/recipe-twopage.pdf --out ABS_NEW_DIR

Each variant lists the code the strict envelope policy must refuse it with ("" = must be accepted: a control).
"""
import argparse, os, sys


def variants(d, two):
    eof = d.rindex(b"%%EOF")
    sx = d.rindex(b"startxref")
    xr = int(d[sx + 9:eof].strip())
    tr = d.rindex(b"trailer")
    off_digits = str(xr).encode()
    wrong = bytearray(d)
    i = d.index(b"startxref") + len(b"startxref\n")
    wrong[i + len(off_digits) - 1] = ord("0") if off_digits[-1:] != b"0" else ord("1")  # off by a few bytes, same length
    entry = bytearray(d)
    ex = d.index(b"\n0000000000 65535 f") if b"\n0000000000 65535 f" in d else d.index(b"xref") + 4
    k = d.index(b" 00000 n", xr) - 10  # first in-use entry offset digits
    entry[k + 9] = ord("0") if d[k + 9:k + 10] != b"0" else ord("1")
    mid = bytearray(d)
    for j in range(2000, 2040):  # same length, inside the object stream area
        mid[j] ^= 0x55
    return {  # name -> (bytes, must_refuse_code)
        "drop-eof-marker": (d[:eof], "ambiguous_pdf"),
        "drop-startxref-and-eof": (d[:sx], "ambiguous_pdf"),
        "cut-inside-xref": (d[:xr + 40], "ambiguous_pdf"),
        "cut-before-trailer": (d[:tr], "ambiguous_pdf"),
        "cut-half": (d[:len(d) // 2], "ambiguous_pdf"),
        "trailing-garbage-after-eof": (d + b"GARBAGE-AFTER-EOF\n", "ambiguous_pdf"),
        "trailing-binary-64-nul": (d + b"\x00" * 64, "ambiguous_pdf"),
        "concatenated-two-documents": (d + two, "ambiguous_pdf"),
        "concatenated-same-document-twice": (d + d, "ambiguous_pdf"),
        "concatenated-with-newline": (d + b"\n" + two, "ambiguous_pdf"),
        "junk-prefix-before-header": (b"junk\n" + d, "not_pdf"),
        "plausible-header-plus-garbage": (b"%PDF-1.7\n" + b"garbage\x00\xff" * 64, "ambiguous_pdf"),
        "header-only": (b"%PDF-1.4\n", "ambiguous_pdf"),
        "wrong-startxref-offset": (bytes(wrong), "ambiguous_pdf"),
        "wrong-xref-entry-offset": (bytes(entry), "ambiguous_pdf"),
        "control-trailing-newlines-ok": (d + b"\n\n", ""),
        "observe-body-bytes-flipped": (bytes(mid), "observe"),  # envelope passes; PDFKit may repair or garble: observation only
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--fixture", required=True)
    ap.add_argument("--two-page", required=True)
    ap.add_argument("--out", required=True)
    a = ap.parse_args()
    os.makedirs(a.out, mode=0o700, exist_ok=False)
    v = variants(open(a.fixture, "rb").read(), open(a.two_page, "rb").read())
    with open(os.path.join(a.out, "MANIFEST.txt"), "w") as m:
        for name, (data, code) in sorted(v.items()):
            fd = os.open(os.path.join(a.out, name + ".pdf"), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            m.write("%s.pdf\texpected=%s\n" % (name, code or "accept"))
    print("ok %d variants" % len(v))


if __name__ == "__main__":
    sys.exit(main())
