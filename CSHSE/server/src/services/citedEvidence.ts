/**
 * Evidence an answer CITES — read it wherever the file is filed.
 *
 * Kennesaw 2026-12-02: 20.d ("Strategies for self-care") answers "See Appendix
 * XI HS 2100 … Course", "See Appendix XVII HS 3200 … Course", "Appendix IV …
 * 1 Syllabi Links" — but the coverage reviewer only received files filed under
 * 20.d exactly (none), so it reported "no syllabus, assignment or rubric
 * provided" and the dot stayed red. A human reader opens the appendices the
 * answer points to; so does the reviewer now: every library file of a cited
 * appendix (and every syllabus linked from a cited links document) is a
 * candidate, ranked by how well its best passage matches the specification,
 * and the best passages are sent along with the answer.
 */
import { appendixFromName } from './evidenceStandardSuggester';
import { numeralToInt } from './evidenceStandardSuggester';

const STOP = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'are', 'from', 'their', 'they', 'have', 'has', 'was', 'were', 'will',
  'which', 'into', 'each', 'all', 'any', 'can', 'may', 'must', 'shall', 'should', 'also', 'such', 'than', 'then',
  'these', 'those', 'how', 'what', 'when', 'where', 'who', 'its', 'our', 'your', 'been', 'being', 'more', 'most',
  'other', 'some', 'not', 'but', 'about', 'through', 'within', 'including', 'include', 'includes', 'provide',
  'program', 'programs', 'student', 'students', 'course', 'courses', 'human', 'services', 'service', 'appendix',
  'see', 'etc', 'powerpoints', 'lectures', 'sample', 'papers', 'assignments', 'quizzes', 'describe', 'standard',
  'specification', 'curriculum', 'found', 'syllabus', 'syllabi', 'https', 'http', 'www', 'com', 'edu',
]);

export function tokens(s: string): string[] {
  return (s || '')
    .toLowerCase()
    .replace(/&amp;/g, '&')
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length >= 4 && !STOP.has(t) && !/^\d+$/.test(t));
}

/** Appendix numbers an answer cites ("Appendix XI" ≠ "Appendix X"). */
export function citedAppendixNumbers(text: string): Set<number> {
  const out = new Set<number>();
  for (const m of (text || '').matchAll(/\bappendix\s+([ivxlc]+|\d{1,2})(?![a-z0-9])/gi)) {
    const n = numeralToInt(m[1]);
    if (n && n <= 30) out.add(n);
  }
  return out;
}

/** Course codes named in a text: "HS 2100", "HHS4800" → "HS2100", "HHS4800". */
export function courseCodes(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of (text || '').matchAll(/\b([A-Z]{2,5})\s?(\d{4})\b/g)) out.add(`${m[1]}${m[2]}`);
  return out;
}

export interface CitedCandidate {
  id: string;
  name: string;
  text: string;
  isLinkedPage?: boolean;
  /** Appendix number when known from elsewhere than the name (delivered folder / "Assign to Appendix"). */
  appendix?: number;
}

const candidateAppendix = (c: CitedCandidate): number | undefined => c.appendix ?? appendixFromName(c.name)?.appendix;

/** Weighted query terms: the specification's words count 3×, the answer's recurring words 1×. */
export function queryWeights(specPrompt: string, narrativeText: string): Map<string, number> {
  const w = new Map<string, number>();
  const freq = new Map<string, number>();
  for (const t of tokens(narrativeText)) freq.set(t, (freq.get(t) || 0) + 1);
  for (const [t, n] of [...freq.entries()].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1]).slice(0, 25)) {
    void n;
    w.set(t, 0.5);
  }
  for (const t of tokens(specPrompt)) w.set(t, 3);
  return w;
}

const norm = (s: string) => (s || '').toLowerCase().replace(/&amp;/g, '&').replace(/[^a-z0-9]+/g, ' ').trim();

/** Adjacent content-word pairs of the specification ("self-care" → "self care"). */
export function specPhrases(specPrompt: string): string[] {
  const words = norm(specPrompt).split(' ');
  const out: string[] = [];
  for (let i = 0; i + 1 < words.length; i++) {
    const a = words[i], b = words[i + 1];
    if (a.length >= 3 && b.length >= 3 && !STOP.has(a) && !STOP.has(b)) out.push(`${a} ${b}`);
  }
  return out;
}

/** The passage of `text` that best matches the query, and its score. */
export function bestWindow(text: string, weights: Map<string, number>, size = 1400, phrases: string[] = []): { score: number; snippet: string } {
  const src = (text || '').replace(/\s+/g, ' ').trim();
  if (!src) return { score: 0, snippet: '' };
  let best = { score: 0, snippet: src.slice(0, size) };
  const step = Math.max(200, Math.floor(size / 2));
  for (let i = 0; i < src.length; i += step) {
    const win = src.slice(i, i + size);
    const seen = new Map<string, number>();
    for (const t of tokens(win)) if (weights.has(t)) seen.set(t, (seen.get(t) || 0) + 1);
    // Distinct terms matter most; repeats add a little (capped).
    let score = 0;
    for (const [t, n] of seen) score += weights.get(t)! * (1 + Math.min(n - 1, 3) * 0.25);
    // The specification's own phrase ("self care") is the strongest signal.
    if (phrases.length) {
      const nw = ` ${norm(win)} `;
      for (const p of phrases) {
        const hits = nw.split(` ${p} `).length - 1;
        if (hits) score += 8 * Math.min(hits, 4);
      }
    }
    if (score > best.score) best = { score, snippet: (i > 0 ? '…' : '') + win + (i + size < src.length ? '…' : '') };
    if (i + size >= src.length) break;
  }
  return best;
}

/**
 * Pick the cited evidence for one answer: files of every appendix it cites
 * (and linked syllabus pages, one per course), ranked by their best passage.
 * A file must match at least one word of the specification itself.
 */
export function selectCitedEvidence(opts: {
  specPrompt: string;
  narrativeText: string;
  candidates: CitedCandidate[];
  excludeIds?: Set<string>;
  max?: number;
}): Array<{ id: string; heading: string; snippet: string; score: number }> {
  const appendices = citedAppendixNumbers(opts.narrativeText);
  if (!appendices.size) return [];
  const courses = courseCodes(opts.narrativeText);
  const base = queryWeights(opts.specPrompt, opts.narrativeText);
  // Rare words decide: weight each query word by its inverse document frequency
  // across the candidate files ("self-care" beats "skills", which every file has).
  const pool = opts.candidates.filter((c) => {
    const ap = candidateAppendix(c);
    return ap !== undefined && appendices.has(ap);
  });
  const df = new Map<string, number>();
  for (const c of pool) for (const t of new Set(tokens(c.text))) if (base.has(t)) df.set(t, (df.get(t) || 0) + 1);
  const N = Math.max(1, pool.length);
  const weights = new Map<string, number>();
  for (const [t, w] of base) weights.set(t, w * Math.max(0.15, Math.log((N + 1) / ((df.get(t) || 0) + 1))));
  const phrases = specPhrases(opts.specPrompt);
  // The specification's own RAREST words must appear in a passage for it to count.
  const specTerms = new Set(
    [...new Set(tokens(opts.specPrompt))].sort((a, b) => (df.get(a) || 0) - (df.get(b) || 0)).slice(0, 3)
  );
  const scored: Array<{ id: string; heading: string; snippet: string; score: number; course?: string }> = [];
  for (const c of opts.candidates) {
    if (opts.excludeIds?.has(c.id)) continue;
    const ap = candidateAppendix(c);
    if (ap === undefined || !appendices.has(ap)) continue;
    // A linked syllabus counts only for a course this answer names.
    let course: string | undefined;
    if (c.isLinkedPage) {
      const codes = [...courseCodes(c.name.replace(/^.*?—/, ''))];
      course = codes.find((k) => courses.has(k));
      if (courses.size && !course) continue;
    }
    const w = bestWindow(c.text, weights, 1400, phrases);
    const hitsSpec = tokens(w.snippet).some((t) => specTerms.has(t));
    // The syllabus of a course the answer NAMES is always shown (its best
    // passage): Kennesaw 21.f — the HS 3000 syllabus never says "seminar", so
    // the reviewer was told "actual syllabi are not provided" although the
    // answer links them.
    const namedCourseSyllabus = !!(c.isLinkedPage && course);
    if (!namedCourseSyllabus && (!hitsSpec || w.score < 1)) continue;
    scored.push({ id: c.id, heading: c.name, snippet: w.snippet, score: w.score * (c.isLinkedPage ? 1.2 : 1), course });
  }
  scored.sort((a, b) => b.score - a.score);
  // One syllabus per course (sections of a course share one syllabus text).
  const seenCourse = new Set<string>();
  const out: Array<{ id: string; heading: string; snippet: string; score: number }> = [];
  for (const s of scored) {
    if (s.course) {
      if (seenCourse.has(s.course)) continue;
      seenCourse.add(s.course);
    }
    out.push({ id: s.id, heading: s.heading, snippet: s.snippet, score: s.score });
    if (out.length >= (opts.max ?? 8)) break;
  }
  return out;
}
