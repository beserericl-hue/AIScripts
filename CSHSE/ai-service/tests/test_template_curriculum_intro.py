"""Kennesaw (2026-12-07): 10.b swallowed the curriculum part.

Word auto-numbering drops "II." so the header reads "CURRICULUM: BACCALAUREATE
DEGREE"; the walker did not see it as a header and appended the header, the
template's instructions and the program's curriculum answer (matrix + course
appendix list) to 10.b. The answer belongs to Standard 11's introduction.
"""
from docx import Document

from app.splitter.template_walker import walk_template_docx


def _doc(tmp_path, header="CURRICULUM: BACCALAUREATE DEGREE", response=True):
    doc = Document()
    doc.add_paragraph("Council for Standards in Human Service Education")
    doc.add_paragraph("Standard 10: Each program shall articulate transfer policies.")
    doc.add_paragraph("10a. Describe formal policies.")
    doc.add_paragraph("Response:")
    doc.add_paragraph("We follow the USG transfer policy.")
    doc.add_paragraph("10b. Describe how students receive this information")
    doc.add_paragraph("Response:")
    doc.add_paragraph("Students are informed about transfer of credit through advising.")
    doc.add_paragraph(header)
    doc.add_paragraph("The paragraph preceding each standard describes the context for the standard.")
    doc.add_paragraph("NOTE: All courses identified on the Matrix as complying with a particular Standard must be included.")
    if response:
        doc.add_paragraph("Response")
        doc.add_paragraph("See Appendix IX CSHSE Baccalaureate Matrix")
        doc.add_paragraph("See Appendix XI HS 2100 Overview of Human Services Course")
        doc.add_paragraph("The Curriculum Matrix depicted in Appendix IX is further elaborated below.")
    doc.add_paragraph("A. Knowledge, Theory, Skills, and Values")
    doc.add_paragraph("1. History")
    doc.add_paragraph("Context: The history of human services provides the context in which the profession evolved.")
    doc.add_paragraph("Standard 11: The curriculum shall include the historical development of human services.")
    doc.add_paragraph("11a. The historical roots of human services as a discipline and profession.")
    doc.add_paragraph("Response:")
    doc.add_paragraph("HS 2100 covers the history of the asylum.")
    p = tmp_path / "ksu_like.docx"
    doc.save(p)
    return str(p)


def _route(path):
    sections, _ = walk_template_docx(path)
    specs, intros = {}, {}
    for s in sections:
        f = s.flags
        if f.get("templateIntroductionHint"):
            intros[f["templateIntroductionHint"]] = intros.get(f["templateIntroductionHint"], "") + s.markdown
        elif f.get("templateSpecHint"):
            specs[(f["templateStandardHint"], f["templateSpecHint"])] = s.markdown
    return specs, intros


def test_curriculum_answer_goes_to_standard_11_intro_not_10b(tmp_path):
    specs, intros = _route(_doc(tmp_path))
    b10 = specs[("10", "b")]
    assert "informed about transfer of credit" in b10
    for leaked in ("CURRICULUM", "Baccalaureate Matrix", "Appendix XI", "further elaborated", "paragraph preceding each standard"):
        assert leaked not in b10, leaked
    intro11 = intros["introduction:standard-11"]
    assert "See Appendix IX CSHSE Baccalaureate Matrix" in intro11
    assert "Appendix XI HS 2100" in intro11
    assert "further elaborated below" in intro11
    # Template instructions are not the program's words.
    assert "paragraph preceding each standard" not in intro11
    assert "NOTE: All courses" not in intro11
    assert "history of the asylum" in specs[("11", "a")]


def test_roman_numbered_header_behaves_the_same(tmp_path):
    specs, intros = _route(_doc(tmp_path, header="II. CURRICULUM: BACCALAUREATE DEGREE"))
    assert "Baccalaureate Matrix" not in specs[("10", "b")]
    assert "Baccalaureate Matrix" in intros["introduction:standard-11"]


def test_negative_header_without_a_response_adds_nothing(tmp_path):
    specs, intros = _route(_doc(tmp_path, response=False))
    assert "CURRICULUM" not in specs[("10", "b")]
    assert "paragraph preceding" not in intros.get("introduction:standard-11", "")
    assert "CURRICULUM" not in intros.get("introduction:standard-11", "")


def test_negative_curriculum_word_inside_an_answer_is_not_a_header(tmp_path):
    doc = Document()
    doc.add_paragraph("Standard 10: Each program shall articulate transfer policies.")
    doc.add_paragraph("10b. Describe how students receive this information")
    doc.add_paragraph("Response:")
    doc.add_paragraph("Curriculum: baccalaureate degree students meet an advisor every term to review transfer credit.")
    doc.add_paragraph("Standard 11: The curriculum shall include the historical development of human services.")
    doc.add_paragraph("11a. The historical roots of human services.")
    doc.add_paragraph("Response:")
    doc.add_paragraph("HS 2100.")
    p = tmp_path / "neg.docx"
    doc.save(p)
    specs, _ = _route(str(p))
    assert "meet an advisor every term" in specs[("10", "b")]
