/**
 * Bulk supporting-evidence → (standard, sub-specification) suggestion.
 *
 * A coordinator drops a folder of files the self-study REFERENCES but which
 * carry no standard number (e.g. "advisory board meeting minutes.pdf",
 * "Standard 4 Documentation Program Evaluation.pdf", "Transfer Rates ...xlsx").
 * We recommend where each belongs using two complementary signals:
 *
 *   1. REFERENCE MATCH (primary, deterministic) — does the imported narrative
 *      text actually mention this file, by title/name or by distinctive
 *      content? Filenames frequently name the standard outright ("Standard 4")
 *      or a course/topic the narrative discusses. We score each (std, spec)
 *      narrative by IDF-weighted token overlap with the file, plus a big bonus
 *      when the file's title appears verbatim, plus an explicit "Standard N"
 *      filename parse.
 *
 *   2. SEMANTIC PLACEMENT (secondary) — the same embeddings+Haiku SpecMatcher
 *      the import uses (`/ai/placement/recommend`), run over the file's text.
 *      Best-effort; contributes a candidate but never dominates a strong
 *      reference match.
 *
 * The reference-match half is a pure function (`referenceMatch`) so it is unit
 * testable without the AI service.
 */
import { recommendPlacement } from './cshseAiClient';

export interface NarrativeTuple {
  standardCode: string;
  /** undefined for a standard-level introduction. */
  specCode?: string;
  content: string;
}

export interface Suggestion {
  standardCode: string;
  specCode?: string;
  /** 0..1 */
  confidence: number;
  /** 'reference' = named/content match in the narrative; 'semantic' = SpecMatcher. */
  source: 'reference' | 'semantic' | 'filename';
  rationale: string;
  /** Other specs whose text cites this same file (appendix item or exact title). */
  alsoCitedIn?: Array<{ standardCode: string; specCode?: string }>;
}

// Words too common in a CSHSE self-study to discriminate between standards.
const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'are', 'was', 'were', 'will',
  'has', 'have', 'had', 'not', 'but', 'they', 'their', 'our', 'his', 'her', 'its',
  'all', 'any', 'can', 'may', 'per', 'via', 'each', 'into', 'onto', 'than', 'then',
  'human', 'services', 'service', 'program', 'programs', 'student', 'students',
  'course', 'courses', 'department', 'college', 'standard', 'standards', 'aacc',
  'form', 'report', 'reports', 'document', 'documentation', 'template', 'chart',
  'data', 'overall', 'cycle', 'spring', 'fall', 'summer', 'winter', 'aas',
  // Filename boilerplate — words that describe the FILE, not its subject, and
  // must never drive a match (e.g. "…TO SEND TO FACULTY.xlsx" is a curriculum
  // map, not a faculty doc; "FINAL …", "…copy 2", "Master List").
  'final', 'updated', 'update', 'draft', 'copy', 'version', 'ver', 'revised', 'rev',
  'new', 'old', 'master', 'list', 'send', 'sent', 'complete', 'completed', 'sheet',
  'file', 'files', 'appendix', 'appendices', 'attachment', 'exhibit', 'ksu',
  // File-extension tokens that leak in from names like "Education_Outcomes.pdf".
  'pdf', 'docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'csv', 'png', 'jpg', 'jpeg',
]);

function tokenize(s: string): string[] {
  return (s || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((t) => t.length >= 3 && !STOPWORDS.has(t) && !/^\d+$/.test(t));
}

function normalizePhrase(s: string): string {
  return (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

/** Strip the extension + trailing date/junk to get the human title. */
export function titleFromFilename(filename: string): string {
  return (filename || '')
    .replace(/\.[a-z0-9]+$/i, '')
    .replace(/[_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Parse an explicit standard (and optional sub-spec) that the coordinator put
 * in the filename — the reliable, zero-guesswork signal we ask them to use:
 *   "Standard 4 - Exit Survey.xlsx"        → { std: '4' }
 *   "Std 11.a Course Contents.pdf"         → { std: '11', spec: 'a' }
 *   "4.b Departmental Bylaws.pdf"          → { std: '4',  spec: 'b' }
 */
export function explicitStandardFromName(name: string): { std: string; spec?: string } | null {
  const s = name || '';
  // Word form: "Standard 4", "Std 4.a", "Standard4a".
  let m = s.match(/\b(?:standard|std)\s*\.?\s*(\d{1,2})\s*\.?\s*([a-z])?(?![a-z0-9])/i);
  // Leading-code form: "4.a - …", "11.b_…" at the very start of the name.
  if (!m) m = s.match(/^\s*(\d{1,2})\.([a-z])(?![a-z0-9])/i);
  if (m) {
    const n = parseInt(m[1], 10);
    if (n >= 1 && n <= 30) return { std: String(n), spec: m[2] ? m[2].toLowerCase() : undefined };
  }
  return null;
}

/**
 * Standard declared by the FOLDER a file was delivered in. Coordinators often
 * hand over a folder tree organised per standard (ETSU:
 * "CSHSE EVIDENCE AND LINKS/Standard 13/BG4BN2.pdf", "STD 4 Program Assessment/…").
 * Reads the folder segments only (never the filename), deepest match wins.
 *   "Evidence/Standard 13/x.pdf"        → { std: '13', folder: 'Standard 13' }
 *   "Reacc/STD 14 Inquiry and Info/y"   → { std: '14', folder: 'STD 14 Inquiry and Info' }
 *   "Faculty CVs/cv.pdf"                → null
 */
export function folderStandardFromPath(relPath: string | undefined | null): { std: string; spec?: string; folder: string } | null {
  const segs = String(relPath || '').split(/[\\/]+/).filter(Boolean);
  segs.pop(); // the filename itself
  for (let i = segs.length - 1; i >= 0; i--) {
    const hit = explicitStandardFromName(segs[i]);
    // A folder only counts with the word form ("Standard 13", "STD 4 …") —
    // the leading "4.a" code form is too loose for folder names like "2025".
    if (hit && /\b(?:standard|std)\b/i.test(segs[i])) return { ...hit, folder: segs[i] };
  }
  return null;
}

// ---------------------------------------------------------------- appendices
//
// Many self-studies organise their evidence as numbered APPENDICES per standard
// ("Appendix IV Standard IV Program Evaluation"), and coordinators name the
// files to match: "APPENDIX IV 9 Alumni Survey Data.pdf" = appendix IV, item 9.
// Routing reads (1) the appendix numeral from the filename, (2) the self-study's
// OWN appendix→standard mapping ("Appendix II Standard I …" — appendix numbers
// do not always equal standard numbers), and (3) where the self-study cites the
// item, to pick the sub-specification.

const ROMAN_VALUES: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };

/** Roman (i..c) or arabic numeral → integer; null when not a numeral. */
export function numeralToInt(raw: string): number | null {
  const s = (raw || '').trim().toLowerCase();
  if (/^\d{1,2}$/.test(s)) return parseInt(s, 10);
  if (!/^[ivxlc]+$/.test(s)) return null;
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const v = ROMAN_VALUES[s[i]], n = ROMAN_VALUES[s[i + 1]] || 0;
    total += v < n ? -v : v;
  }
  return total > 0 ? total : null;
}

/**
 * "APPENDIX IV 9 Alumni Survey Data.pdf" → { appendix: 4, label: 'IV', item: 9, rest: 'Alumni Survey Data' }
 * "Appendix 4 - Exit Survey.pdf"         → { appendix: 4, label: '4', rest: 'Exit Survey' }
 * Only matches at the START of the name, so a title that merely mentions an
 * appendix is not misread.
 */
export function appendixFromName(name: string): { appendix: number; label: string; item?: number; rest: string } | null {
  const base = (name || '').replace(/\.[a-z0-9]+$/i, '').replace(/[_]+/g, ' ').trim();
  const m = base.match(/^(?:appendix|appx|app\.)\s*[-.#:]?\s*([ivxlc]+|\d{1,2})\b[\s.\-:#]*(?:(\d{1,2})(?=[\s.\-:]|$))?[\s.\-:]*(.*)$/i);
  if (!m) return null;
  const appendix = numeralToInt(m[1]);
  if (!appendix || appendix > 30) return null;
  const item = m[2] ? parseInt(m[2], 10) : undefined;
  return { appendix, label: m[1].toUpperCase(), item, rest: (m[3] || '').trim() };
}

/**
 * The self-study's own appendix → standard mapping, read from phrases like
 * "Appendix IV Standard IV Program Evaluation" or "Appendix II - Standard 1".
 * Majority vote per appendix (a stray typo can't flip it).
 */
export function appendixStandardMap(narratives: NarrativeTuple[]): Map<number, string> {
  const votes = new Map<number, Map<string, number>>();
  const re = /appendix\s+([ivxlc]+|\d{1,2})\s*[-–:,.]?\s*(?:for\s+)?(?:standard|std\.?)\s*([ivxlc]+|\d{1,2})\b/gi;
  for (const n of narratives) {
    for (const m of (n.content || '').matchAll(re)) {
      const a = numeralToInt(m[1]);
      const st = numeralToInt(m[2]);
      if (!a || !st || st > 30) continue;
      const per = votes.get(a) || new Map<string, number>();
      per.set(String(st), (per.get(String(st)) || 0) + 1);
      votes.set(a, per);
    }
  }
  const out = new Map<number, string>();
  for (const [a, per] of votes) {
    const best = [...per.entries()].sort((x, y) => y[1] - x[1])[0];
    if (best) out.set(a, best[0]);
  }
  return out;
}

export interface AppendixCitation { std: string; spec: string; count: number }

/**
 * Expand appendix RANGES ("See Appendix XI – Appendix XXIII", "Appendices XI-XXIII",
 * "Appendix XI through XXIII") into one citation per appendix, ends included,
 * before citations are read. Kennesaw 4.a (Monica, Dec 10): "See Appendix XI –
 * Appendix XXIII" cites every course appendix, but only XI and XXIII showed.
 * "Appendix IV – 1 Syllabi Links" (an item number) is not a range: the second
 * end must be roman like the first, or repeat the word "Appendix", and be larger.
 * Each expanded appendix keeps the numeral style of the range (roman/arabic).
 */
export function expandAppendixRanges(text: string): string {
  const re = /\bappendi(?:x|ces)\s+([ivxlc]+|\d{1,2})\s*(?:[-–—]|\bto\b|\bthrough\b|\bthru\b)\s*(appendix\s+)?([ivxlc]+|\d{1,2})(?![a-z0-9])/gi;
  return (text || '').replace(re, (whole, a: string, word: string | undefined, b: string) => {
    const roman = (s: string) => /^[ivxlc]+$/i.test(s);
    if (!word && !(roman(a) && roman(b))) return whole;
    const x = numeralToInt(a);
    const y = numeralToInt(b);
    if (!x || !y || y <= x || y > 30) return whole;
    const out: string[] = [];
    for (let n = x; n <= y; n++) out.push(`Appendix ${roman(a) ? toRoman(n) : n}`);
    return out.join(' ; ');
  });
}

function toRoman(n: number): string {
  const t: [number, string][] = [[10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I']];
  let r = '';
  for (const [v, l] of t) while (n >= v) { r += l; n -= v; }
  return r;
}

/**
 * Every specification whose answer cites "Appendix <n>" (roman or arabic),
 * keyed by appendix number. "Appendix X" never matches inside "Appendix XI".
 */
export function appendixCitations(narratives: NarrativeTuple[]): Map<number, AppendixCitation[]> {
  const per = new Map<number, Map<string, AppendixCitation>>();
  const re = /\bappendix\s+([ivxlc]+|\d{1,2})(?![a-z0-9])/gi;
  for (const n of narratives) {
    if (!n.specCode) continue;
    for (const m of expandAppendixRanges(n.content || '').matchAll(re)) {
      const a = numeralToInt(m[1]);
      if (!a || a > 30) continue;
      const k = `${n.standardCode}.${n.specCode}`;
      const bucket = per.get(a) || new Map<string, AppendixCitation>();
      const c = bucket.get(k) || { std: String(n.standardCode), spec: String(n.specCode), count: 0 };
      c.count += 1;
      bucket.set(k, c);
      per.set(a, bucket);
    }
  }
  const out = new Map<number, AppendixCitation[]>();
  for (const [a, m] of per) out.set(a, [...m.values()]);
  return out;
}

/** "See Appendix XII HS 2200 Fundamentals of Nonprofits Course: …" → "HS 2200 Fundamentals of Nonprofits". */
export function appendixCourseName(narratives: NarrativeTuple[], appendix: number): string | undefined {
  const re = /\bappendix\s+([ivxlc]+|\d{1,2})(?![a-z0-9])\s*[-–:,]?\s*((?:[A-Z]{2,5})\s?\d{3,4}[A-Z]?\b[^:\n]{0,90}?)\s+course\b/gi;
  const votes = new Map<string, number>();
  for (const n of narratives) {
    for (const m of (n.content || '').matchAll(re)) {
      if (numeralToInt(m[1]) !== appendix) continue;
      const name = m[2].replace(/\s+/g, ' ').replace(/&amp;/g, '&').trim();
      votes.set(name, (votes.get(name) || 0) + 1);
    }
  }
  return [...votes.entries()].sort((x, y) => y[1] - x[1])[0]?.[0];
}

/**
 * An appendix the self-study does NOT map to one standard but CITES in its
 * answers (Kennesaw: one appendix per course — "See Appendix XII HS 2200 …
 * Course" — cited by ~25 specifications). The coordinator named the appendix,
 * so the file belongs with the specifications that cite it: it is filed under
 * the citing specification its own content matches best (else the one citing
 * the appendix most). Returns null when no answer cites the appendix.
 */
export function appendixCitationRoute(
  file: { filename: string; title?: string; text?: string },
  narratives: NarrativeTuple[],
  hint?: { standardCode?: string | null; specCode?: string | null }
): (Suggestion & { citedIn: string[]; course?: string; appendixLabel: string }) | null {
  const a = appendixFromName(file.filename) || (file.title ? appendixFromName(file.title) : null);
  if (!a) return null;
  const cites = appendixCitations(narratives).get(a.appendix) || [];
  if (!cites.length) return null;
  const citedIn = cites.map((c) => `${c.std}.${c.spec}`);
  const citing = new Set(citedIn);
  let pick: { std: string; spec: string; why: string } | null = null;
  // An earlier (AI / coordinator) choice that is one of the citing specs wins.
  if (hint?.standardCode && hint.specCode && citing.has(`${hint.standardCode}.${hint.specCode}`)) {
    pick = { std: String(hint.standardCode), spec: String(hint.specCode), why: 'its content matches that answer best' };
  }
  if (!pick) {
    // Rank ONLY the citing answers by the file's words (name ×2, text ×1),
    // IDF-weighted across them — the shared "See Appendix …" boilerplate
    // weighs nothing, the topic words decide.
    const pool = narratives.filter((n) => n.specCode && citing.has(`${n.standardCode}.${n.specCode}`));
    const sets = pool.map((n) => new Set(tokenize(n.content)));
    const df = new Map<string, number>();
    for (const s of sets) for (const t of s) df.set(t, (df.get(t) || 0) + 1);
    const idf = (t: string) => Math.log((pool.length + 1) / ((df.get(t) || 0) + 1));
    const nameT = new Set([...tokenize(file.title || ''), ...tokenize(titleFromFilename(file.filename))]);
    const bodyT = new Set(tokenize(file.text || '').slice(0, 1500));
    const scored = pool
      .map((n, i) => {
        let s = 0;
        for (const t of nameT) if (sets[i].has(t)) s += 2 * idf(t);
        for (const t of bodyT) if (!nameT.has(t) && sets[i].has(t)) s += idf(t);
        return { n, s };
      })
      .sort((x, y) => y.s - x.s);
    // The appendix already decides the file is filed; content only chooses
    // WHICH citing answer — the best match wins even when it is close.
    if (scored[0] && scored[0].s > 0.5) {
      pick = { std: String(scored[0].n.standardCode), spec: String(scored[0].n.specCode), why: 'its content matches that answer best' };
    }
  }
  if (!pick && hint?.standardCode) {
    const sameStd = cites.filter((c) => c.std === String(hint.standardCode)).sort((x, y) => y.count - x.count)[0];
    if (sameStd) pick = { std: sameStd.std, spec: sameStd.spec, why: `it is about Standard ${sameStd.std}` };
  }
  if (!pick) {
    const top = [...cites].sort((x, y) => y.count - x.count || Number(x.std) - Number(y.std) || x.spec.localeCompare(y.spec))[0];
    pick = { std: top.std, spec: top.spec, why: 'that answer cites it most' };
  }
  const course = appendixCourseName(narratives, a.appendix);
  const n = citedIn.length;
  return {
    standardCode: pick.std,
    specCode: pick.spec,
    confidence: 0.9,
    source: 'filename',
    rationale: `Appendix ${a.label}${course ? ` (${course})` : ''} is cited in ${n === 1 ? `${pick.std}.${pick.spec}` : `${n} answers of your self-study`}${n > 1 ? `; filed under ${pick.std}.${pick.spec} because ${pick.why}` : ''}. The AI review reads it for every answer that cites Appendix ${a.label}.`,
    alsoCitedIn: [],
    citedIn,
    course,
    appendixLabel: a.label,
  };
}

/**
 * Route an appendix-named file. Returns a high-confidence 'filename' suggestion
 * (the coordinator named the appendix) or null when the name has no appendix.
 */
export function appendixRoute(
  file: { filename: string; title?: string; text?: string },
  narratives: NarrativeTuple[]
): Suggestion | null {
  const a = appendixFromName(file.filename) || (file.title ? appendixFromName(file.title) : null);
  if (!a) return null;
  const map = appendixStandardMap(narratives);
  const mapped = map.get(a.appendix);
  // Not mapped to a standard, but cited by the answers → file it with them.
  if (!mapped) {
    const cited = appendixCitationRoute(file, narratives);
    if (cited) return cited;
    // Cited only in a standard's INTRODUCTION ("Standard 11 … See Appendix X
    // Faculty Course Matrix") → the whole standard, never "Appendix 10 →
    // Standard 10" by number.
    const re = new RegExp(`\\bappendix\\s+(?:${a.label}|${a.appendix})(?![a-z0-9])`, 'i');
    const intro = narratives.filter((n) => !n.specCode && re.test(n.content || ''));
    const stds = [...new Set(intro.map((n) => n.standardCode))];
    if (stds.length === 1) {
      return {
        standardCode: stds[0],
        specCode: undefined,
        confidence: 0.9,
        source: 'filename',
        rationale: `Appendix ${a.label} is cited in the introduction of Standard ${stds[0]}; filed under the whole standard.`,
        alsoCitedIn: [],
      };
    }
  }
  const std = mapped || (a.appendix >= 1 && a.appendix <= 21 ? String(a.appendix) : null);
  if (!std) return null;

  // Sub-specification: the spec (within that standard) whose text cites this
  // item — "Appendix IV … 9 Alumni Survey Data" — or names the file's title.
  const titleWords = normalizePhrase(a.rest).split(' ').filter((w) => w.length >= 3 && !/^\d+$/.test(w));
  const titleHead = titleWords.slice(0, 3).join(' ');
  const inStd = narratives.filter((n) => n.standardCode === std && n.specCode);
  let spec: string | undefined;
  let how = '';
  if (a.item !== undefined && titleWords.length) {
    // The item must be cited right after an appendix reference, e.g.
    // "see Appendix IV Program Evaluation, 8 Results from Exit Survey …" — a
    // bare "8 results" elsewhere (list numbering) is not a citation. Matched on
    // normalised text, so "14. Student …" reads as "14 student …".
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const labels = [a.label.toLowerCase(), String(a.appendix)];
    const citeRe = new RegExp(
      `appendix (?:${labels.map(esc).join('|')})\\b.{0,200}?\\b${a.item} (?:\\d{4} )?${esc(titleWords[0])}`
    );
    const hit = inStd.find((n) => citeRe.test(normalizePhrase(n.content)));
    if (hit) { spec = hit.specCode; how = `item ${a.item} is cited in ${std}.${spec}`; }
  }
  const titleSpread = titleHead.length >= 8
    ? narratives.filter((n) => n.specCode && normalizePhrase(n.content).includes(titleHead)).length
    : 0;
  if (!spec && titleHead.length >= 8 && titleSpread <= 8) {
    const hit = inStd.find((n) => normalizePhrase(n.content).includes(titleHead));
    if (hit) { spec = hit.specCode; how = `“${a.rest}” is named in ${std}.${spec}`; }
  }
  // Every OTHER spec (any standard) that cites this file — by appendix item or
  // by its exact title — so the evaluator reads it there too.
  const also: Array<{ standardCode: string; specCode?: string }> = [];
  {
    const esc = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const labels = [a.label.toLowerCase(), String(a.appendix)];
    const citeRe = a.item !== undefined && titleWords.length
      ? new RegExp(`appendix (?:${labels.map(esc).join('|')})\\b.{0,200}?\\b${a.item} (?:\\d{4} )?${esc(titleWords[0])}`)
      : null;
    const titleOk = titleWords.length >= 2 && titleHead.length >= 8;
    const seen = new Set<string>([`${std}.${spec || ''}`]);
    const byItem: NarrativeTuple[] = [];
    const byTitle: NarrativeTuple[] = [];
    for (const n of narratives) {
      if (!n.specCode) continue;
      const norm = normalizePhrase(n.content);
      if (citeRe && citeRe.test(norm)) byItem.push(n);
      else if (titleOk && norm.includes(titleHead)) byTitle.push(n);
    }
    // A title found in MANY specs is template boilerplate (e.g. every
    // curriculum spec lists "Learning Contract"), not a citation — ignore it.
    const MAX_TITLE_SPECS = 8;
    for (const n of [...byItem, ...(byTitle.length <= MAX_TITLE_SPECS ? byTitle : [])]) {
      const key = `${n.standardCode}.${n.specCode}`;
      if (!seen.has(key)) { seen.add(key); also.push({ standardCode: n.standardCode, specCode: n.specCode as string }); }
    }
  }
  const stdWhy = mapped
    ? `Appendix ${a.label} is Standard ${std} in your self-study`
    : `Appendix ${a.label} → Standard ${std}`;
  return {
    standardCode: std,
    specCode: spec,
    confidence: mapped ? 0.95 : 0.8,
    source: 'filename',
    rationale: `Filename names Appendix ${a.label}${a.item !== undefined ? ' item ' + a.item : ''}: ${stdWhy}${how ? '; ' + how : ''}`,
    alsoCitedIn: also,
  };
}

/**
 * Pure reference-match: score every narrative tuple against the file's
 * title/name and (optionally) its extracted text. Returns ranked candidates
 * with an ABSOLUTE (not normalize-to-max) 0..1 confidence + a human rationale.
 *
 * Confidence is calibrated to what the match actually is:
 *   • the self-study names the file VERBATIM            → ~0.9  (real reference)
 *   • several DISTINCTIVE name-words overlap a narrative → up to ~0.55
 *   • a single / common word overlaps                    → ~0.1–0.25 (a guess)
 * plus an ambiguity penalty when a runner-up standard is nearly as strong. The
 * old code divided by the best score, so the top pick was ALWAYS ~100% even on
 * one incidental word — the "100% but wrong" Monica saw.
 */
export function referenceMatch(
  file: { title: string; filename: string; text?: string },
  narratives: NarrativeTuple[]
): Suggestion[] {
  const out: Suggestion[] = [];
  if (!narratives.length) return out;

  const nameTokens = new Set([...tokenize(file.title), ...tokenize(file.filename)]);
  const bodyTokens = file.text ? new Set(tokenize(file.text).slice(0, 400)) : new Set<string>();
  if (nameTokens.size + bodyTokens.size === 0) return out;

  // IDF across narratives so ubiquitous tokens (e.g. "faculty") weigh far less
  // than rare, discriminating ones (e.g. "advisory", "fieldwork", "equity").
  const N = narratives.length;
  const df = new Map<string, number>();
  const docTokenSets = narratives.map((n) => {
    const set = new Set(tokenize(n.content));
    for (const t of set) df.set(t, (df.get(t) || 0) + 1);
    return set;
  });
  const idf = (t: string) => Math.log((N + 1) / ((df.get(t) || 0) + 1)) + 1;

  const titlePhrase = normalizePhrase(file.title);
  const titleIsDistinctive = titlePhrase.split(' ').filter((w) => w.length >= 3).length >= 2;

  const raw: Array<{
    n: NarrativeTuple; score: number; hits: string[]; verbatim: boolean; nameWeight: number; nameHits: number;
  }> = [];
  for (let i = 0; i < narratives.length; i++) {
    const n = narratives[i];
    const docSet = docTokenSets[i];
    const hits: string[] = [];
    let score = 0;
    let nameWeight = 0; // IDF mass from NAME tokens only — drives confidence.
    for (const t of nameTokens) {
      if (docSet.has(t)) {
        const w = idf(t);
        score += w * 2;
        nameWeight += w;
        hits.push(t);
      }
    }
    for (const t of bodyTokens) {
      if (!nameTokens.has(t) && docSet.has(t)) score += idf(t) * 0.5;
    }
    const normContent = normalizePhrase(n.content);
    let verbatim = false;
    if (titleIsDistinctive && titlePhrase.length >= 8 && normContent.includes(titlePhrase)) {
      score += 20;
      verbatim = true;
    }
    if (score > 0) raw.push({ n, score, hits, verbatim, nameWeight, nameHits: hits.length });
  }
  if (!raw.length) return out;

  raw.sort((a, b) => b.score - a.score);
  const topScore = raw[0].score;
  const secondScore = raw[1]?.score ?? 0;

  for (let idx = 0; idx < Math.min(raw.length, 4); idx++) {
    const r = raw[idx];
    let conf: number;
    if (r.verbatim) {
      conf = 0.9;
    } else {
      // Saturating strength from distinctive name-token IDF mass. ~6 IDF points
      // (a couple of rare words) ≈ 0.63; a lone word is heavily discounted.
      let strength = 1 - Math.exp(-r.nameWeight / 6);
      if (r.nameHits <= 1) strength *= 0.4; // one word alone is a guess, not a match
      conf = 0.6 * strength; // keyword-only tops out ~0.55, never near 1.0
      // Ambiguity penalty: if the runner-up standard is nearly as strong, the
      // top pick is not trustworthy — damp it so it falls below the auto-route
      // threshold and the coordinator (or the semantic classifier) decides.
      if (idx === 0 && secondScore > 0 && secondScore / topScore > 0.6) conf *= 0.7;
    }
    conf = Math.max(0, Math.min(1, conf));
    if (conf < 0.12 && !r.verbatim) continue; // drop noise
    const where = r.n.specCode
      ? `Standard ${r.n.standardCode}.${r.n.specCode}`
      : `the Standard ${r.n.standardCode} introduction`;
    const rationale = r.verbatim
      ? `Named verbatim in ${where}`
      : `Keyword overlap with ${where} (${r.hits.slice(0, 4).join(', ') || 'content'})`;
    out.push({ standardCode: r.n.standardCode, specCode: r.n.specCode, confidence: conf, source: 'reference', rationale });
  }
  return out;
}

/** Merge candidate lists, keeping the highest-confidence entry per (std,spec). */
function mergeSuggestions(...lists: Suggestion[][]): Suggestion[] {
  const byKey = new Map<string, Suggestion>();
  for (const list of lists) {
    for (const s of list) {
      const key = `${s.standardCode}.${s.specCode ?? ''}`;
      const existing = byKey.get(key);
      if (!existing || s.confidence > existing.confidence) {
        // Prefer a reference rationale but keep the higher confidence.
        byKey.set(key, existing && existing.source === 'reference' && s.source !== 'reference'
          ? { ...existing, confidence: Math.max(existing.confidence, s.confidence) }
          : s);
      }
    }
  }
  return [...byKey.values()].sort((a, b) => b.confidence - a.confidence);
}

// Only auto-route (pre-fill the card) when we clear this bar. Below it the file
// stays UNASSIGNED with its guesses shown — better than a confident wrong route.
export const MIN_CONFIDENT = 0.45;

/**
 * Full suggestion: explicit-standard filename parse (authoritative) + reference
 * match (deterministic) + semantic placement (AI topic classifier). Returns
 * ranked suggestions and a `best` ONLY when we're confident enough to auto-route
 * — otherwise `best` is undefined so the coordinator assigns it themselves.
 */
export async function suggestStandardForFile(opts: {
  title: string;
  filename: string;
  text?: string;
  narratives: NarrativeTuple[];
  programLevel: string;
  institutionId?: string;
  /** The caller already knows the standard (the file's delivered folder says
   *  "Standard 13") — skip the slow AI topic classifier for this file. */
  skipSemantic?: boolean;
}): Promise<{ suggestions: Suggestion[]; best?: Suggestion }> {
  const ref = referenceMatch({ title: opts.title, filename: opts.filename, text: opts.text }, opts.narratives);
  const refVerbatim = ref[0]?.confidence === 0.9 && /Named verbatim/.test(ref[0]?.rationale || '');

  // 1) Explicit standard/sub-spec in the filename — the coordinator told us
  //    outright. Authoritative; we trust it and skip the AI call.
  const filenameSuggestions: Suggestion[] = [];
  const explicit = explicitStandardFromName(opts.filename) || explicitStandardFromName(opts.title);
  const appendixHit = explicit ? null : appendixRoute({ filename: opts.filename, title: opts.title, text: opts.text }, opts.narratives);
  if (appendixHit) filenameSuggestions.push(appendixHit);
  if (explicit) {
    filenameSuggestions.push({
      standardCode: explicit.std,
      specCode: explicit.spec,
      confidence: 0.95,
      source: 'filename',
      rationale: `Filename states Standard ${explicit.std}${explicit.spec ? '.' + explicit.spec : ''}`,
    });
  }

  // 2) Semantic placement (embeddings + LLM topic classifier). Run it UNLESS we
  //    already have a genuinely strong signal (explicit filename, or the
  //    self-study names the file verbatim). Previously this was gated on the
  //    reference confidence — but that was normalized to ~1.0 for every match,
  //    so the AI classifier was ALWAYS skipped. That's the bug; now it runs
  //    exactly when the reference match is only keyword-level (Monica's case).
  const semanticSuggestions: Suggestion[] = [];
  const skipSemantic = filenameSuggestions.length > 0 || refVerbatim || !!opts.skipSemantic;
  if (!skipSemantic) {
    const probeText = (opts.text && opts.text.trim().length > 20 ? opts.text : opts.title).slice(0, 8000);
    try {
      const rec = await recommendPlacement({
        text: probeText,
        heading: opts.title,
        programLevel: opts.programLevel,
        institutionId: opts.institutionId,
      });
      if (rec.std && !rec.error) {
        semanticSuggestions.push({
          standardCode: String(rec.std),
          specCode: rec.spec ? String(rec.spec) : undefined,
          confidence: Math.max(0, Math.min(1, (rec.confidence || 0.5) * 0.85)),
          source: 'semantic',
          rationale: `Content is about Standard ${rec.std}${rec.spec ? '.' + rec.spec : ''} (AI topic match)`,
        });
      }
    } catch {
      /* advisory — the AI service being unavailable must never abort the drop */
    }
  }

  // 3) Agreement boost — when the semantic classifier and the keyword match
  //    independently land on the SAME standard, that agreement is strong
  //    evidence, so lift the more specific of the two.
  const sem = semanticSuggestions[0];
  if (sem) {
    const agree = ref.find((r) => r.standardCode === sem.standardCode);
    if (agree) {
      const spec = agree.specCode || sem.specCode;
      const boosted = Math.min(0.85, Math.max(agree.confidence, sem.confidence) + 0.25);
      semanticSuggestions[0] = {
        standardCode: sem.standardCode,
        specCode: spec,
        confidence: boosted,
        source: 'semantic',
        rationale: `Standard ${sem.standardCode}${spec ? '.' + spec : ''} — the AI topic match and the self-study text agree`,
      };
    }
  }

  const suggestions = mergeSuggestions(filenameSuggestions, semanticSuggestions, ref);
  const top = suggestions[0];
  // Auto-route only when confident; otherwise leave it for the coordinator.
  const best = top && top.confidence >= MIN_CONFIDENT ? top : undefined;
  return { suggestions, best };
}
