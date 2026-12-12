#!/usr/bin/env python3
"""pdf_to_png.py - chuyen 1 trang PDF thanh anh PNG bang PyMuPDF.

Dung:  python3 pdf_to_png.py <in.pdf> <out.png> <so_trang> <canh_dai_nhat_px>
Ma thoat:  0 = thanh cong
           2 = loi PDF / tham so (thong bao o stderr)
           3 = chua cai PyMuPDF  (pip install pymupdf)

Thong bao loi viet khong dau (ASCII) de khong loi khi he thong dat locale C / POSIX.
Tuong thich Python 3.6 tro len (PyMuPDF ban moi can Python 3.8+).
"""
import sys

try:
    import pymupdf as fitz        # PyMuPDF >= 1.24.3
except ImportError:
    try:
        import fitz               # PyMuPDF ban cu
    except ImportError:
        sys.stderr.write("PyMuPDF is not installed (pip install pymupdf)\n")
        sys.exit(3)


def fail(msg):
    sys.stderr.write(msg + "\n")
    return 2


def main(argv):
    if len(argv) != 5:
        return fail("usage: pdf_to_png.py in.pdf out.png page max_side")
    src, dst = argv[1], argv[2]
    try:
        page_no = int(argv[3])
        max_side = int(argv[4])
    except ValueError:
        return fail("page and max_side must be integers")

    try:
        doc = fitz.open(src)
    except Exception as e:
        return fail("Cannot open PDF: %s" % e)

    try:
        if getattr(doc, "needs_pass", False):
            return fail("PDF is password protected")
        if page_no < 1 or page_no > doc.page_count:
            return fail("Wrong page range given (the PDF has %d pages)" % doc.page_count)

        page = doc[page_no - 1]
        longest = max(page.rect.width, page.rect.height)     # don vi: point; da tinh ca huong xoay trang
        if longest <= 0:
            return fail("The page has no size")
        zoom = max_side / float(longest)
        pix = page.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)   # nen trang, khong trong suot
        pix.save(dst)                                                        # dinh dang PNG theo duoi file
    except Exception as e:
        return fail("Cannot render the page: %s" % e)
    finally:
        doc.close()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))