"""PDF self-study import (Guttman CC, 2026-12-01).

A PDF without MCC-narrative markers was sent straight into the DOCX reader and
failed with ``BadZipFile: File is not a zip file``. PDFs are now converted to
DOCX (from PyMuPDF's text layer; OCR for scans) and then get the normal template / self-study
parsing. These tests pin the converter and the dispatcher.
"""
from __future__ import annotations

import shutil
from pathlib import Path

import pytest

fitz = pytest.importorskip("fitz")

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
    assert res.method == "text"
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


# ── text-layer rebuild details ──────────────────────────────────────────────

def _docx_text(path: Path) -> list[str]:
    from docx import Document
    d = Document(str(path))
    out = [p.text for p in d.paragraphs if p.text.strip()]
    for t in d.tables:
        for r in t.rows:
            for c in r.cells:
                out += [p.text for p in c.paragraphs if p.text.strip()]
    return out


def _paragraph_template_pdf(path: Path) -> Path:
    """Paragraph-form standard with a running header/footer on every page, a
    letter and its period split across lines ("a" / "."), an "a." list INSIDE
    an answer, and a curriculum-matrix section whose own a./b./c. are not specs."""
    doc = fitz.open()
    body = [
        ["Standard 16: The curriculum shall provide knowledge and skills.",
         "a", ".", "Theory and knowledge bases of prevention.",
         "Response: Stella and Charles Guttman Community College of the City University of New York teaches this.",
         "b.", "Assess and analyze the needs of clients.",
         "Response: Students practice three steps:",
         "a. Intake interviewing in week 2", "b. Case notes in week 3"],
        ["c.", "Knowledge and skill development in case management.",
         "Response: Covered in HSVC 113.",
         "Matrix of CSHSE Standards and Human Services Courses",
         "a. Use as many versions of the Matrix as needed.",
         "b. List every course.", "c. The courses listed on this Matrix must include all."],
    ]
    for pn, lines in enumerate(body):
        page = doc.new_page()
        page.insert_text((150, 40), "Council for Standards in Human Service Education", fontsize=11)
        page.insert_text((200, 58), "Self-Study Template July 2020", fontsize=11)
        page.insert_text((300, 800), str(pn + 10), fontsize=9)
        y = 120
        for ln in lines:
            page.insert_text((60, y), ln, fontsize=10)
            y += 40 if ln in ("a", ".", "b.", "c.") else 22
    # three more header-only pages so the banner repeats on >=3 pages
    for pn in range(2):
        page = doc.new_page()
        page.insert_text((150, 40), "Council for Standards in Human Service Education", fontsize=11)
        page.insert_text((200, 58), "Self-Study Template July 2020", fontsize=11)
        page.insert_text((300, 800), str(pn + 12), fontsize=9)
        page.insert_text((60, 200), "Appendix page with supporting narrative text for the reader.", fontsize=10)
    doc.save(str(path))
    return path


def test_text_is_exact_and_page_furniture_is_dropped(tmp_path):
    out = tmp_path / "p.docx"
    res = convert_pdf_to_docx(_paragraph_template_pdf(tmp_path / "p.pdf"), out)
    assert res.method == "text"
    text = "\n".join(_docx_text(out))
    assert "Stella and Charles Guttman Community College of the City University of New York" in text
    assert "Council for Standards in Human Service Education" not in text   # running header
    assert "Self-Study Template July 2020" not in text
    assert not any(t.strip() in ("10", "11", "12", "13") for t in _docx_text(out))  # page numbers


def test_bare_letters_become_spec_headings_only_in_sequence(tmp_path):
    out = tmp_path / "p.docx"
    convert_pdf_to_docx(_paragraph_template_pdf(tmp_path / "p.pdf"), out)
    paras = _docx_text(out)
    assert any(p.startswith("16.a. Theory and knowledge bases") for p in paras)   # "a" + "." joined
    assert any(p.startswith("16.b. Assess and analyze") for p in paras)
    assert any(p.startswith("16.c. Knowledge and skill development") for p in paras)  # across a page
    # NEGATIVE: an a./b. list inside an answer is not a specification
    assert any(p.startswith("a. Intake interviewing") for p in paras)
    assert not any(p.startswith("16.a. Intake") for p in paras)
    # NEGATIVE: the matrix section's own a./b./c. are not Standard 16 specs
    assert not any("Matrix must include" in p and p.startswith("16.") for p in paras)
    from app.splitter.template_walker import walk_template_docx
    secs, _ = walk_template_docx(str(out), base_id="t")
    specs = {((s.flags or {}).get("templateStandardHint"), (s.flags or {}).get("templateSpecHint")) for s in secs}
    assert {("16", "a"), ("16", "b"), ("16", "c")} <= specs
    assert ("16", "d") not in specs and ("16", "e") not in specs


def test_ruled_tables_stay_tables(tmp_path):
    """The official template's per-Standard table (letter column + answer column)."""
    pdf = tmp_path / "tbl.pdf"
    doc = fitz.open()
    page = doc.new_page()
    rows = [("Standard 1: The program objective.", ""), ("a.", "Regionally accredited. Response: Yes, by MSCHE."),
            ("b.", "Primary objective. Response: Preparing professionals.")]
    x0, x1, x2, y = 60, 110, 540, 100
    for left, right in rows:
        page.draw_rect(fitz.Rect(x0, y, x1, y + 40)); page.draw_rect(fitz.Rect(x1, y, x2, y + 40))
        page.insert_text((x0 + 4, y + 16), left, fontsize=9)
        page.insert_text((x1 + 4, y + 16), right, fontsize=9)
        y += 40
    doc.save(str(pdf))
    out = tmp_path / "tbl.docx"
    res = convert_pdf_to_docx(pdf, out)
    assert res.docx_tables >= 1
    from docx import Document
    t = Document(str(out)).tables[0]
    assert t.rows[1].cells[0].text.strip() == "a."
    assert "MSCHE" in t.rows[1].cells[1].text


def test_matrix_region_is_dropped_and_hyphens_kept(tmp_path):
    pdf = tmp_path / "m.pdf"
    doc = fitz.open()
    page = doc.new_page()
    y = 80
    for ln in ["Standard 10: Each program shall articulate transfer policies.", "a.",
               "Describe formal policies.", "@BOX",
               "Matrix Illustrating Relationship of Required Courses to Curriculum Standards",
               "Instructions:", "a. Use as many versions of the Matrix as needed.",
               "I=Introduction of topic L=Low", "Curriculum: Standards 11-20", "1. History",
               "Standard 11: The curriculum shall include the historical roots.", "a.",
               "The historical roots of human services.", "Response: Introduced in HSVC 103."]:
        if ln == "@BOX":  # one wrapped paragraph = one PDF text block with 3 lines
            page.insert_textbox(fitz.Rect(60, y - 10, 540, y + 40),
                                "Response: Faculty follow the PSC-\nCUNY contract and evidence-\nbased practice.", fontsize=10)
            y += 60
            continue
        page.insert_text((60, y), ln, fontsize=10); y += 30
    doc.save(str(pdf))
    out = tmp_path / "m.docx"
    res = convert_pdf_to_docx(pdf, out)
    assert res.method == "text"
    text = "\n".join(_docx_text(out))
    assert "PSC-CUNY" in text and "evidence-based" in text          # hyphens kept
    assert "Use as many versions of the Matrix" not in text           # matrix dropped
    assert "I=Introduction of topic" not in text
    assert "11.a. The historical roots" in text                       # resumes after the matrix
    assert "10.a. Describe formal policies" in text


def test_sentence_over_a_page_break_stays_one_paragraph(tmp_path):
    pdf = tmp_path / "pb.pdf"
    doc = fitz.open()
    p1 = doc.new_page()
    p1.insert_textbox(fitz.Rect(60, 80, 540, 140), "Standard 2: The program shall have a philosophical base.", fontsize=10)
    p1.insert_textbox(fitz.Rect(60, 700, 540, 760),
                      "Response: The interdependent, dynamic, and", fontsize=10)
    p2 = doc.new_page()
    p2.insert_textbox(fitz.Rect(60, 120, 540, 180),
                      "resilient nature of systems provides a conceptual framework.", fontsize=10)
    p2.insert_textbox(fitz.Rect(60, 220, 540, 280), "Students also complete a practicum.", fontsize=10)
    p3 = doc.new_page()
    p3.insert_textbox(fitz.Rect(60, 120, 540, 180), "A separate paragraph that is complete.", fontsize=10)
    doc.save(str(pdf))
    out = tmp_path / "pb.docx"
    convert_pdf_to_docx(pdf, out)
    paras = _docx_text(out)
    assert "Response: The interdependent, dynamic, and resilient nature of systems provides a conceptual framework." in paras
    # NEGATIVE: a paragraph that ENDED its page is not glued to the next page.
    assert "Students also complete a practicum." in paras
    assert "A separate paragraph that is complete." in paras


def test_nested_table_is_not_duplicated_or_used_as_join_target(tmp_path):
    """A roster table nested inside a spec answer cell (Guttman 7.b) must not be
    emitted twice, and a next-page continuation must join the ANSWER, not the
    roster's last cell."""
    pdf = tmp_path / "nest.pdf"
    doc = fitz.open()
    p1 = doc.new_page()
    outer = fitz.Rect(60, 100, 560, 780)
    p1.draw_rect(outer)
    p1.draw_line(fitz.Point(110, 100), fitz.Point(110, 780))
    p1.draw_line(fitz.Point(60, 380), fitz.Point(560, 380))
    p1.insert_text((64, 120), "b.", fontsize=9)
    p1.insert_textbox(fitz.Rect(114, 104, 556, 140), "Provide a table of staff. Response:", fontsize=9)
    inner = fitz.Rect(130, 150, 540, 230)
    p1.draw_rect(inner); p1.draw_line(fitz.Point(330, 150), fitz.Point(330, 230)); p1.draw_line(fitz.Point(130, 190), fitz.Point(540, 190))
    p1.insert_text((134, 172), "Bibi Rozario", fontsize=9); p1.insert_text((334, 172), "Career Strategist", fontsize=9)
    p1.insert_text((134, 212), "Nancy Dessables", fontsize=9); p1.insert_text((334, 212), "Fieldwork Coordinator", fontsize=9)
    p1.insert_text((64, 400), "c.", fontsize=9)
    p1.insert_textbox(fitz.Rect(114, 384, 556, 776),
                      "Describe the process for evaluation. Response: Staff evaluations support future personnel decisions,", fontsize=9)
    p2 = doc.new_page()
    p2.draw_rect(fitz.Rect(60, 100, 560, 200)); p2.draw_line(fitz.Point(110, 100), fitz.Point(110, 200))
    p2.insert_textbox(fitz.Rect(114, 104, 556, 196), "including merit-based salary increases.", fontsize=9)
    doc.save(str(pdf))
    out = tmp_path / "nest.docx"
    convert_pdf_to_docx(pdf, out)
    text = "\n".join(_docx_text(out))
    assert text.count("Bibi Rozario") == 1                                  # not duplicated
    assert "personnel decisions, including merit-based salary increases." in text
    assert "Career Strategist including merit-based" not in text             # NEGATIVE: wrong join target
