"""Kennesaw 21.f: the reviewer called weekly seminars a failure of 'at least every
two weeks'. Both AI prompts must carry the minimums-are-floors rule."""
import inspect
from app.figures import MINIMUMS_RULE
from app.coverage import spec_coverage
from app.section_eval import evaluate


def test_minimums_rule_text():
    assert "at least" in MINIMUMS_RULE and "weekly" in MINIMUMS_RULE
    assert "SYLLABI LINKS" in MINIMUMS_RULE


def test_both_prompts_include_minimums_rule():
    assert "MINIMUMS_RULE" in inspect.getsource(spec_coverage._build_prompt)
    assert "MINIMUMS_RULE" in inspect.getsource(evaluate)
