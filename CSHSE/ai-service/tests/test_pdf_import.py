"""PDF self-study import (Guttman CC, 2026-12-01).

A PDF without MCC-narrative markers was sent straight into the DOCX reader and
failed with ``BadZipFile: File is not a zip file``. PDFs are now converted to
DOCX (pdf2docx; OCR for scans) and then get the normal template / self-study
parsing. These tests pin the converter and the dispatcher.
"""
from __future__ import annotations

import shutil
from pathlib import Path

import pytest

fitz = pytest.importorskip("fitz")
pytest.importorskip("pdf2docx")

from app import import_jobs  # noqa: E402
from app.splitter.format_detector import detect_format  # noqa: E402
from app.splitter.pdf_to_docx import (  # noqa: E402
    NOT_DOCX_OR_PDF_MESSAGE, PdfImportError, convert_pdf_to_docx, is_pdf, is_zip,
)

TEMPLATE_LINES = [
    "Council for Standards in Human Service Education",
    "Self-Study Template",
    "ASSOCIATE DEGREE IN HUMAN SERVICES",
]


def _template_pdf(path: Path) -> Path:
    """A small text PDF shaped like the official template: Standard headings,
    lettered specifications and Response: markers, one table per Standard."""
    doc = fitz.open()
    page = doc.new_page()
    y = 60
    for line in TEMPLATE_LINES:
        page.insert_text((60, y), line, fontsize=12)
        y += 18
    for std in range(1, 4):
        page = doc.new_page()
        page.insert_text((60, 60), f"Standard {std}: The program meets requirement number {std}.", fontsize=11)
        y = 90
        for letter in "abc":
            page.insert_text((60, y), f"{letter}. Provide documentation for specification {std}.{letter} of the standard.", fontsize=10)
            page.insert_text((60, y + 16), "Response:", fontsize=10)
            page.insert_text((60, y + 32), f"Our program addresses {std}.{letter} through advising, assessment and review.", fontsize=10)
            y += 70
    doc.save(str(path))
    return path


def _scanned_pdf(path: Path, tmp: Path) -> Path:
    """A PDF whose page is only an IMAGE of text (no text layer)."""
    from PIL import Image, ImageDraw, ImageFont

    img = Image.new("RGB", (1700, 600), "white")
    d = ImageDraw.Draw(img)
    try:
        font = ImageFont.truetype("Arial.ttf", 48)
    except Exception:  # noqa: BLE001
        font = ImageFont.load_default()
    d.text((60, 60), "Standard 1: Institutional Requirements", fill="black", font=font)
    d.text((60, 160), "Response: The college is regionally accredited.", fill="black", font=font)
    d.text((60, 260), "The program has served the community since 2012.", fill="black", font=font)
    png = tmp / "scan.png"
    img.save(png)
    doc = fitz.open()
    page = doc.new_page(width=850, height=300)
    page.insert_image(page.rect, filename=str(png))
    doc.save(str(path))
    return path


# ── converter ────────────────────────────────────────────────────────────────

def test_text_pdf_converts_with_layout_and_is_detected_as_template(tmp_path):
    pdf = _template_pdf(tmp_path / "t.pdf")
    out = tmp_path / "t.docx"
    res = convert_pdf_to_docx(pdf, out)
    assert res.method == "pdf2docx"
    assert res.pages == 4
    assert is_zip(out) and not is_pdf(out)
    det = detect_format(str(out))
    assert det.format == "template", det.reasoning


def test_scanned_pdf_falls_back_to_ocr(tmp_path):
    if not shutil.which("tesseract"):
        pytest.skip("tesseract binary not installed")
    pdf = _scanned_pdf(tmp_path / "s.pdf", tmp_path)
    out = tmp_path / "s.docx"
    res = convert_pdf_to_docx(pdf, out)
    assert res.method == "ocr"
    from docx import Document
    text = " ".join(p.text for p in Document(str(out)).paragraphs)
    assert "accredited" in text.lower()


def test_negative_password_protected_pdf_has_a_clear_message(tmp_path):
    pdf = tmp_path / "locked.pdf"
    doc = fitz.open()
    doc.new_page().insert_text((60, 60), "secret", fontsize=12)
    doc.save(str(pdf), encryption=fitz.PDF_ENCRYPT_AES_256, user_pw="pw", owner_pw="pw")
    with pytest.raises(PdfImportError, match="password-protected"):
        convert_pdf_to_docx(pdf, tmp_path / "x.docx")


def test_negative_damaged_pdf_has_a_clear_message(tmp_path):
    pdf = tmp_path / "bad.pdf"
    pdf.write_bytes(b"%PDF-1.7\n this is not really a pdf")
    with pytest.raises(PdfImportError):
        convert_pdf_to_docx(pdf, tmp_path / "x.docx")


# ── dispatcher ───────────────────────────────────────────────────────────────

def _job(force: str | None = None) -> import_jobs.JobRecord:
    return import_jobs.JobRecord(
        job_id="job-pdf", import_id="imp-1", s3_key="k", submission_id="s1",
        program_level="associate", force_format=force, callback_url="", event_callback_url="",
        created_at=0.0,
    )


@pytest.fixture
def dispatch(monkeypatch):
    """Run _run_pipeline with S3 + the heavy pipelines stubbed; returns
    (job, calls) where calls records (pipeline, magic bytes of the file it got)."""
    calls: list[tuple[str, bytes]] = []

    def run(src: Path, force: str | None = None):
        monkeypatch.setattr(import_jobs, "_resolve_s3_to_local", lambda key, out: shutil.copy(src, out))
        monkeypatch.setattr(import_jobs, "_publish_status", lambda job: None)
        monkeypatch.setattr(import_jobs, "_publish_terminal", lambda job: None)
        monkeypatch.setattr(import_jobs, "_ensure_coverage", lambda job: None)
        monkeypatch.setattr(import_jobs, "_ensure_all_items_anchored", lambda job: None)

        def fake(name):
            def _f(job, path):
                calls.append((name, Path(path).read_bytes()[:4]))
                job.tags = [{"x": 1}]  # non-empty result so the job reaches 'parsed'
            return _f

        monkeypatch.setattr(import_jobs, "_run_template_pipeline", fake("template"))
        monkeypatch.setattr(import_jobs, "_run_self_study_pipeline", fake("self_study"))
        monkeypatch.setattr(import_jobs, "_run_mcc_pipeline", fake("mcc_narrative"))
        job = _job(force)
        import_jobs._run_pipeline(job)
        return job, calls

    return run


def test_pdf_template_is_converted_then_runs_the_template_pipeline(tmp_path, dispatch):
    job, calls = dispatch(_template_pdf(tmp_path / "t.pdf"))
    assert job.status == "parsed", job.errors
    assert calls == [("template", b"PK\x03\x04")]  # got a DOCX, not the PDF
    names = [s.name for s in job.stages]
    assert "pdf_to_docx" in names and "format_detect_docx" in names
    assert job.format.signals.get("converted_from_pdf") is True
    assert not any("BadZipFile" in e for e in job.errors)


def test_forced_self_study_pdf_is_converted_too(tmp_path, dispatch):
    job, calls = dispatch(_template_pdf(tmp_path / "t.pdf"), force="self_study")
    assert job.status == "parsed", job.errors
    assert calls == [("self_study", b"PK\x03\x04")]


def test_negative_docx_upload_is_not_converted(tmp_path, dispatch):
    pdf = _template_pdf(tmp_path / "t.pdf")
    docx = tmp_path / "t.docx"
    convert_pdf_to_docx(pdf, docx)
    job, calls = dispatch(docx)
    assert job.status == "parsed", job.errors
    assert calls == [("template", b"PK\x03\x04")]
    assert "pdf_to_docx" not in [s.name for s in job.stages]


def test_negative_forced_mcc_pdf_keeps_the_pdf(tmp_path, dispatch):
    job, calls = dispatch(_template_pdf(tmp_path / "t.pdf"), force="mcc_narrative")
    assert calls == [("mcc_narrative", b"%PDF")]
    assert "pdf_to_docx" not in [s.name for s in job.stages]


def test_negative_old_doc_or_junk_fails_with_a_plain_message(tmp_path, dispatch):
    junk = tmp_path / "old.doc"
    junk.write_bytes(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"\0" * 2000)  # OLE2 = legacy .doc
    job, calls = dispatch(junk)
    assert job.status == "failed"
    assert calls == []
    assert job.errors == [NOT_DOCX_OR_PDF_MESSAGE]


def test_negative_encrypted_pdf_fails_with_a_plain_message(tmp_path, dispatch):
    pdf = tmp_path / "locked.pdf"
    doc = fitz.open()
    doc.new_page().insert_text((60, 60), "secret", fontsize=12)
    doc.save(str(pdf), encryption=fitz.PDF_ENCRYPT_AES_256, user_pw="pw", owner_pw="pw")
    job, calls = dispatch(pdf)
    assert job.status == "failed"
    assert calls == []
    assert any("password-protected" in e for e in job.errors)
    assert not any("Traceback" in e for e in job.errors)
