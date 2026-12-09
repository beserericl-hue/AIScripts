"""CR-049 — section evaluation against the reader-review criteria.

For each spec, compose the section's narrative + supporting-evidence text +
submitted file references + scraped web-link text, and ask Claude Haiku to
judge it against the spec's CSHSE rubric criteria. Returns a verdict
(pass / needs_improvement / fail) + rationale + per-criterion coverage +
PC-facing improvement suggestions.

Mirrors :mod:`app.evidence.score`: injectable Anthropic client, strict-then-
loose JSON parse, fail-soft defaults (never crash the caller).

The verdict maps to the 4-level reader rubric so the reader report can
consume it: pass ≈ Largely/Fully, needs_improvement ≈ Partial, fail ≈ Non.
"""
from __future__ import annotations

import json
import re
import time
from typing import Any, Callable, Optional

from anthropic import Anthropic

from app.config import Settings, get_settings
from app.section_eval.scrape import scrape_link, MAX_TEXT_CHARS
from app.evidence.retrieve import retrieve_evidence_chunks
from app.figures import CONDITIONAL_RULE, EXAMPLES_RULE, MINIMUMS_RULE, FIGURES_RULE, Figure, image_blocks, split_figures
from app.standards.loader import clean_spec_text

_HAIKU_MODEL = "claude-haiku-4-5"
# Headroom so the assembled prompt (narrative ≤6k + bounded evidence ≤9k +
# rubric + the trailing STRICT-JSON instructions) is never truncated. The old
# 12k ceiling cut the JSON instructions once evidence carried real text, which
# made the model emit non-JSON ("could not parse model response"). claude-haiku
# has a 200k context, so 40k chars (~10k tokens) is comfortable. 2026-06-08.
# The narrative is the institution's whole answer and must be read in FULL —
# self-studies often put the key data in the middle or at the end. A 6k cap cut
# long answers off mid-sentence and the model then reported them "incomplete"
# (Kennesaw 7.c, 2026-11-17). These are only safety ceilings against the model's
# context window (~200k tokens ≈ 800k chars); real narratives are sent whole.
_NARRATIVE_CHARS = 500_000
_MAX_INPUT_CHARS = 600_000
# A reply listing every criterion of an evidence-rich answer runs past 1,500
# tokens and was cut mid-JSON → "could not parse model response" on all three
# tries (Kennesaw 20.a/20.b/19.b… 2026-12-08, once full appendices were read).
_MAX_TOKENS_OUT = 4000
# Total wall-clock for one evaluation incl. retries; must stay under the
# server's SECTION_EVALUATE_TIMEOUT_MS (300s) with headroom.
_EVAL_BUDGET_S = 250.0
_MIN_RETRY_S = 90.0

_VALID_VERDICTS = {"pass", "needs_improvement", "fail"}


def _build_prompt(
    *,
    standard_code: str,
    spec_code: str,
    criteria: str,
    narrative: str,
    evidence_texts: list[str],
    files: list[dict],
    link_results: list[dict],
    correction_hints: str = "",
    library_file_names: Optional[list[str]] = None,
    retrieved_chunks: Optional[list] = None,
    figure_count: int = 0,
) -> str:
    # Bound the evidence block to a fixed char budget so it can never push the
    # JSON-format instructions (built at the END of this prompt) past
    # _MAX_INPUT_CHARS, which would truncate them and make the model emit
    # non-JSON ("could not parse model response"). 2026-06-08.
    # Files filed under this spec arrive in full (an appendix's minutes run to
    # 20k chars — at 800 the 2025/2026 meetings were never seen and the spec was
    # marked "minutes missing", Kennesaw 3.b 2026-12-07). The prompt ceiling
    # (_MAX_INPUT_CHARS) keeps the JSON instructions at the end intact.
    _EV_ITEM_CAP = 60_000
    _EV_BLOCK_BUDGET = 200_000
    _ev_lines: list[str] = []
    _ev_used = 0
    for _t in evidence_texts:
        if not _t:
            continue
        if _ev_used >= _EV_BLOCK_BUDGET or len(_ev_lines) >= 30:
            _ev_lines.append(f"- (+{len([x for x in evidence_texts if x]) - len(_ev_lines)} more evidence items omitted)")
            break
        _line = f"- {_t[:_EV_ITEM_CAP]}"
        _ev_lines.append(_line)
        _ev_used += len(_line)
    ev_block = "\n".join(_ev_lines) or "(none)"
    files_block = (
        "\n".join(f"- {f.get('filename') or f.get('s3Key') or 'file'}" for f in files)
        or "(none)"
    )
    links_block = (
        "\n".join(
            f"- {lr.get('url')}: "
            + (
                (lr.get("text") or "")[:1200]
                if lr.get("evaluable")
                else f"[NOT TEXT-EVALUABLE — {lr.get('reason')}]"
            )
            for lr in link_results
        )
        or "(none)"
    )
    _lib = [n for n in (library_file_names or []) if n][:200]
    library_block = "\n".join(f"- {n}" for n in _lib) or "(none)"
    _ret = retrieved_chunks or []
    retrieved_block = "\n".join(f"[from {str(fn)[:70]}]: {str(txt)[:700]}" for fn, txt in _ret[:6]) or "(none)"
    hints_block = f"\n{correction_hints}\n" if correction_hints else ""
    return (
        "You are a CSHSE accreditation reader evaluating one specification of a "
        "self-study against the official rubric. Judge ONLY against the criteria.\n\n"
        f"Specification: Standard {standard_code}.{spec_code}\n"
        f"Rubric criteria:\n{criteria or '(criteria not supplied)'}\n"
        f"{hints_block}\n"
        f"=== Narrative ===\n{(narrative or '(empty)')[:_NARRATIVE_CHARS]}\n\n"
        f"=== Supporting evidence (text) ===\n{ev_block}\n\n"
        f"=== Submitted files ===\n{files_block}\n\n"
        f"=== Web links (scraped text; non-text links flagged) ===\n{links_block}\n\n"
        f"=== Relevant passages retrieved from the document library (semantic search) ===\n{retrieved_block}\n"
        "These passages were auto-retrieved from the institution's uploaded documents as most "
        "relevant to this spec; credit them as supporting evidence that EXISTS even if the "
        "narrative does not cite them by name.\n\n"
        f"=== Documents available in this submission's file library ===\n{library_block}\n"
        "RULE — a cited document that EXISTS counts as provided: if the narrative names "
        "a document and a matching name appears in the library list above, treat that "
        "document as PROVIDED evidence; do NOT fail the spec or say a named document is "
        "'not provided' when it is present in the library.\n\n"
        "Decide a verdict:\n"
        "- \"pass\": the criteria are largely or fully met.\n"
        "- \"needs_improvement\": partially met; fixable gaps.\n"
        "- \"fail\": not met / missing.\n\n"
        "Do NOT fail a spec solely because a web link was flagged not "
        "text-evaluable — note it for human review instead.\n\n"
        "SCORING CALIBRATION — judge like a fair human reader:\n"
        "1. Requirements vs recommendations: items phrased 'recommended' or 'strongly "
        "recommended' are NOT required. Never fail or downgrade a spec because a RECOMMENDATION "
        "is unmet — if the actual requirement is met, mark the criterion met and note the "
        "recommendation as an optional suggestion.\n"
        "2. Substance over enumeration: mark a criterion met when its CORE requirement is "
        "substantively addressed; do NOT fail for lacking explicit separate mention of every "
        "enumerated sub-item when the narrative + evidence reasonably cover the intent (e.g. "
        "'faculty make all curriculum decisions' covers setting policy, content, implementation "
        "and evaluation).\n"
        "3. Documents/tables/forms: when the criterion asks that a document, table, or form be "
        "PROVIDED, its EXISTENCE in the file library satisfies it — do not fail because a table's "
        "exact cell contents can't be read from the extracted text.\n"
        f"4. {CONDITIONAL_RULE}\n"
        f"5. {EXAMPLES_RULE}\n"
        f"6. {MINIMUMS_RULE}\n"
        + (f"7. {FIGURES_RULE} ({figure_count} figure(s) attached above.)\n" if figure_count else "")
        + "\n"
        "Reply with STRICT JSON only:\n"
        "{\"verdict\": \"pass|needs_improvement|fail\", "
        "\"rationale\": \"<short paragraph grounded in the criteria>\", "
        "\"criteriaCoverage\": [{\"criterion\": \"<text>\", \"met\": true, \"note\": \"<why>\"}], "
        "\"improvementSuggestions\": [\"<actionable suggestion>\"]}"
    )


def _parse_response(raw: str) -> dict:
    """Strict-then-loose JSON parse with a safe default verdict."""
    default = {
        "verdict": "needs_improvement",
        "rationale": "evaluation unavailable",
        "criteriaCoverage": [],
        "improvementSuggestions": [],
    }
    if not raw:
        return {**default, "rationale": "empty response"}
    obj: Any = None
    try:
        obj = json.loads(raw)
    except json.JSONDecodeError:
        m = re.search(r"\{.*\}", raw, re.DOTALL)
        if m:
            try:
                obj = json.loads(m.group(0))
            except json.JSONDecodeError:
                obj = None
    if not isinstance(obj, dict):
        return {**default, "rationale": "could not parse model response"}
    verdict = str(obj.get("verdict", "")).strip().lower()
    if verdict not in _VALID_VERDICTS:
        verdict = "needs_improvement"
    return {
        "verdict": verdict,
        "rationale": str(obj.get("rationale", "")) or default["rationale"],
        "criteriaCoverage": obj.get("criteriaCoverage", []) or [],
        "improvementSuggestions": obj.get("improvementSuggestions", []) or [],
    }


def _evaluate_one_spec(
    *,
    spec: dict,
    narrative: str,
    evidence_texts: list[str],
    files: list[dict],
    link_results: list[dict],
    client: Optional[Anthropic],
    correction_hints: str = "",
    library_file_names: Optional[list[str]] = None,
    institution_id: Optional[str] = None,
    submission_id: Optional[str] = None,
    figures: Optional[list[Figure]] = None,
) -> dict:
    figures = figures or []
    std = str(spec.get("standardCode", ""))
    sp = str(spec.get("specCode", ""))
    sources_used = {
        "narrative": bool((narrative or "").strip()),
        "evidence": len([t for t in evidence_texts if t]),
        "files": len(files),
        "links": len(link_results),
        "linksNeedingReview": [lr.get("url") for lr in link_results if not lr.get("evaluable")],
    }
    base = {"standardCode": std, "specCode": sp, "sourcesUsed": sources_used}

    if client is None:
        return {
            **base,
            "verdict": "needs_improvement",
            "rationale": "ANTHROPIC_API_KEY not set; evaluation degraded",
            "criteriaCoverage": [],
            "improvementSuggestions": [],
        }

    prompt = _build_prompt(
        standard_code=std,
        spec_code=sp,
        # Guard: never let a following standard's leaked "N. Title Context: …"
        # paragraph be judged as part of this spec's criteria.
        criteria=clean_spec_text(str(spec.get("criteria", ""))),
        narrative=narrative,
        evidence_texts=evidence_texts,
        files=files,
        link_results=link_results,
        correction_hints=correction_hints,
        library_file_names=library_file_names,
        retrieved_chunks=(
            retrieve_evidence_chunks(institution_id, submission_id or "", str(spec.get("criteria", "")))
            if institution_id else []
        ),
        figure_count=len(figures),
    )
    if len(prompt) > _MAX_INPUT_CHARS:
        prompt = prompt[:_MAX_INPUT_CHARS]
    # Retry the model call + parse a few times: haiku occasionally emits non-JSON
    # (and a verbose evidence-rich reply can cut the closing brace), which used to
    # surface as a hard "could not parse model response" fail — a false negative.
    # A fresh sample almost always parses. Transient API errors are retried too.
    raw = ""
    parsed: dict | None = None
    # Time budget: the server gives up after SECTION_EVALUATE_TIMEOUT_MS (300s).
    # A full-appendix prompt (~150k tokens) takes 60-120s per call, so a blind
    # 3x retry overran the caller and the whole answer came back "aborted"
    # (Kennesaw 19.b/19.d/20.a, Dec 9). Only retry while time remains.
    _started = time.monotonic()
    for _attempt in range(3):
        remaining = _EVAL_BUDGET_S - (time.monotonic() - _started)
        if _attempt > 0 and remaining < _MIN_RETRY_S:
            break
        try:
            msg = client.messages.create(
                model=_HAIKU_MODEL,
                max_tokens=_MAX_TOKENS_OUT,
                timeout=max(_MIN_RETRY_S, remaining),
                temperature=0,
                messages=[{"role": "user", "content": (
                    [*image_blocks(figures), {"type": "text", "text": prompt}] if figures else prompt
                )}],
            )
            raw = "".join(b.text for b in msg.content if getattr(b, "text", None))
        except Exception as exc:  # noqa: BLE001 — never crash the caller
            if _attempt < 2:
                time.sleep(1.0 * (_attempt + 1))
                continue
            return {
                **base,
                "verdict": "needs_improvement",
                "rationale": f"evaluation error ({type(exc).__name__})",
                "criteriaCoverage": [],
                "improvementSuggestions": [],
            }
        cand = _parse_response(raw)
        if cand.get("rationale") != "could not parse model response":
            return {**base, **cand}
        parsed = cand
        if _attempt < 2:
            time.sleep(0.5 * (_attempt + 1))
    return {**base, **(parsed or _parse_response(raw))}


def evaluate_section(
    *,
    institution_id: str,
    submission_id: str,
    specs: list[dict],
    narrative_html: str = "",
    supporting_evidence_text: Optional[list[str]] = None,
    files: Optional[list[dict]] = None,
    web_links: Optional[list[str]] = None,
    library_file_names: Optional[list[str]] = None,
    anthropic: Optional[Anthropic] = None,
    settings: Optional[Settings] = None,
    scrape_fn: Callable[[str], Any] = scrape_link,
    hints_fn: Optional[Callable[[str, str], str]] = None,
) -> dict:
    """Evaluate one or many specs of a section against the rubric criteria.

    Web links are scraped once (shared across specs). Returns
    ``{"perSpec": [...]}``. ``scrape_fn`` is injectable for testing.
    """
    settings = settings or get_settings()
    if not institution_id:
        raise ValueError("institution_id is required")
    specs = specs or []
    evidence_texts = supporting_evidence_text or []
    files = files or []
    web_links = web_links or []

    # Scrape links once (links describe the section, not a single spec).
    link_results: list[dict] = []
    for url in web_links:
        try:
            res = scrape_fn(url)
            link_results.append(res.to_dict() if hasattr(res, "to_dict") else dict(res))
        except Exception as exc:  # noqa: BLE001
            link_results.append(
                {"url": url, "evaluable": False, "text": "", "reason": f"scrape error ({type(exc).__name__})"}
            )

    client = anthropic or (
        Anthropic(api_key=settings.anthropic_api_key) if settings.anthropic_api_key else None
    )

    # Narrative arrives as editor HTML: turn it into readable text and pull out
    # embedded pictures (charts/tables as images) to attach as figures — raw HTML
    # with inline base64 images used to fill the narrative window with markup.
    narrative, figures = split_figures(narrative_html or "")

    def _hints_for(spec: dict) -> str:
        # CR-049 Phase 4b — pull prior reader-override hints for this spec so
        # the evaluator learns from them. Best-effort: never fail the eval.
        if hints_fn is None:
            return ""
        try:
            return hints_fn(str(spec.get("standardCode", "")), str(spec.get("specCode", ""))) or ""
        except Exception:  # noqa: BLE001
            return ""

    per_spec = [
        _evaluate_one_spec(
            spec=spec,
            narrative=narrative,
            evidence_texts=evidence_texts,
            files=files,
            link_results=link_results,
            client=client,
            correction_hints=_hints_for(spec),
            library_file_names=library_file_names,
            institution_id=institution_id,
            submission_id=submission_id,
            figures=figures,
        )
        for spec in specs
    ]
    return {"perSpec": per_spec, "links": link_results}
