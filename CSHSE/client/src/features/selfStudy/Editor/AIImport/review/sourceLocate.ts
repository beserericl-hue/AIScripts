/**
 * sourceLocate — find a review item's exact range in the source document HTML
 * shown by the Compare pane (and "Show in source").
 *
 * Kennesaw (Monica, 2026-12-07) found three ways the old locate went wrong:
 *
 *  1. Numbered PARTS ("4.b.1 …", sectionId "<id>::part-N", split from ONE parsed
 *     spec chunk) have no anchor of their own; the old fuzzy match highlighted
 *     the matched paragraph and then every sibling up to the next spec heading,
 *     so 4.b.1's highlight ran on through "4b 2. A description of the
 *     methodology" and its answer. Now the highlight is clipped to the blocks
 *     that hold THIS item's own text (first → last paragraph).
 *  2. Boilerplate repeated in every standard ("Specifications for Standard N:
 *     [For each Specification: provide clear …") matched its FIRST occurrence
 *     (Standard 8) for the Standard 11 introduction. Matching now searches the
 *     item's own standard region first ("Standard 11:" heading → next
 *     "Standard N:" heading) and only falls back to the whole document when
 *     the match there is unambiguous — otherwise it reports "not located"
 *     rather than highlighting the wrong place.
 *  3. System "Import reminder — appendix reference" blocks read like document
 *     text; they are hidden (display only — the review data is untouched).
 */

/** Leaf text blocks we match and highlight. */
export const BLOCK_SEL = 'p,li,td,th,h1,h2,h3,h4,h5,h6,blockquote,pre,dt,dd,caption,div,section';

export const PART_SEP = '::part-';

/** Lower-case, punctuation → space, whitespace collapsed. */
export function normText(s: string | null | undefined): string {
  return (s || '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

const REMINDER_HEADING_RE = /^\s*import reminder\s*[—–-]\s*appendix reference\s*$/i;
const REMINDER_BODY_RE = /\(?\s*reminder:\s*import this appendix document as supporting evidence\.?\s*\)?/i;

/**
 * Is this review item one of the parser's "Import reminder — appendix
 * reference" system notes (sectionId "<job>:apx:<hex>")?
 */
export function isImportReminderItem(it: { sectionId?: string | null; heading?: string | null; snippet?: string | null } | null | undefined): boolean {
  if (!it) return false;
  if (/:apx:/.test(String(it.sectionId || ''))) return true;
  if (REMINDER_HEADING_RE.test(String(it.heading || ''))) return true;
  return REMINDER_BODY_RE.test(String(it.snippet || ''));
}

/**
 * Hide the parser's import-reminder notes inside a rendered source document.
 * Display only: the elements get `hidden` + data-import-reminder so they are
 * skipped by matching/sync-scroll; nothing is deleted. Returns how many were hidden.
 */
export function hideImportReminders(root: HTMLElement): number {
  let n = 0;
  const hide = (el: Element) => {
    if (el.hasAttribute('data-import-reminder')) return;
    el.setAttribute('data-import-reminder', 'hidden');
    (el as HTMLElement).hidden = true;
    (el as HTMLElement).style.display = 'none';
    n += 1;
  };
  root.querySelectorAll('[data-section-id*=":apx:"]').forEach(hide);
  root.querySelectorAll('section[data-section-id]').forEach((sec) => {
    const h = sec.querySelector('h1,h2,h3,h4,h5,h6');
    if (h && REMINDER_HEADING_RE.test(h.textContent || '')) hide(sec);
  });
  // Legacy / inline forms: the reminder paragraph itself, and a bare heading.
  root.querySelectorAll<HTMLElement>('p,li,div,h1,h2,h3,h4,h5,h6').forEach((el) => {
    if (el.closest('[data-import-reminder]')) return;
    if (el.querySelector('p,li,div,table')) return; // leaf only
    const t = el.textContent || '';
    if (REMINDER_BODY_RE.test(t) || REMINDER_HEADING_RE.test(t)) hide(el);
  });
  return n;
}

/** Leaf text blocks of `root` in document order (skipping hidden reminders). */
export function leafBlocks(root: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  root.querySelectorAll<HTMLElement>(BLOCK_SEL).forEach((el) => {
    if (el.querySelector(BLOCK_SEL)) return;
    if (el.closest('[data-import-reminder]')) return;
    if (!normText(el.textContent)) return;
    out.push(el);
  });
  return out;
}

function findAnchor(root: HTMLElement, id: string): HTMLElement | null {
  try {
    const esc = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(id) : id.replace(/["\\]/g, '\\$&');
    return root.querySelector<HTMLElement>(`[data-section-id="${esc}"]`) || root.querySelector<HTMLElement>(`#${esc}`);
  } catch {
    return null;
  }
}

/**
 * Ranges [from, to) of `blocks` covering each "Standard N" region: from a short
 * heading block that starts "Standard N" to the next heading of another standard.
 * The table of contents yields tiny regions too — callers try each in order.
 */
export function standardRegions(blocks: HTMLElement[], std: string): Array<[number, number]> {
  const n = String(std).replace(/^0+/, '');
  if (!/^\d+$/.test(n)) return [];
  const headRe = /^standard (\d+)\b/;
  const norms = blocks.map((b) => normText(b.textContent));
  const out: Array<[number, number]> = [];
  for (let i = 0; i < norms.length; i += 1) {
    const m = headRe.exec(norms[i]);
    if (!m || m[1].replace(/^0+/, '') !== n || norms[i].length > 200) continue;
    let j = i + 1;
    while (j < norms.length) {
      const k = headRe.exec(norms[j]);
      if (k && k[1].replace(/^0+/, '') !== n && norms[j].length <= 200) break;
      j += 1;
    }
    out.push([i, j]);
    i = j - 1;
  }
  return out;
}

/** The item's paragraphs, normalized, empties dropped. */
export function itemParagraphs(text: string): string[] {
  return (text || '')
    .split(/\n+/)
    .map(normText)
    .filter((p) => p.length > 0);
}

const WIN = 50;
const LONG = 40;
const MAX_GAP = 60;

/** Keys that identify a paragraph's START and its END in a source block. */
function headKeys(p: string): string[] {
  if (p.length < LONG) return p.length >= 15 ? [p] : [];
  const keys = [p.slice(0, WIN)];
  if (p.length > WIN * 2) keys.push(p.slice(Math.floor(p.length / 2) - WIN / 2, Math.floor(p.length / 2) + WIN / 2));
  return keys.map((k) => k.trim()).filter((k) => k.length >= 15);
}
function tailKeys(p: string): string[] {
  if (p.length < LONG) return p.length >= 15 ? [p] : [];
  const keys = [p.slice(-WIN)];
  if (p.length > WIN * 2) keys.push(p.slice(-WIN * 2, -WIN));
  return keys.map((k) => k.trim()).filter((k) => k.length >= 15);
}

export interface RangeMatch {
  from: number; // index into the scope's block list
  to: number; // inclusive
  /** Normalized key that fixed the start — used for the ambiguity check. */
  startKey: string;
}

/**
 * Match an item's text to a contiguous run of `norms` (normalized block texts):
 * the first long paragraph found fixes the start; following paragraphs are
 * matched forward from there; the last one matched fixes the end. Short lines
 * just before the first long paragraph (e.g. the part heading "4b 1. A history
 * of program evaluations") pull the start back onto that heading.
 */
export function matchRange(norms: string[], text: string): RangeMatch | null {
  const paras = itemParagraphs(text);
  if (!paras.length) return null;
  const find = (keys: string[], fromIdx: number, toIdx: number): number => {
    for (let i = fromIdx; i < Math.min(norms.length, toIdx); i += 1) {
      for (const k of keys) if (norms[i].includes(k)) return i;
    }
    return -1;
  };

  // 1) start: first LONG paragraph that matches (in item order).
  let startPara = -1;
  let start = -1;
  let startKey = '';
  for (let pi = 0; pi < paras.length && startPara < 0; pi += 1) {
    if (paras[pi].length < LONG) continue;
    const keys = headKeys(paras[pi]);
    const at = find(keys, 0, norms.length);
    if (at >= 0) {
      startPara = pi;
      start = at;
      startKey = keys.find((k) => norms[at].includes(k)) || keys[0];
    }
  }
  // No long paragraph matched — a short-only item (a heading-like line).
  if (startPara < 0) {
    for (let pi = 0; pi < paras.length && startPara < 0; pi += 1) {
      const keys = headKeys(paras[pi]);
      if (!keys.length) continue;
      const at = find(keys, 0, norms.length);
      if (at >= 0) {
        startPara = pi;
        start = at;
        startKey = keys[0];
      }
    }
  }
  if (startPara < 0) return null;

  // Pull the start back onto short heading lines that precede it in the item.
  for (let pj = startPara - 1; pj >= 0; pj -= 1) {
    const p = paras[pj];
    if (p.length < 6) continue;
    let moved = false;
    for (let b = start - 1; b >= Math.max(0, start - 3); b -= 1) {
      if (norms[b].includes(p) || (norms[b].length >= 6 && p.includes(norms[b]))) {
        start = b;
        moved = true;
        break;
      }
    }
    if (!moved) break;
  }

  // 2) walk forward: each later paragraph's head, then its tail, extends the end.
  let end = start;
  // The start paragraph may span several source blocks — extend to its tail.
  const firstTail = find(tailKeys(paras[startPara]), end, end + MAX_GAP);
  if (firstTail >= 0) end = firstTail;
  for (let pi = startPara + 1; pi < paras.length; pi += 1) {
    const hk = headKeys(paras[pi]);
    if (!hk.length) continue;
    const at = find(hk, end, end + MAX_GAP);
    if (at < 0) continue;
    end = at;
    const tail = find(tailKeys(paras[pi]), end, end + MAX_GAP);
    if (tail >= 0) end = tail;
  }
  return { from: start, to: end, startKey };
}

export type LocateKind = 'anchor' | 'fuzzy' | 'missing';

export interface LocateResult {
  kind: LocateKind;
  /** Blocks to highlight, in document order (first = start, last = end). */
  blocks: HTMLElement[];
  /** Why — for diagnostics / tests. */
  how:
    | 'anchor-whole'
    | 'part-in-parent-anchor'
    | 'part-anchor-whole'
    | 'standard-region'
    | 'document-unique'
    | 'document'
    | 'ambiguous'
    | 'none';
}

export interface LocateOptions {
  sectionId: string | null;
  /** The item's plain text (snippet). */
  text: string;
  /** The item's standard ("11"), when known — scopes the text search. */
  standard?: string | null;
}

/**
 * Locate an item in the rendered source document.
 *  - A non-part item with its own data-section-id anchor → the whole anchor.
 *  - A part ("<id>::part-N") → the range of its own text inside the parent
 *    spec's anchor; else its own (appended) anchor; else text search.
 *  - Text search → inside the item's standard region first; the whole
 *    document only when the match there is unique; else "missing".
 */
export function locateInSource(root: HTMLElement, opts: LocateOptions): LocateResult {
  const { sectionId, text } = opts;
  const std = opts.standard ? String(opts.standard).trim() : '';
  const none: LocateResult = { kind: 'missing', blocks: [], how: 'none' };
  const isPart = !!sectionId && sectionId.includes(PART_SEP);

  if (sectionId && !isPart) {
    const direct = findAnchor(root, sectionId);
    if (direct) return { kind: 'anchor', blocks: [direct], how: 'anchor-whole' };
  }
  if (sectionId && isPart) {
    const parent = findAnchor(root, sectionId.slice(0, sectionId.indexOf(PART_SEP)));
    if (parent) {
      const bl = leafBlocks(parent);
      const m = matchRange(bl.map((b) => normText(b.textContent)), text);
      if (m) return { kind: 'anchor', blocks: bl.slice(m.from, m.to + 1), how: 'part-in-parent-anchor' };
    }
    const own = findAnchor(root, sectionId);
    if (own) return { kind: 'anchor', blocks: [own], how: 'part-anchor-whole' };
  }

  if (normText(text).length < 15) return none;
  const all = leafBlocks(root);
  if (!all.length) return none;
  const norms = all.map((b) => normText(b.textContent));

  const regions = std ? standardRegions(all, std) : [];
  for (const [a, z] of regions) {
    const m = matchRange(norms.slice(a, z), text);
    if (m) return { kind: 'fuzzy', blocks: all.slice(a + m.from, a + m.to + 1), how: 'standard-region' };
  }
  const m = matchRange(norms, text);
  if (!m) return none;
  if (regions.length) {
    // The item's own standard is in the document but its text isn't there —
    // accept a match elsewhere only if it can't be confused with another spot.
    const hits = norms.filter((t) => t.includes(m.startKey)).length;
    if (hits !== 1) return { kind: 'missing', blocks: [], how: 'ambiguous' };
    return { kind: 'fuzzy', blocks: all.slice(m.from, m.to + 1), how: 'document-unique' };
  }
  return { kind: 'fuzzy', blocks: all.slice(m.from, m.to + 1), how: 'document' };
}

// --------------------------------------------------------------------------
// Sync-scroll helpers: the same boilerplate text appears in every standard, so
// a text-keyed index must pick the occurrence nearest the located item, not the
// first one in the document.
// --------------------------------------------------------------------------

const FOLLOWING = 4; // Node.DOCUMENT_POSITION_FOLLOWING
const CONTAINED_BY = 16; // Node.DOCUMENT_POSITION_CONTAINED_BY

/** `b` is after `a` in document order (or inside it). */
function isAfter(a: Node, b: Node): boolean {
  const p = a.compareDocumentPosition(b);
  return !!(p & FOLLOWING) || !!(p & CONTAINED_BY);
}

/**
 * Pick which of several same-text elements to align to: one inside the matched
 * span (start…end) first, then the first after the span start, else the last
 * one before it. With no span, the first.
 */
export function pickOccurrence(cands: HTMLElement[], start: Element | null, end: Element | null): HTMLElement | null {
  if (!cands.length) return null;
  if (cands.length === 1 || !start) return cands[0];
  const stop = end || start;
  const inside = cands.find(
    (c) => start === c || start.contains(c) || stop.contains(c) || (isAfter(start, c) && (stop === c || isAfter(c, stop)))
  );
  if (inside) return inside;
  const after = cands.find((c) => isAfter(start, c));
  if (after) return after;
  return cands[cands.length - 1];
}

/** Index a pane's blocks by a text key, keeping EVERY occurrence. */
export function buildTextIndex(
  container: HTMLElement,
  sel: string,
  key: (s: string | null) => string
): Map<string, HTMLElement[]> {
  const m = new Map<string, HTMLElement[]>();
  container.querySelectorAll<HTMLElement>(sel).forEach((el) => {
    if (el.closest('[data-import-reminder]')) return;
    const k = key(el.textContent);
    if (k.length < 10) return;
    const arr = m.get(k);
    if (arr) arr.push(el);
    else m.set(k, [el]);
  });
  return m;
}
