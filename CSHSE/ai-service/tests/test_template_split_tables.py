"""Official-template tables split across a page (Guttman PDF, 2026-12-01).

A per-Standard response table that breaks across a page arrives as two tables:
the spec letter + prompt end the first one, and the answer ("Response: …")
opens the second in a row with NO letter. The walker used to start every table
with no current spec, so that leading answer row was silently dropped (13.b,
18.c, 20.h), and a letterless one-row fragment was filed as an evidence table
(10.b's tail).
"""
from __future__ import annotations

from docx import Document

from app.splitter.template_walker import walk_template_docx


def _table(doc, rows):
    t = doc.add_table(rows=len(rows), cols=2)
    for i, (a, b) in enumerate(rows):
        t.cell(i, 0).text = a
        t.cell(i, 1).text = b
    return t


def _sections(path):
    _, raw = walk_template_docx(str(path), base_id="t")
    return {(s.standard_hint, s.spec_hint): " ".join(s.body_paragraphs) for s in raw if s.spec_hint}


def test_answer_row_after_a_page_split_belongs_to_the_open_spec(tmp_path):
    doc = Document()
    _table(doc, [("Standard 18: The curriculum shall incorporate values.", ""),
                 ("a.", "The least intrusive intervention. Response: Covered in HSVC 103."),
                 ("b.", "Client self-determination. Response: Covered in HSVC 113."),
                 ("c.", "Confidentiality of information.")])
    _table(doc, [("", "Response: Students learn about the importance of confidentiality in HSVC 103."),
                 ("d.", "The worth and uniqueness of the individual. Response: Taught in HSVC 201.")])
    p = tmp_path / "split.docx"; doc.save(p)
    s = _sections(p)
    assert "importance of confidentiality" in s[("18", "c")]
    assert "Taught in HSVC 201" in s[("18", "d")]
    assert "confidentiality" not in s[("18", "b")]


def test_letterless_fragment_table_continues_the_open_spec(tmp_path):
    doc = Document()
    _table(doc, [("Standard 10: Each program shall articulate transfer policies.", ""),
                 ("a.", "Describe formal policies. Response: Published on the website."),
                 ("b.", "Describe how students are informed. Response: This is shared with students in their pre-")])
    _table(doc, [("", "advising session during the admissions process.")])
    p = tmp_path / "frag.docx"; doc.save(p)
    s = _sections(p)
    assert s[("10", "b")].endswith("advising session during the admissions process.")


def test_negative_text_between_tables_closes_the_spec(tmp_path):
    """A data table that follows real text is evidence, never glued onto an answer."""
    doc = Document()
    _table(doc, [("Standard 10: Each program shall articulate transfer policies.", ""),
                 ("a.", "Describe formal policies. Response: Published on the website.")])
    doc.add_paragraph("II. CURRICULUM: ASSOCIATE DEGREE")
    _table(doc, [("", "Course list row one"), ("", "Course list row two")])
    p = tmp_path / "neg.docx"; doc.save(p)
    s = _sections(p)
    assert "Course list" not in s[("10", "a")]


def test_negative_new_standard_table_does_not_inherit_a_letter(tmp_path):
    doc = Document()
    _table(doc, [("Standard 12: Human systems.", ""),
                 ("a.", "Theories of human development. Response: HSVC 103.")])
    _table(doc, [("Standard 13: Scope of conditions.", ""),
                 ("", "Demonstrate how the following are integrated."),
                 ("a.", "Range of delivery systems. Response: HSVC 113.")])
    p = tmp_path / "new.docx"; doc.save(p)
    s = _sections(p)
    assert "Demonstrate how the following" not in s[("12", "a")]
    assert "HSVC 113" in s[("13", "a")]
