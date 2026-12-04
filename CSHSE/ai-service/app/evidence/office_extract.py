"""Office-format (xlsx / pptx / docx) → text extractors for the bulk
supporting-evidence flow.

The bulk-evidence uploader lets a coordinator drop a folder of supporting
files (agendas, syllabi, enrollment spreadsheets, program decks) that the
self-study REFERENCES but that carry no standard/sub-standard number. To
recommend a placement we need the file's plain text so it can be (a) matched
against the imported narratives by name/content and (b) fed to the
``/ai/placement/recommend`` SpecMatcher.

pypdf (PDF) and mammoth (DOCX) already live in the service; this module adds
the two missing Office formats with light-weight, pure-Python readers:

* xlsx  → ``openpyxl`` (read-only, values only — no formulas / styles)
* pptx  → ``python-pptx`` (every shape's text frame + table cells + notes)

Both raise ``ValueError`` on malformed / oversized input so the route handler
can surface a 400 rather than a 502.
"""
from __future__ import annotations

import io
import re


_MAX_BYTES = 50 * 1024 * 1024  # 50 MB — matches the upload cap.
# Cap the extracted text so a giant workbook can't blow the placement prompt.
_MAX_TEXT_CHARS = 200_000


def _guard(data: bytes, label: str) -> None:
    if not data:
        raise ValueError(f"{label} is empty")
    if len(data) > _MAX_BYTES:
        raise ValueError(
            f"{label} exceeds {_MAX_BYTES // (1024 * 1024)} MB cap "
            f"(got {len(data) // (1024 * 1024)} MB)"
        )


def extract_text_from_xlsx_bytes(data: bytes) -> str:
    """Flatten every sheet of an xlsx to tab-separated rows.

    Sheet names become headers so a placement match can see e.g. an
    "Enrollment" or "Graduation Rates" tab title, which is often the strongest
    signal for which standard a workbook supports.
    """
    _guard(data, "xlsx")
    from openpyxl import load_workbook

    try:
        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    except Exception as exc:  # noqa: BLE001 — openpyxl raises many types
        raise ValueError(f"could not read xlsx: {exc}") from exc

    out: list[str] = []
    try:
        for ws in wb.worksheets:
            out.append(f"# Sheet: {ws.title}")
            for row in ws.iter_rows(values_only=True):
                cells = [str(c) for c in row if c is not None and str(c).strip()]
                if cells:
                    out.append("\t".join(cells))
                if sum(len(s) for s in out) > _MAX_TEXT_CHARS:
                    break
    finally:
        wb.close()

    return "\n".join(out)[:_MAX_TEXT_CHARS]


def extract_text_from_pptx_bytes(data: bytes) -> str:
    """Pull every slide's text (shapes, tables, speaker notes) as markdown.

    Slides are separated by a blank line and headed ``## Slide N`` so the
    downstream chunker/matcher can use slide boundaries as soft cuts and see
    slide titles.
    """
    _guard(data, "pptx")
    from pptx import Presentation

    try:
        prs = Presentation(io.BytesIO(data))
    except Exception as exc:  # noqa: BLE001 — python-pptx raises many types
        raise ValueError(f"could not read pptx: {exc}") from exc

    out: list[str] = []
    for i, slide in enumerate(prs.slides, start=1):
        out.append(f"## Slide {i}")
        for shape in slide.shapes:
            try:
                if shape.has_table:
                    for r in shape.table.rows:
                        cells = [c.text.strip() for c in r.cells if c.text.strip()]
                        if cells:
                            out.append("\t".join(cells))
                    continue
            except Exception:  # noqa: BLE001 — shape.has_table can raise on odd shapes
                pass
            if getattr(shape, "has_text_frame", False):
                txt = shape.text_frame.text.strip()
                if txt:
                    out.append(txt)
        # Speaker notes frequently spell out the narrative context.
        try:
            if slide.has_notes_slide:
                notes = slide.notes_slide.notes_text_frame.text.strip()
                if notes:
                    out.append(f"(notes) {notes}")
        except Exception:  # noqa: BLE001
            pass
        if sum(len(s) for s in out) > _MAX_TEXT_CHARS:
            break

    return "\n\n".join(out)[:_MAX_TEXT_CHARS]


def extract_text_from_docx_bytes(data: bytes, ocr: bool = False) -> str:
    """DOCX → plain text via mammoth (already used by the import path).

    A .docx whose only content is a picture (a pasted chart or screenshot —
    e.g. "Percentage of Students Changing Majors") has no text; with ``ocr``
    its embedded images are read instead.
    """
    _guard(data, "docx")
    import mammoth

    try:
        result = mammoth.extract_raw_text(io.BytesIO(data))
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f"could not read docx: {exc}") from exc
    text = (result.value or "")
    if ocr and len(re.sub(r"\s+", "", text)) < 40:
        ocr_text = _ocr_docx_images(data)
        if ocr_text:
            text = (text.strip() + "\n\n" + ocr_text).strip()
    return text[:_MAX_TEXT_CHARS]


def _ocr_docx_images(data: bytes, max_images: int = 12) -> str:
    """OCR the pictures stored inside a .docx (word/media/*)."""
    import zipfile

    try:
        z = zipfile.ZipFile(io.BytesIO(data))
    except Exception:  # noqa: BLE001
        return ""
    names = [n for n in z.namelist() if n.startswith("word/media/") and n.lower().endswith(_IMAGE_EXTS)]
    out = [_ocr_image_bytes(z.read(n)) for n in sorted(names)[:max_images]]
    return "\n\n".join(t for t in out if t).strip()


# ── Legacy Word 97-2003 (.doc) and RTF ─────────────────────────────────────

_OLE_MAGIC = b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1"


def extract_text_from_rtf_bytes(data: bytes) -> str:
    """RTF → plain text (CVs are often RTF files saved with a .doc name)."""
    _guard(data, "rtf")
    from striprtf.striprtf import rtf_to_text

    try:
        raw = data.decode("latin-1")
        text = rtf_to_text(raw, errors="ignore")
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f"could not read rtf: {exc}") from exc
    return _tidy(text)[:_MAX_TEXT_CHARS]


def extract_text_from_doc_bytes(data: bytes) -> str:
    """Word 97-2003 binary .doc → plain text, pure Python.

    Reads the document's piece table (the CLX in the table stream) per the
    [MS-DOC] spec: each piece is either 8-bit cp1252 ("compressed") or UTF-16.
    Field codes (``\\x13 code \\x14 result \\x15``) keep only their result.
    """
    _guard(data, "doc")
    import struct

    import olefile

    try:
        ole = olefile.OleFileIO(io.BytesIO(data))
    except Exception as exc:  # noqa: BLE001
        raise ValueError(f"could not read doc: {exc}") from exc
    try:
        if not ole.exists("WordDocument"):
            raise ValueError("not a Word document (no WordDocument stream)")
        wd = ole.openstream("WordDocument").read()
        if len(wd) < 0x01AA:
            raise ValueError("Word document header too short")
        flags = struct.unpack_from("<H", wd, 0x0A)[0]
        if flags & 0x0100:
            raise ValueError("document is password-protected")
        table_name = "1Table" if flags & 0x0200 else "0Table"
        fc_clx, lcb_clx = struct.unpack_from("<II", wd, 0x01A2)
        text = ""
        if ole.exists(table_name) and lcb_clx:
            tbl = ole.openstream(table_name).read()
            text = _doc_text_from_clx(wd, tbl[fc_clx:fc_clx + lcb_clx])
        if not text.strip():
            # Very old / fast-saved files: fall back to the contiguous text run.
            fc_min, fc_mac = struct.unpack_from("<II", wd, 0x18)
            if 0 < fc_min < fc_mac <= len(wd):
                text = wd[fc_min:fc_mac].decode("cp1252", errors="ignore")
    finally:
        ole.close()
    return _tidy(_clean_word_text(text))[:_MAX_TEXT_CHARS]


def _doc_text_from_clx(wd: bytes, clx: bytes) -> str:
    import struct

    i = 0
    while i < len(clx) and clx[i] == 0x01:  # Prc (property modifiers) — skip
        cb = struct.unpack_from("<H", clx, i + 1)[0]
        i += 3 + cb
    if i >= len(clx) or clx[i] != 0x02:
        return ""
    lcb = struct.unpack_from("<I", clx, i + 1)[0]
    plc = clx[i + 5:i + 5 + lcb]
    n = (len(plc) - 4) // 12  # (n+1) CPs of 4 bytes + n PCDs of 8 bytes
    if n <= 0:
        return ""
    cps = struct.unpack_from(f"<{n + 1}I", plc, 0)
    parts: list[str] = []
    for k in range(n):
        fc_raw = struct.unpack_from("<I", plc, 4 * (n + 1) + 8 * k + 2)[0]
        count = cps[k + 1] - cps[k]
        if count <= 0:
            continue
        if fc_raw & 0x40000000:
            start = (fc_raw & 0x3FFFFFFF) // 2
            parts.append(wd[start:start + count].decode("cp1252", errors="ignore"))
        else:
            parts.append(wd[fc_raw:fc_raw + 2 * count].decode("utf-16-le", errors="ignore"))
        if sum(len(p) for p in parts) > _MAX_TEXT_CHARS:
            break
    return "".join(parts)


def _clean_word_text(text: str) -> str:
    # Field codes: keep the displayed result, drop the instruction.
    text = re.sub(r"\x13[^\x13\x14\x15]*\x14", "", text)
    text = re.sub(r"\x13[^\x13\x14\x15]*\x15", "", text)
    text = text.replace("\x15", "")
    text = text.replace("\r", "\n").replace("\x07", "\t").replace("\x0b", "\n").replace("\x0c", "\n")
    text = text.replace("\x1e", "-").replace("\x1f", "")
    return re.sub(r"[\x00-\x08\x0e-\x1d]", "", text)


def _tidy(text: str) -> str:
    text = re.sub(r"[ \t]+\n", "\n", text or "")
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def _ocr_image_bytes(data: bytes, upscale: bool = True) -> str:
    """OCR one image (screenshots of course activities, scanned letters).
    Returns "" when tesseract / Pillow are unavailable.

    Screenshots (dashboards, charts pasted into Word) are usually small with
    ~10px type on colored panels, which tesseract misreads; ``upscale`` reads
    them in grayscale at up to 3x with auto-contrast (rasterized PDF pages are
    already at OCR resolution and pass ``upscale=False``)."""
    try:
        import pytesseract
        from PIL import Image, ImageOps
    except Exception:  # noqa: BLE001
        return ""
    try:
        img = Image.open(io.BytesIO(data))
        img.load()
        if upscale and img.width and img.width < 2000:
            factor = max(1, min(3, 3000 // img.width))
            g = img.convert("L")
            if factor > 1:
                g = g.resize((img.width * factor, img.height * factor), Image.LANCZOS)
            img = ImageOps.autocontrast(g)
        elif img.mode not in ("RGB", "L"):
            img = img.convert("RGB")
        return (pytesseract.image_to_string(img) or "").strip()[:_MAX_TEXT_CHARS]
    except Exception:  # noqa: BLE001
        return ""


def _ocr_pdf_bytes(data: bytes, max_pages: int = 12, dpi: int = 170) -> str:
    """OCR an image-only / scanned PDF (no text layer). Page-capped for time."""
    try:
        import fitz  # PyMuPDF
    except Exception:  # noqa: BLE001
        return ""
    try:
        doc = fitz.open(stream=data, filetype="pdf")
    except Exception:  # noqa: BLE001
        return ""
    out: list[str] = []
    try:
        for i, page in enumerate(doc):
            if i >= max_pages:
                break
            try:
                out.append(_ocr_image_bytes(page.get_pixmap(dpi=dpi).tobytes("png"), upscale=False))
            except Exception:  # noqa: BLE001
                continue
    finally:
        try:
            doc.close()
        except Exception:  # noqa: BLE001
            pass
    return "\n\n".join(t for t in out if t).strip()[:_MAX_TEXT_CHARS]


_IMAGE_EXTS = (".png", ".jpg", ".jpeg", ".gif", ".webp", ".tif", ".tiff")


# mimeType / extension → extractor. The route handler resolves by whichever it
# has; extension wins when the browser sends a generic octet-stream.
# ``ocr=True`` (the slower backfill pass only) also reads images and PDFs that
# have no text layer — screenshots and scans are common supporting evidence.
def extract_text(data: bytes, *, mime_type: str = "", filename: str = "", ocr: bool = False) -> str:
    """Dispatch to the right extractor by mimeType then filename extension.

    Returns the extracted text (possibly empty). Raises ``ValueError`` for an
    unsupported type so the caller can 415 rather than silently returning "".
    """
    mt = (mime_type or "").lower()
    fn = (filename or "").lower()

    def is_(kind: str, *exts: str) -> bool:
        return kind in mt or any(fn.endswith(e) for e in exts)

    if is_("spreadsheetml", ".xlsx"):
        return extract_text_from_xlsx_bytes(data)
    if is_("presentationml", ".pptx"):
        return extract_text_from_pptx_bytes(data)
    if is_("wordprocessingml", ".docx"):
        return extract_text_from_docx_bytes(data, ocr=ocr)
    # Older Word / RTF — decided by the bytes, since a ".doc" is often RTF.
    head = (data or b"")[:16]
    if head.lstrip().startswith(b"{\\rtf"):
        return extract_text_from_rtf_bytes(data)
    if head.startswith(_OLE_MAGIC) and (is_("msword", ".doc", ".dot") or not fn):
        return extract_text_from_doc_bytes(data)
    if is_("rtf", ".rtf"):
        return extract_text_from_rtf_bytes(data)
    if is_("pdf", ".pdf"):
        from .pdf_extract import extract_text_from_pdf_bytes

        text = extract_text_from_pdf_bytes(data)
        if ocr and len(re.sub(r"\s+", "", text or "")) < 40:
            return _ocr_pdf_bytes(data) or text
        return text
    if ocr and (mt.startswith("image/") or fn.endswith(_IMAGE_EXTS)):
        return _ocr_image_bytes(data)
    raise ValueError(f"unsupported file type for text extraction: mime={mime_type!r} name={filename!r}")
