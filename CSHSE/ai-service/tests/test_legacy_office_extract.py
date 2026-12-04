"""Legacy Word (.doc), RTF-named-.doc and picture-only .docx are readable.

Kennesaw (Dec 2026): two faculty CVs (.doc — one actually RTF) and the HS 4900
capstone outline (.doc) had no text, so the AI reviewer never saw them; two
appendix .docx files that are just a pasted dashboard screenshot read as "".
"""
import io
import zipfile
from pathlib import Path

import pytest

from app.evidence.office_extract import extract_text

FIX = Path(__file__).parent / "fixtures" / "legacy"
DOC_MIME = "application/msword"


def test_word97_doc_is_read():
    t = extract_text((FIX / "sample-cv.doc").read_bytes(), mime_type=DOC_MIME, filename="APPENDIX VI Jordan Example.doc")
    assert "CURRICULUM VITAE" in t
    assert "Jordan Example, Ph.D." in t
    assert "2004 Ph.D. Social Work, Example University" in t
    assert "\x00" not in t and "\r" not in t


def test_rtf_saved_as_doc_is_read():
    t = extract_text((FIX / "sample-cv-rtf.doc").read_bytes(), mime_type=DOC_MIME, filename="APPENDIX VI Jordan Example.doc")
    assert "Professor of Human Services" in t
    assert "\\rtf" not in t and "{" not in t


def test_negative_garbage_doc_still_rejected():
    with pytest.raises(ValueError):
        extract_text(b"this is not a word file at all", mime_type=DOC_MIME, filename="x.doc")


def _docx_with_only_picture(png: bytes) -> bytes:
    from docx import Document

    d = Document()
    d.add_picture(io.BytesIO(png))
    buf = io.BytesIO()
    d.save(buf)
    return buf.getvalue()


def _dashboard_png() -> bytes:
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGB", (520, 140), (250, 236, 190))  # small, colored panel
    dr = ImageDraw.Draw(img)
    try:
        font = ImageFont.load_default(size=14)
    except TypeError:  # Pillow < 10.1
        font = ImageFont.load_default()
    dr.text((10, 10), "Bachelor of Science in Nursing   25.0%   152", fill=(20, 20, 20), font=font)
    dr.text((10, 40), "Undeclared General Studies   12.5%   76", fill=(20, 20, 20), font=font)
    dr.text((10, 70), "Total Changes 607", fill=(20, 20, 20), font=font)
    buf = io.BytesIO()
    img.save(buf, "PNG")
    return buf.getvalue()


def test_picture_only_docx_is_ocrd_when_ocr_requested():
    pytest.importorskip("pytesseract")
    import shutil

    if not shutil.which("tesseract"):
        pytest.skip("tesseract binary not installed")
    data = _docx_with_only_picture(_dashboard_png())
    t = extract_text(data, mime_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document", filename="APPENDIX II 10 chart.docx", ocr=True)
    assert "Nursing" in t and "607" in t


def test_negative_picture_only_docx_without_ocr_stays_fast_and_empty():
    data = _docx_with_only_picture(_dashboard_png())
    t = extract_text(data, mime_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document", filename="APPENDIX II 10 chart.docx")
    assert t.strip() == ""


def test_negative_docx_with_text_is_not_ocrd():
    from docx import Document

    d = Document()
    d.add_paragraph("Advisory board minutes for the 2025-2026 academic year are attached as Appendix III.")
    buf = io.BytesIO()
    d.save(buf)
    t = extract_text(buf.getvalue(), filename="minutes.docx", ocr=True)
    assert t.strip().startswith("Advisory board minutes")
