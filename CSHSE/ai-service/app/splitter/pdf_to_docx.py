"""PDF self-studies → DOCX, so a PDF gets the SAME parsing as a Word upload.

Why: the template walker (python-docx) and the free-form self-study pipeline
(mammoth) both read DOCX. A PDF without MCC-narrative markers used to be sent
straight into mammoth, which failed with ``BadZipFile: File is not a zip file``
(Guttman CC, 2026-12-01: the official Associate template saved as PDF).

Strategy:
  1. Text PDFs (the normal case — a self-study or template exported from Word):
     convert with pdf2docx, which rebuilds paragraphs AND tables, so the official
     template's per-Standard tables, lettered spec cells and "Response:" markers
     survive and format detection / the template walker work unchanged.
  2. Scanned PDFs (no text layer): OCR each page with tesseract and write the
     text into a simple DOCX (one paragraph per line, page breaks preserved).
  3. Encrypted / unreadable PDFs raise ``PdfImportError`` with a message a
     program coordinator can act on.
"""
from __future__ import annotations

import io
import logging
from dataclasses import dataclass, field
from pathlib import Path

log = logging.getLogger(__name__)

# Below this many extractable characters per page (on average) the PDF is
# treated as a scan and OCR'd.
SCANNED_CHARS_PER_PAGE = 40
OCR_MAX_PAGES = 400
OCR_DPI = 200


class PdfImportError(Exception):
    """A PDF that cannot be imported; ``str(exc)`` is shown to the user."""


@dataclass
class PdfConversion:
    method: str                 # "pdf2docx" | "ocr"
    pages: int
    text_chars: int             # extractable text in the PDF
    docx_paragraphs: int = 0
    docx_tables: int = 0
    notes: list[str] = field(default_factory=list)

    def summary(self) -> str:
        s = f"{self.pages} pages via {self.method}: {self.docx_paragraphs} paragraphs, {self.docx_tables} tables"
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
    for i, page in enumerate(doc):
        if i >= max_pages:
            break
        pix = page.get_pixmap(dpi=OCR_DPI)
        img = Image.open(io.BytesIO(pix.tobytes("png")))
        text = pytesseract.image_to_string(img) or ""
        for line in text.splitlines():
            if line.strip():
                out.add_paragraph(line.strip())
        if i + 1 < min(doc.page_count, max_pages):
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

        if not scanned:
            from pdf2docx import Converter

            cv = Converter(str(pdf_path))
            try:
                cv.convert(str(docx_path), multi_processing=False)
            finally:
                cv.close()
            paras, tables, chars = _docx_counts(docx_path)
            res = PdfConversion("pdf2docx", pages, text_chars, paras, tables)
            # Safety net: a conversion that lost most of the text (exotic
            # layouts) falls back to OCR rather than importing a near-empty doc.
            if chars >= 0.3 * text_chars:
                return res
            res.notes.append(f"layout conversion kept only {chars} of {text_chars} characters; used OCR")
            log.warning("pdf2docx lost text (%s/%s chars) — falling back to OCR", chars, text_chars)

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
        res = PdfConversion("ocr", pages, text_chars, paras, tables)
        if scanned:
            res.notes.append("scanned PDF — text read by OCR")
        if pages > ocr_pages:
            res.notes.append(f"OCR limited to the first {ocr_pages} pages")
        return res
    finally:
        doc.close()


NOT_DOCX_OR_PDF_MESSAGE = (
    "This file is not a Word (.docx) or PDF document. If it is an older Word .doc "
    "file, open it in Word and choose File → Save As → Word Document (.docx) or PDF, "
    "then import again."
)
