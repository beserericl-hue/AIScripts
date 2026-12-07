/**
 * Logical order for File Library rows and the Review "Papers / Projects /
 * Appendices" list (Kennesaw, 2026-12-07: the coordinator compared the list to
 * her appendix table of contents and found no order).
 *
 *   1. appendix number — I, II, III … XXIII (roman or arabic, "Appendix 4A"
 *      right after 4), read from the file name, else its delivered folder, else
 *      the appendix it was filed under;
 *   2. then standard / specification (numeric: 2 before 10);
 *   3. then name (natural: "week 2" before "week 10").
 * Files with no appendix come after every appendix file.
 */

const ROMAN: Record<string, number> = { i: 1, v: 5, x: 10, l: 50, c: 100 };

export function numeralToInt(raw: string): number | null {
  const s = (raw || '').trim().toLowerCase();
  if (/^\d{1,2}$/.test(s)) return parseInt(s, 10);
  if (!/^[ivxlc]+$/.test(s)) return null;
  let total = 0;
  for (let i = 0; i < s.length; i++) {
    const v = ROMAN[s[i]], n = ROMAN[s[i + 1]] || 0;
    total += v < n ? -v : v;
  }
  return total > 0 ? total : null;
}

export interface AppendixPos { n: number; sub: string; label: string }

/** "APPENDIX XVI Podcast.docx" → {n:16}; "Appendix 4A …" → {n:4, sub:'a'}; else null. */
export function appendixOfName(name: string): AppendixPos | null {
  const base = String(name || '').replace(/_+/g, ' ').trim();
  const m = base.match(/^(?:appendix|appx|app\.)\s*[-.#:]?\s*(?:(\d{1,2})([a-z])?|([ivxlc]+))(?![a-z0-9])/i);
  if (!m) return null;
  const raw = m[1] || m[3];
  const n = numeralToInt(raw);
  if (!n || n > 30) return null;
  return { n, sub: (m[2] || '').toLowerCase(), label: `${raw.toUpperCase()}${(m[2] || '').toUpperCase()}` };
}

/** Appendix of a row: its name, else the deepest folder of its delivered path, else the appendix it was filed under. */
export function appendixOfItem(it: { name?: string; sourcePath?: string | null; appendix?: string | null }): AppendixPos | null {
  const byName = appendixOfName(it.name || '');
  if (byName) return byName;
  const segs = String(it.sourcePath || '').split(/[\\/]+/).filter(Boolean);
  segs.pop();
  for (let i = segs.length - 1; i >= 0; i--) {
    const hit = appendixOfName(segs[i]);
    if (hit) return hit;
  }
  if (it.appendix) return appendixOfName(`Appendix ${it.appendix}`);
  return null;
}

export interface OrderFields {
  name?: string;
  sourcePath?: string | null;
  /** The appendix it was filed under (metadata.appendixRoute.appendix). */
  appendix?: string | null;
  std?: string | null;
  spec?: string | null;
}

const stdNum = (s?: string | null) => {
  if (!s) return 999;
  if (s === 'introduction') return 0;
  const n = Number(s);
  return Number.isFinite(n) ? n : 998;
};

export function compareLibraryOrder(a: OrderFields, b: OrderFields): number {
  const pa = appendixOfItem(a), pb = appendixOfItem(b);
  if (pa && !pb) return -1;
  if (!pa && pb) return 1;
  if (pa && pb) {
    if (pa.n !== pb.n) return pa.n - pb.n;
    if (pa.sub !== pb.sub) return pa.sub.localeCompare(pb.sub);
  }
  const sd = stdNum(a.std) - stdNum(b.std);
  if (sd) return sd;
  const sp = String(a.spec || '').localeCompare(String(b.spec || ''));
  if (sp) return sp;
  return String(a.name || '').localeCompare(String(b.name || ''), undefined, { numeric: true, sensitivity: 'base' });
}

/** Stable sort of any rows by the library order. */
export function sortByLibraryOrder<T>(items: T[], fields: (t: T) => OrderFields): T[] {
  return items
    .map((t, i) => ({ t, i, f: fields(t) }))
    .sort((x, y) => compareLibraryOrder(x.f, y.f) || x.i - y.i)
    .map((x) => x.t);
}
