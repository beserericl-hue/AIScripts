"""Older template lettering (Guttman's July 2020 Associate template, 2026-12-01):
"Reflection on professional self" is 19.f in the document but 19.e in the
2025 catalog. A document letter missing from the catalog is matched by its
specification TEXT — never stealing a spec that already has an answer."""
from app.import_jobs import _catalog_spec_by_prompt


def _b(prompt, narratives=None):
    return {"specPrompt": prompt, "narratives": list(narratives or [])}


BUCKETS = {
    "19.a": _b("Conscious use of self."),
    "19.d": _b("Strategies for self-care.", [{"x": 1}]),
    "19.e": _b("Reflection on professional self (e.g., journaling, development of a portfolio, or project demonstrating competency)."),
    "2.a": _b("Provide a succinct philosophical statement that becomes the basis for the program."),
}


def test_document_19f_matches_catalog_19e_by_text():
    h = "19.f. Reflection on professional self (e.g., journaling, development of a portfolio, or project demonstrating competency)."
    assert _catalog_spec_by_prompt(BUCKETS, "19", h) == "19.e"


def test_negative_no_catalog_text_match_keeps_the_document_spec():
    h = "2.f. Provide a matrix mapping the curriculum Standards (11-20) and Specifications to required courses."
    assert _catalog_spec_by_prompt(BUCKETS, "2", h) is None


def test_negative_never_takes_a_spec_that_already_has_an_answer():
    h = "19.g. Strategies for self-care."
    assert _catalog_spec_by_prompt(BUCKETS, "19", h) is None


def test_negative_other_standard_is_never_matched():
    h = "18.i. Reflection on professional self (e.g., journaling, development of a portfolio, or project demonstrating competency)."
    assert _catalog_spec_by_prompt(BUCKETS, "18", h) is None
