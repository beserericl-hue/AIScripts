"""PDF self-studies → DOCX, so a PDF gets the SAME parsing as a Word upload.

Why: the template walker (python-docx) and the free-form self-study pipeline
(mammoth) both read DOCX. A PDF without MCC-narrative markers used to be sent
straight into mammoth, which failed with ``BadZipFile: File is not a zip file``
(Guttman CC, 2026-12-01: the official Associate template saved as PDF).

Strategy:
  1. Text PDFs (the normal case — a self-study or template exported from Word):
     rebuild a DOCX from PyMuPDF's own text, in reading order:
       * ruled tables (the official template's one-table-per-Standard layout:
         letter column + specification/Response column) become Word tables, so
         the template walker's tabular path works unchanged;
       * text blocks become paragraphs, split at the template's markers
         ("Standard N:", "a.", "Response:");
       * running page headers / footers / page numbers (the repeated "Council for
         Standards … Self-Study Template … July 2020 … 39" banner) are dropped so
         they never land in the middle of an answer;
       * pictures (charts, data tables saved as images) are kept, and web links
         are kept as text so reviewers still see the cited URLs.
     (A layout-reconstruction library, pdf2docx, was tried first: it rebuilt the
     tables but scrambled overlapping text — "Stellarsity of New York" — and lost
     whole Standards. PyMuPDF's text is exact.)
  2. Scanned PDFs (no text layer): OCR each page with tesseract into a simple DOCX.
  3. Encrypted / damaged PDFs raise ``PdfImportError`` with a message a program
     coordinator can act on.
"""
from __future__ import annotations

import collections
import io
import logging
import re
from dataclasses import dataclass, field
from pathlib import Path

log = logging.getLogger(__name__)

# Below this many extractable characters per page (on average) the PDF is
# treated as a scan and OCR'd.
SCANNED_CHARS_PER_PAGE = 40
OCR_MAX_PAGES = 400
OCR_DPI = 200
# A header/footer line repeated on at least this share of pages is page furniture.
REPEAT_SHARE = 0.3
TOP_BAND, BOTTOM_BAND = 0.2, 0.9      # fractions of page height
MIN_IMAGE_SIDE = 40                    # skip spacer pixels / bullets / icons

# Template markers that must start their own paragraph.
_MARK_RE = re.compile(r"^\s*(?:[a-z]\.\s*$|[a-z]\.\s+\S|Response\s*:|Standard\s+\d+\s*:)", re.I)
_LETTER_ONLY_RE = re.compile(r"^\s*[a-z]\.\s*$", re.I)
# "a ." / "b ." — PDF word spacing splits the letter from its period.
_SPACED_LETTER_RE = re.compile(r"^(\s*)([a-z])\s+\.(?=\s|$)", re.I)
_STD_ROOT_RE = re.compile(r"^\s*Standard\s+(\d{1,2})\s*:", re.I)
_SECTION_BREAK_RE = re.compile(
    r"^\s*(?:[IVX]{1,4}\.\s+\S|[A-J]\.\s+[A-Z][a-z]|\d{1,2}\.\s+[A-Z][a-z]|.{0,40}\bMatrix\b)"
)
_BARE_SPEC_RE = re.compile(r"^\s*([a-j])\.\s+(\S.*)$", re.I | re.S)


class PdfImportError(Exception):
    """A PDF that cannot be imported; ``str(exc)`` is shown to the user."""


@dataclass
class PdfConversion:
    method: str                 # "text" | "ocr"
    pages: int
    text_chars: int             # extractable text in the PDF
    docx_paragraphs: int = 0
    docx_tables: int = 0
    images: int = 0
    notes: list[str] = field(default_factory=list)

    def summary(self) -> str:
        how = "text layer" if self.method == "text" else "OCR"
        s = (f"{self.pages} pages read from the {how}: {self.docx_paragraphs} paragraphs, "
             f"{self.docx_tables} tables, {self.images} images")
        if self.notes:
            s += " (" + "; ".join(self.notes) + ")"
        return s


def is_pdf(path: str | Path) -> bool:
    try:
        with open(path, "rb") as fh:
            return fh.read(5).startswith(b"%PDF")
    except OSError:
        return False


def is_zip(path: str | Path) -> bool:
    """DOCX files are ZIP containers (PK\\x03\\x04)."""
    try:
        with open(path, "rb") as fh:
            return fh.read(4) == b"PK\x03\x04"
    except OSError:
        return False


def _open_pdf(pdf_path: Path):
    import fitz  # PyMuPDF

    try:
        doc = fitz.open(str(pdf_path))
    except Exception as exc:  # noqa: BLE001
        raise PdfImportError(
            "This PDF could not be opened — it may be damaged. Re-export it from Word "
            "(File → Save As → PDF) or upload the .docx instead."
        ) from exc
    if doc.needs_pass:
        doc.close()
        raise PdfImportError(
            "This PDF is password-protected. Remove the password (or upload the Word .docx) "
            "and import again."
        )
    return doc


def _norm(s: str) -> str:
    return re.sub(r"\s+", " ", s or "").strip().lower()


def _clean_line(s: str) -> str:
    s = (s or "").replace(" ", " ")
    return _SPACED_LETTER_RE.sub(lambda m: f"{m.group(1)}{m.group(2)}.", s)


def _block_text(b: dict) -> list[str]:
    return [_clean_line("".join(sp.get("text", "") for sp in ln.get("spans", []))) for ln in b.get("lines", [])]


def _reflow(lines: list[str]) -> list[str]:
    """Lines of one text block → paragraphs, splitting at template markers."""
    out: list[str] = []
    cur: list[str] = []

    def flush() -> None:
        s = " ".join(cur).strip()
        s = re.sub(r"(\w)- (\w)", r"\1\2", s)          # de-hyphenate line breaks
        s = re.sub(r"\s+", " ", s)
        # The letter and its period are often separate PDF lines ("a" / "."),
        # so normalise again after joining: "a ." → "a.".
        s = _clean_line(s)
        if s:
            out.append(s)
        cur.clear()

    for ln in lines:
        if _MARK_RE.match(ln) and cur:
            flush()
        if ln.strip():
            cur.append(ln.strip())
        if _LETTER_ONLY_RE.match(ln):
            flush()
    flush()
    return out


def _cell_paragraphs(text: str) -> list[str]:
    """A table cell's text (newline-separated lines) → reflowed paragraphs."""
    return _reflow([_clean_line(x) for x in (text or "").split("\n")])


def _image_bytes(block: dict) -> bytes | None:
    """Image block → bytes python-docx can embed (PNG/JPEG/GIF/BMP)."""
    data = block.get("image")
    if not data:
        return None
    ext = (block.get("ext") or "").lower()
    if ext in ("png", "jpeg", "jpg", "gif", "bmp"):
        return data
    try:  # jpx / jbig2 / tiff … → PNG
        from PIL import Image

        im = Image.open(io.BytesIO(data))
        buf = io.BytesIO()
        im.convert("RGBA" if im.mode in ("P", "LA", "RGBA") else "RGB").save(buf, format="PNG")
        return buf.getvalue()
    except Exception:  # noqa: BLE001
        return None


def _build_docx_from_text(doc, docx_path: Path) -> tuple[int, int, int]:
    """Rebuild the PDF as a DOCX from its text layer. Returns (paragraphs, tables, images)."""
    import fitz
    from docx import Document
    from docx.shared import Inches

    pages = []
    edge_text = collections.Counter()
    edge_imgs = collections.Counter()
    for page in doc:
        H = page.rect.height or 1
        d = page.get_text("dict")
        # Tables MUST be extracted while this page is current (PyMuPDF's table
        # objects read the page's live text page).
        tables: list[tuple] = []
        try:
            for t in page.find_tables().tables:
                rows = [r for r in t.extract() if any((c or "").strip() for c in r)]
                if rows and max(len(r) for r in rows) >= 2:
                    tables.append((fitz.Rect(t.bbox), rows))
        except Exception:  # noqa: BLE001 — table detection is best-effort
            tables = []
        links = [(fitz.Rect(lk["from"]), lk.get("uri")) for lk in page.get_links() if lk.get("uri")]
        pages.append((H, d, tables, links))
        seen_t, seen_i = set(), set()
        for b in d.get("blocks", []):
            y0, y1 = b["bbox"][1], b["bbox"][3]
            if not (y1 < TOP_BAND * H or y0 > BOTTOM_BAND * H):
                continue
            if b.get("type") == 0:
                t = _norm(" ".join(_block_text(b)))
                if t and t not in seen_t:
                    seen_t.add(t)
                    edge_text[t] += 1
            elif b.get("type") == 1:
                k = (tuple(round(x) for x in b["bbox"]), b.get("width"), b.get("height"))
                if k not in seen_i:
                    seen_i.add(k)
                    edge_imgs[k] += 1

    repeat = max(3, REPEAT_SHARE * len(pages))
    out = Document()
    n_par = n_tab = n_img = 0
    # A bare spec letter ("a.") is often its own PDF block, with the
    # specification text in the next block. The template walker reads
    # "a. <specification>" as one paragraph, so hold the letter and prefix it
    # onto the next text paragraph.
    pending_letter: list[str] = []
    # Paragraph-form standards: the template walker reads specs as "16.a. …"
    # (Handbook form); a bare "a. …" is only understood inside a table. Track
    # the current Standard and the NEXT expected letter, and qualify a bare
    # letter only when it is exactly that next letter — so an "a." list inside
    # an answer is never mistaken for a specification.
    ctx = {"std": None, "next": "a"}

    def qualify(text: str) -> str:
        m = _STD_ROOT_RE.match(text)
        if m:
            ctx["std"], ctx["next"] = m.group(1), "a"
            return text
        if _SECTION_BREAK_RE.match(text):
            # A new template section ("II. Curriculum", "Matrix of CSHSE
            # Standards…", "J. Evaluation of…", "9. Self-Development") ends the
            # current Standard — its own a./b./c. instructions are not specs.
            ctx["std"] = None
            return text
        m = _BARE_SPEC_RE.match(text)
        if m and ctx["std"] and m.group(1).lower() == ctx["next"]:
            letter = m.group(1).lower()
            ctx["next"] = chr(ord(letter) + 1)
            return f"{ctx['std']}.{letter}. {m.group(2)}"
        return text

    def note_table(rows: list) -> None:
        for row in rows:
            first = (row[0] or "").strip() if row else ""
            m = _STD_ROOT_RE.match(first)
            if m:
                ctx["std"], ctx["next"] = m.group(1), "a"
                continue
            lm = re.match(r"^([a-j])[.)]?$", first, re.I)
            if lm and ctx["std"]:
                ctx["next"] = chr(ord(lm.group(1).lower()) + 1)

    lone_char: list[str] = []

    def emit(text: str) -> None:
        nonlocal n_par
        # A letter and its period can even be separate BLOCKS: "a" then ".".
        if lone_char:
            ch = lone_char.pop()
            if text.strip() in (".", ")"):
                text = f"{ch}."
            else:
                emit_plain(ch)
        if re.fullmatch(r"\s*[a-j]\s*", text, re.I):
            lone_char.append(text.strip())
            return
        emit_plain(text)

    def emit_plain(text: str) -> None:
        nonlocal n_par
        if _LETTER_ONLY_RE.match(text):
            if pending_letter:
                out.add_paragraph(pending_letter.pop())
                n_par += 1
            pending_letter.append(text.strip())
            return
        if pending_letter:
            letter = pending_letter.pop()
            if not _MARK_RE.match(text):
                text = f"{letter} {text}"
            else:
                out.add_paragraph(letter)
                n_par += 1
        out.add_paragraph(qualify(text))
        n_par += 1

    def flush_letter() -> None:
        nonlocal n_par
        if lone_char:
            emit_plain(lone_char.pop())
        if pending_letter:
            out.add_paragraph(pending_letter.pop())
            n_par += 1
    for H, d, tables, links in pages:
        items: list[tuple] = [(bb.y0, bb.x0, "table", rows) for bb, rows in tables]
        boxes = [bb for bb, _ in tables]
        used_links: set[str] = set()
        for b in d.get("blocks", []):
            r = fitz.Rect(b["bbox"])
            if any(bb.intersects(r) and (bb & r).get_area() > 0.6 * max(r.get_area(), 1) for bb in boxes):
                continue  # already inside a table
            y0, y1 = b["bbox"][1], b["bbox"][3]
            edge = y1 < TOP_BAND * H or y0 > BOTTOM_BAND * H
            if b.get("type") == 1:
                k = (tuple(round(x) for x in b["bbox"]), b.get("width"), b.get("height"))
                if (edge and edge_imgs[k] >= repeat) or min(b.get("width", 0), b.get("height", 0)) < MIN_IMAGE_SIDE:
                    continue  # logo in the running header, spacer, bullet
                items.append((y0, b["bbox"][0], "img", b))
                continue
            lines = _block_text(b)
            t = _norm(" ".join(lines))
            if not t:
                continue
            if edge and (edge_text[t] >= repeat or re.fullmatch(r"(page\s*)?\d{1,4}", t)):
                continue  # running header / footer / page number
            # Keep the web links that sit in this block as text (the reviewer
            # reads cited URLs; the PDF stores them as link annotations).
            for rect, uri in links:
                if uri and uri not in used_links and rect.intersects(r) and uri not in " ".join(lines):
                    lines = lines + [f"({uri})"]
                    used_links.add(uri)
            items.append((y0, b["bbox"][0], "text", lines))
        items.sort(key=lambda x: (round(x[0]), x[1]))

        for _, _, kind, obj in items:
            if kind != "text":
                flush_letter()
            if kind == "table":
                note_table(obj)
                ncol = max(len(r) for r in obj)
                tb = out.add_table(rows=len(obj), cols=ncol)
                for i, row in enumerate(obj):
                    for j in range(ncol):
                        cell = tb.cell(i, j)
                        paras = _cell_paragraphs(row[j] if j < len(row) else "")
                        if paras:
                            cell.paragraphs[0].text = paras[0]
                            for extra in paras[1:]:
                                cell.add_paragraph(extra)
                n_tab += 1
            elif kind == "img":
                data = _image_bytes(obj)
                if not data:
                    continue
                try:
                    width_in = min(6.0, max(1.0, (obj["bbox"][2] - obj["bbox"][0]) / 72.0))
                    out.add_picture(io.BytesIO(data), width=Inches(width_in))
                    n_img += 1
                except Exception:  # noqa: BLE001 — an unreadable picture never sinks the import
                    continue
            else:
                for p in _reflow(obj):
                    emit(p)
    flush_letter()
    out.save(str(docx_path))
    return n_par, n_tab, n_img


def _docx_counts(docx_path: Path) -> tuple[int, int, int]:
    """(non-empty paragraphs incl. table cells, tables, total chars)."""
    from docx import Document

    d = Document(str(docx_path))
    paras = [p.text for p in d.paragraphs if (p.text or "").strip()]
    chars = sum(len(p) for p in paras)
    cells = 0
    for t in d.tables:
        for row in t.rows:
            for cell in row.cells:
                for p in cell.paragraphs:
                    if (p.text or "").strip():
                        cells += 1
                        chars += len(p.text)
    return len(paras) + cells, len(d.tables), chars


def _ocr_to_docx(doc, docx_path: Path, max_pages: int = OCR_MAX_PAGES) -> int:
    """OCR each page into a plain DOCX. Returns pages OCR'd."""
    import pytesseract
    from docx import Document
    from docx.enum.text import WD_BREAK
    from PIL import Image

    out = Document()
    done = 0
    last = min(doc.page_count, max_pages)
    for i, page in enumerate(doc):
        if i >= max_pages:
            break
        pix = page.get_pixmap(dpi=OCR_DPI)
        img = Image.open(io.BytesIO(pix.tobytes("png")))
        text = pytesseract.image_to_string(img) or ""
        for p in _reflow([_clean_line(x) for x in text.splitlines()]):
            out.add_paragraph(p)
        if i + 1 < last:
            out.add_paragraph().add_run().add_break(WD_BREAK.PAGE)
        done += 1
    out.save(str(docx_path))
    return done


def convert_pdf_to_docx(pdf_path: str | Path, docx_path: str | Path) -> PdfConversion:
    """Convert a PDF self-study into a DOCX the normal pipelines can read."""
    pdf_path, docx_path = Path(pdf_path), Path(docx_path)
    doc = _open_pdf(pdf_path)
    try:
        pages = doc.page_count
        if pages == 0:
            raise PdfImportError("This PDF has no pages.")
        text_chars = sum(len((p.get_text() or "").strip()) for p in doc)
        scanned = text_chars < SCANNED_CHARS_PER_PAGE * pages

        notes: list[str] = []
        if not scanned:
            n_par, n_tab, n_img = _build_docx_from_text(doc, docx_path)
            _, _, chars = _docx_counts(docx_path)
            # Safety net: if the rebuild lost most of the text, OCR instead of
            # importing a near-empty document.
            if chars >= 0.5 * text_chars:
                return PdfConversion("text", pages, text_chars, n_par, n_tab, n_img)
            notes.append(f"text rebuild kept only {chars} of {text_chars} characters; used OCR")
            log.warning("pdf text rebuild lost text (%s/%s chars) — falling back to OCR", chars, text_chars)

        try:
            ocr_pages = _ocr_to_docx(doc, docx_path)
        except Exception as exc:  # noqa: BLE001
            raise PdfImportError(
                "This PDF looks like a scan (no selectable text) and could not be read by OCR. "
                "Please upload the Word .docx, or a PDF exported from Word."
            ) from exc
        paras, tables, chars = _docx_counts(docx_path)
        if chars < 20:
            raise PdfImportError(
                "No readable text was found in this PDF (it looks like a scan of images). "
                "Please upload the Word .docx, or a PDF exported from Word."
            )
        if scanned:
            notes.append("scanned PDF — text read by OCR")
        if pages > ocr_pages:
            notes.append(f"OCR limited to the first {ocr_pages} pages")
        return PdfConversion("ocr", pages, text_chars, paras, tables, 0, notes)
    finally:
        doc.close()


NOT_DOCX_OR_PDF_MESSAGE = (
    "This file is not a Word (.docx) or PDF document. If it is an older Word .doc "
    "file, open it in Word and choose File → Save As → Word Document (.docx) or PDF, "
    "then import again."
)
