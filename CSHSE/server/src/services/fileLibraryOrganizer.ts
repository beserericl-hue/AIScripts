/**
 * File Library organisation helpers (Kennesaw, Monica — 2026-12-07).
 *
 *  • Appendix from the delivered FOLDER — coordinators deliver files inside
 *    "APPENDIX XVI HS 3110 …/week 6 scnarios.docx" or "APPENDIX 4/EXTRA FILES/…":
 *    the folder names the appendix even when the file name does not.
 *  • Appendix catalog — every appendix the self-study's answers cite, with the
 *    citing specifications and its course name ("Appendix XVI — HS 3110 …").
 *  • Duplicate detection — "Podcast_Final_Rubric.docx" duplicates the filed
 *    "APPENDIX XVI Podcast_Final_Rubric.docx" (same size, same name once the
 *    appendix prefix / " - Copy" / " (1)" are stripped). Never deletes.
 *  • Folder check — compare a local folder listing (path + size only, the files
 *    are never uploaded for the check) with the library.
 *
 * Pure functions (no DB) so they are unit-testable; the controller wires them.
 */
import {
  appendixFromName,
  numeralToInt,
  appendixCitations,
  appendixCourseName,
  expandAppendixRanges,
  NarrativeTuple,
} from './evidenceStandardSuggester';

export interface AppendixRef {
  appendix: number;
  /** As written ("XVI", "4"). */
  label: string;
  /** Where it was read: the file name, a folder of its delivered path, or a coordinator's "Assign to Appendix". */
  source: 'name' | 'folder' | 'assigned';
  folder?: string;
}

/** Display name of a library row (same precedence the rest of the server uses). */
export function evidenceFileName(ev: any): string {
  return String(ev?.file?.originalName || ev?.file?.filename || ev?.url?.title || ev?.description || '');
}

/**
 * The appendix a file belongs to by its NAME, else by the deepest FOLDER of its
 * delivered path that names one ("APPENDIX XVI …/Unit 2/x.docx" → XVI).
 */
export function appendixFromNameOrPath(name: string, sourcePath?: string | null): AppendixRef | null {
  const byName = appendixFromName(name || '');
  if (byName) return { appendix: byName.appendix, label: byName.label, source: 'name' };
  const segs = String(sourcePath || '').split(/[\\/]+/).filter(Boolean);
  segs.pop(); // the file itself
  for (let i = segs.length - 1; i >= 0; i--) {
    // A folder has no extension — don't let "Appendix 4.2" lose its tail.
    const hit = appendixFromName(`${segs[i]}.dir`);
    if (hit) return { appendix: hit.appendix, label: hit.label, source: 'folder', folder: segs[i] };
  }
  return null;
}

/**
 * A file NAMED for one appendix but delivered in another appendix's folder
 * ("APPENDIX XII Policy debate.docx" in "APPENDIX XVII HS 3200 Assignments/")
 * → both numbers; null when they agree or either is missing (Kennesaw 2026-12-09).
 */
export function nameFolderMismatch(name: string, sourcePath?: string | null): { name: AppendixRef; folder: AppendixRef } | null {
  const byName = appendixFromNameOrPath(name || '');
  const byFolder = appendixFromNameOrPath('', sourcePath);
  if (!byName || !byFolder || byName.appendix === byFolder.appendix) return null;
  return { name: byName, folder: byFolder };
}

/**
 * The appendix of a library row: a coordinator's explicit "Assign to Appendix"
 * wins, then the file name, then the delivered folder, then an earlier
 * automatic appendix routing.
 */
export function evidenceAppendix(ev: any): AppendixRef | null {
  const route = ev?.metadata?.appendixRoute;
  const routed = route?.appendix ? numeralToInt(String(route.appendix)) : null;
  if (route?.source === 'assigned' && routed) return { appendix: routed, label: String(route.appendix).toUpperCase(), source: 'assigned' };
  const hit = appendixFromNameOrPath(evidenceFileName(ev), ev?.metadata?.sourcePath);
  if (hit) return hit;
  if (routed) return { appendix: routed, label: String(route.appendix).toUpperCase(), source: 'assigned' };
  return null;
}

export interface SpecRef { standardCode: string; specCode?: string }

/**
 * The EXTRA specifications a coordinator filed a file under ("Assign to
 * Standard" with several choices) — stored on metadata.linkedSpecs; the
 * file's own standardCode/specCode stays the first choice.
 */
export function linkedSpecsOf(ev: any): SpecRef[] {
  const raw = ev?.metadata?.linkedSpecs;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r: any) => r && r.standardCode)
    .map((r: any) => ({ standardCode: String(r.standardCode), specCode: r.specCode ? String(r.specCode) : undefined }));
}

/** "11.a", or "11" for the whole standard / "introduction". */
export function specKey(standardCode: string, specCode?: string | null): string {
  return specCode ? `${standardCode}.${specCode}` : String(standardCode);
}

/**
 * The answers a file's appendix links it to NOW: the stored list (set when it
 * was filed) minus any answer that no longer cites the appendix. The stored
 * list goes stale when an answer's text changes — Kennesaw 10.b kept listing
 * Standard 11's appendices after the misplaced reminders were removed.
 * `live` undefined (appendix not in the live catalog) keeps the stored list.
 */
export function effectiveAppendixLinks(stored: unknown, live: string[] | undefined): string[] {
  const list = Array.isArray(stored) ? stored.map(String) : [];
  if (!live) return list;
  const ok = new Set(live);
  return list.filter((k) => ok.has(k));
}

export interface FilePlacements {
  /** Where the file is filed ("11.a" / "11" / "introduction"), or null. */
  filedUnder: string | null;
  /** Every OTHER answer it shows under: extra Standards + its appendix's citing answers. */
  linkedTo: string[];
}

/** Where a library file appears — what a delete would remove it from. */
export function filePlacements(ev: any, liveCitedIn?: string[]): FilePlacements {
  const filedUnder = ev?.standardCode ? specKey(String(ev.standardCode), ev.specCode) : null;
  const seen = new Set<string>(filedUnder ? [filedUnder] : []);
  const linkedTo: string[] = [];
  const add = (k: string) => { if (!seen.has(k)) { seen.add(k); linkedTo.push(k); } };
  for (const l of linkedSpecsOf(ev)) add(specKey(l.standardCode, l.specCode));
  if (filedUnder) for (const k of effectiveAppendixLinks(ev?.metadata?.appendixRoute?.citedIn, liveCitedIn)) add(k);
  return { filedUnder, linkedTo: linkedTo.sort(specOrder) };
}

/** Validate + de-duplicate a list of {standardCode, specCode} choices. */
export function normalizeSpecChoices(list: any): SpecRef[] {
  const out: SpecRef[] = [];
  const seen = new Set<string>();
  for (const r of Array.isArray(list) ? list : []) {
    const std = String(r?.standardCode ?? r?.std ?? '').trim().toLowerCase();
    const spec = String(r?.specCode ?? r?.spec ?? '').trim().toLowerCase();
    const okStd = std === 'introduction' || (/^\d{1,2}$/.test(std) && Number(std) >= 1 && Number(std) <= 30);
    if (!okStd) continue;
    if (spec && (std === 'introduction' || !/^[a-z]{1,2}$/.test(spec))) continue;
    const k = `${std}.${spec}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ standardCode: std, specCode: spec || undefined });
  }
  return out;
}

// ------------------------------------------------------------------ catalog

export interface AppendixCatalogEntry {
  appendix: number;
  label: string;
  /** "Appendix XVI — HS 3110 Human Services Delivery" */
  title: string;
  course?: string;
  /** "11.a", "13.a", … (numeric standard order). */
  citedIn: string[];
  /** Numbered items the answers list after the appendix ("1 Syllabi Links", "11 2026 Transfer Data"). */
  itemTitles?: Record<number, string>;
  /** Per citing answer: the item numbers it names, or 'all' when it cites the appendix without items. */
  answerItems?: Record<string, number[] | 'all'>;
}

// Where an appendix's item list ends: the next "See", another appendix, a "4.a.2" heading.
const ITEM_LIST_STOP = /\bsee\b|\bappendix\b|\b\d{1,2}\.[a-z]\.\d/i;
// A number after these words is part of a name ("Standard 4", "Week 3"), not an item number.
const NOT_ITEM_BEFORE = /\b(?:standard|standards|hs|course|week|module|chapter|unit|part|section|page|level|grade|step|phase|version|no|number|of|and|or|to)\s*$/i;

/**
 * The numbered items a citation lists right after "Appendix IV":
 *   "See Appendix IV Standard 4 Program Evaluation 1 Syllabi Links See Appendix XI …" → [{1,"Syllabi Links"}]
 *   "… Appendix IV Program Evaluation , 11 2026 Transfer Data Transfer RetGrad For …" → [{11,"2026 Transfer Data …"}]
 * Item numbers must increase; an empty list means the whole appendix is cited.
 */
export function citedAppendixItems(after: string): Array<{ n: number; title: string }> {
  let w = after.slice(0, 600);
  const stop = w.search(ITEM_LIST_STOP);
  if (stop >= 0) w = w.slice(0, stop);
  const starts: Array<{ n: number; at: number; end: number }> = [];
  let prev = 0;
  for (const m of w.matchAll(/(^|[\s,;:(])(\d{1,2})\s+(?=[A-Za-z0-9])/g)) {
    const n = Number(m[2]);
    const at = (m.index || 0) + m[1].length;
    if (n <= prev || n > 60) continue;
    if (NOT_ITEM_BEFORE.test(w.slice(0, at))) continue;
    starts.push({ n, at, end: at + m[2].length });
    prev = n;
  }
  return starts.map((s, i) => ({
    n: s.n,
    title: w.slice(s.end, i + 1 < starts.length ? starts[i + 1].at : undefined).replace(/\s+/g, ' ').trim(),
  }));
}

const ITEM_STOPWORDS = new Set(['the', 'and', 'for', 'of', 'a', 'an', 'to', 'in', 'appendix', 'copy', 'final', 'docx', 'pdf', 'xlsx']);
function itemTokens(s: string): string[] {
  return String(s || '').toLowerCase().replace(/[_\-.]+/g, ' ').split(/[^a-z0-9]+/).filter((t) => t.length >= 2 && !ITEM_STOPWORDS.has(t));
}

/**
 * Which numbered item of its appendix a file is: a leading item number
 * ("APPENDIX IV 11 Transfer.xlsx", "11_Transfer.xlsx") or a name that matches
 * one item's title ("2026 TRANSFER DATA.xlsx" ↔ "11 2026 Transfer Data").
 * null when it can't tell — the file then follows the whole appendix.
 */
export function fileAppendixItem(name: string, itemTitles: Record<number, string> | undefined): number | null {
  if (!itemTitles || !Object.keys(itemTitles).length) return null;
  const raw = (String(name || '').split(/[\\/]/).pop() || '').replace(/\.[a-z0-9]{1,5}$/i, '');
  const base = raw.replace(/^\s*appendix\s+(?:[ivxlc]+|\d{1,2})(?![a-z0-9])[\s._-]*/i, '');
  const lead = base.match(/^(\d{1,2})(?:[\s._)-]+)(?=\D)/);
  if (lead && itemTitles[Number(lead[1])] !== undefined) return Number(lead[1]);
  // "APPENDIX IV 9 Alumni Survey.pdf" is item 9 even when no answer names item 9
  // (then only answers citing the WHOLE appendix show it) — Kennesaw 2026-12-09:
  // all 39 Appendix IV files showed under every "… IV … 1 Syllabi Links" answer.
  const numbered = raw !== base ? base.match(/^(\d{1,2})[\s._)-]+\S/) : null; // "APPENDIX IV 10 2026 GPA…" → 10
  if (numbered && Number(numbered[1]) >= 1 && Number(numbered[1]) <= 60) return Number(numbered[1]);
  const words = [...new Set(itemTokens(base))];
  if (words.length < 2) return null;
  let best: { n: number; hit: number } | null = null;
  let tie = false;
  for (const [k, title] of Object.entries(itemTitles)) {
    const t = new Set(itemTokens(title));
    const hit = words.filter((w) => t.has(w)).length;
    if (!best || hit > best.hit) { best = { n: Number(k), hit }; tie = false; }
    else if (hit === best.hit) tie = true;
  }
  if (!best || tie || best.hit < 2 || best.hit / words.length < 0.6) return null;
  return best.n;
}

/**
 * The answers that cite THIS file: when answers name numbered items
 * ("Appendix IV … 1 Syllabi Links") and the file is one item (11 Transfer
 * Data), only answers naming item 11 — or citing the whole appendix — count.
 * Kennesaw (Monica 2026-12-09): Transfer Data showed under every answer that
 * cited "Appendix IV … 1 Syllabi Links". Unknown item → whole appendix list.
 */
export function fileCitedIn(cat: AppendixCatalogEntry | undefined, fileName: string): string[] | undefined {
  if (!cat) return undefined;
  const item = fileAppendixItem(fileName, cat.itemTitles);
  if (item === null || !cat.answerItems) return cat.citedIn;
  return cat.citedIn.filter((k) => {
    const a = cat.answerItems![k];
    return !a || a === 'all' || a.includes(item);
  });
}

/**
 * The appendix link a FILED file should carry when it has none yet: its name
 * or delivered folder names an appendix the self-study cites, so it belongs
 * to every answer citing that appendix (or its numbered item), like a file the
 * importer routed. Kennesaw (Monica 2026-12-09): 218 files named
 * "APPENDIX XI …" / "APPENDIX XVIII …" were filed under one answer only, so
 * 12.d showed 6 of the 8 appendix folders its answer cites.
 * null when the file already has a link, isn't filed, its name and folder
 * disagree ("APPENDIX XII …" inside the APPENDIX XVII folder — ambiguous), or
 * no answer cites its appendix.
 */
export function backfillAppendixRoute(
  ev: any,
  byNumber: Map<number, AppendixCatalogEntry>,
  now: Date = new Date()
): Record<string, any> | null {
  if (!ev?.standardCode || ev?.metadata?.appendixRoute?.appendix) return null;
  const name = evidenceFileName(ev);
  if (nameFolderMismatch(name, ev?.metadata?.sourcePath)) return null;
  const ap = appendixFromNameOrPath(name, ev?.metadata?.sourcePath);
  if (!ap) return null;
  const cat = byNumber.get(ap.appendix);
  if (!cat) return null;
  return {
    appendix: cat.label,
    standardCode: String(ev.standardCode),
    ...(ev.specCode ? { specCode: String(ev.specCode) } : {}),
    citedIn: fileCitedIn(cat, name) || cat.citedIn,
    ...(cat.course ? { course: cat.course } : {}),
    source: ap.source,
    ...(ap.folder ? { folder: ap.folder } : {}),
    backfilled: true,
    at: now,
  };
}

function specOrder(a: string, b: string): number {
  const [sa, pa = ''] = a.split('.');
  const [sb, pb = ''] = b.split('.');
  return (Number(sa) || 99) - (Number(sb) || 99) || pa.localeCompare(pb);
}

/** Every appendix the self-study's answers cite, in appendix order. */
export function appendixCatalog(narratives: NarrativeTuple[]): AppendixCatalogEntry[] {
  const cites = appendixCitations(narratives);
  // The label as the self-study writes it (roman or arabic), majority vote.
  const labelVotes = new Map<number, Map<string, number>>();
  for (const n of narratives) {
    for (const m of (n.content || '').matchAll(/\bappendix\s+([ivxlc]+|\d{1,2})(?![a-z0-9])/gi)) {
      const a = numeralToInt(m[1]);
      if (!a || a > 30) continue;
      const per = labelVotes.get(a) || new Map<string, number>();
      const l = m[1].toUpperCase();
      per.set(l, (per.get(l) || 0) + 1);
      labelVotes.set(a, per);
    }
  }
  // Numbered items each answer names after the appendix.
  const answerItems = new Map<number, Map<string, Set<number> | 'all'>>();
  const titleVotes = new Map<number, Map<number, Map<string, number>>>();
  for (const n of narratives) {
    if (!n.specCode) continue;
    const key = `${n.standardCode}.${n.specCode}`;
    const text = expandAppendixRanges(n.content || '');
    for (const m of text.matchAll(/\bappendix\s+([ivxlc]+|\d{1,2})(?![a-z0-9])/gi)) {
      const a = numeralToInt(m[1]);
      if (!a || a > 30) continue;
      const after = text.slice((m.index || 0) + m[0].length);
      // The importer's own "📎 See Appendix IV …\n(Reminder: import this appendix …)" line
      // repeats a citation without its items — not the coordinator's citation.
      if (/^[^\n(]{0,160}\n?\s*\(reminder:/i.test(after)) continue;
      const items = citedAppendixItems(after);
      const per = answerItems.get(a) || new Map<string, Set<number> | 'all'>();
      const cur = per.get(key);
      if (!items.length) per.set(key, 'all');
      else if (cur !== 'all') {
        const s = cur || new Set<number>();
        for (const it of items) {
          s.add(it.n);
          const tv = titleVotes.get(a) || new Map<number, Map<string, number>>();
          const v = tv.get(it.n) || new Map<string, number>();
          if (it.title) v.set(it.title, (v.get(it.title) || 0) + 1);
          tv.set(it.n, v);
          titleVotes.set(a, tv);
        }
        per.set(key, s);
      }
      answerItems.set(a, per);
    }
  }
  const out: AppendixCatalogEntry[] = [];
  for (const [appendix, list] of cites) {
    const votes = labelVotes.get(appendix);
    const label = votes ? [...votes.entries()].sort((x, y) => y[1] - x[1])[0][0] : String(appendix);
    const course = appendixCourseName(narratives, appendix);
    const citedIn = [...new Set(list.map((c) => `${c.std}.${c.spec}`))].sort(specOrder);
    const entry: AppendixCatalogEntry = { appendix, label, title: `Appendix ${label}${course ? ` — ${course}` : ''}`, course, citedIn };
    const tv = titleVotes.get(appendix);
    if (tv && tv.size) {
      entry.itemTitles = {};
      for (const [n, v] of tv) entry.itemTitles[n] = [...v.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] || '';
      entry.answerItems = {};
      for (const [k, s] of answerItems.get(appendix) || []) entry.answerItems[k] = s === 'all' ? 'all' : [...s].sort((x, y) => x - y);
    }
    out.push(entry);
  }
  return out.sort((a, b) => a.appendix - b.appendix);
}

// ---------------------------------------------------------------- duplicates

/**
 * Name used to recognise the same file under another name: extension kept,
 * leading "APPENDIX <n> [item]" stripped, " - Copy" / " (1)" / " copy 2"
 * suffixes stripped, case / spaces / punctuation ignored.
 *   "APPENDIX XVI Podcast_Final_Rubric.docx" → "podcastfinalrubric.docx"
 *   "Podcast Final Rubric (1).docx"          → "podcastfinalrubric.docx"
 */
export function normalizedLibraryName(name: string): string {
  const raw = String(name || '').split(/[\\/]/).pop() || '';
  const dot = raw.lastIndexOf('.');
  const ext = dot > 0 && raw.length - dot <= 6 ? raw.slice(dot + 1).toLowerCase() : '';
  let base = (ext ? raw.slice(0, dot) : raw).replace(/_+/g, ' ').trim();
  base = base.replace(/^(?:appendix|appx|app\.)\s*[-.#:]?\s*(?:[ivxlc]+|\d{1,2}[a-z]?)(?![a-z0-9])[\s.\-:#]*(?:\d{1,2}[\s.\-:]+(?=\S))?/i, '');
  for (let guard = 0; guard < 4; guard++) {
    const before = base;
    base = base
      .replace(/\s*-\s*copy(?:\s*\(\d+\))?\s*$/i, '')
      .replace(/\s+copy(?:\s*\d+)?\s*$/i, '')
      .replace(/\s*\(\d+\)\s*$/, '')
      .trim();
    if (base === before) break;
  }
  const key = base.toLowerCase().replace(/[^a-z0-9]+/g, '');
  return ext ? `${key}.${ext}` : key;
}

export interface LibraryFileLite {
  id: string;
  name: string;
  size: number;
  s3Key?: string;
  contentHash?: string;
  standardCode?: string;
  specCode?: string;
  sourcePath?: string;
  createdAt?: Date | string;
}

export interface DuplicateInfo {
  id: string;
  name: string;
  standardCode?: string;
  specCode?: string;
}

/** Library row → LibraryFileLite (files only — links have no bytes to compare). */
export function toLibraryFileLite(ev: any): LibraryFileLite | null {
  if (!ev || ev.evidenceType === 'url' || !ev.file) return null;
  return {
    id: String(ev._id),
    name: evidenceFileName(ev),
    size: Number(ev.file?.size || 0),
    s3Key: ev.file?.s3Key || undefined,
    contentHash: ev.file?.contentHash || ev.file?.sha256 || ev.file?.etag || undefined,
    standardCode: ev.standardCode || undefined,
    specCode: ev.specCode || undefined,
    sourcePath: ev.metadata?.sourcePath || undefined,
    createdAt: ev.createdAt,
  };
}

/**
 * Files that duplicate another library file → the file they duplicate. Same
 * size + same normalised name (or the same content hash). Rows sharing one
 * stored object (same s3Key) are the SAME upload linked to several specs, not
 * duplicates. The kept "original" is the filed one, else the oldest.
 */
export function findDuplicates(files: LibraryFileLite[]): Map<string, DuplicateInfo> {
  const groups = new Map<string, LibraryFileLite[]>();
  const add = (k: string, f: LibraryFileLite) => {
    const g = groups.get(k) || [];
    if (!g.includes(f)) g.push(f);
    groups.set(k, g);
  };
  for (const f of files) {
    if (f.size > 0) {
      const key = normalizedLibraryName(f.name);
      if (key && key !== '.') add(`n|${f.size}|${key}`, f);
    }
    if (f.contentHash) add(`h|${f.contentHash}`, f);
  }
  const rank = (f: LibraryFileLite) => [
    f.standardCode ? 0 : 1,
    appendixFromName(f.name) ? 0 : 1, // the appendix-prefixed name is the coordinator's filed copy
    nameFolderMismatch(f.name, f.sourcePath) ? 1 : 0, // "APPENDIX XII …" in the XVII folder is the mislabelled copy
    f.createdAt ? new Date(f.createdAt).getTime() : Number.MAX_SAFE_INTEGER,
  ];
  const out = new Map<string, DuplicateInfo>();
  const place = (f: LibraryFileLite) => `${f.standardCode || ''}.${f.specCode || ''}`;
  const info = (k: LibraryFileLite): DuplicateInfo => ({ id: k.id, name: k.name, standardCode: k.standardCode, specCode: k.specCode });
  for (const g of groups.values()) {
    if (g.length < 2) continue;
    const sorted = [...g].sort((a, b) => {
      const ra = rank(a), rb = rank(b);
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
      return a.id.localeCompare(b.id);
    });
    const keep = sorted[0];
    sorted.slice(1).forEach((f, i) => {
      if (out.has(f.id)) return;
      if (f.s3Key && keep.s3Key && f.s3Key === keep.s3Key) {
        // The same stored file with a record per answer is NOT a duplicate (one
        // record per answer is how a file serves several answers). A second
        // record under the SAME answer — or an unfiled one — is (Kennesaw:
        // "APPENDIX IV 1 SYLLABI LINKS.docx" twice under 4.a).
        const twin = sorted.slice(0, i + 1).find((o) => !out.has(o.id) && o.s3Key === f.s3Key && (place(o) === place(f) || (!f.standardCode && o.standardCode)));
        if (twin) out.set(f.id, info(twin));
        return;
      }
      if (out.has(keep.id)) return;
      out.set(f.id, info(keep));
    });
  }
  return out;
}

// --------------------------------------------------------------- folder check

export interface LocalFileEntry { path: string; size: number }
export interface ReplacedInfo extends DuplicateInfo {
  size: number;
  /** The library file that replaced it ("upload a new version"). */
  current?: DuplicateInfo & { size: number };
  /** True when the current copy has the same size — an identical re-upload, nothing lost. */
  identical: boolean;
}
export interface FolderCheckResult {
  present: Array<LocalFileEntry & { match: DuplicateInfo }>;
  /** Not in the library at all — safe to upload. */
  missing: LocalFileEntry[];
  /** A library file has this name but a different size — a different version. Never re-uploaded automatically. */
  changed: Array<LocalFileEntry & { library: DuplicateInfo & { size: number } }>;
  /** The same file (name + size) appears more than once in the folder. */
  folderDuplicates: Array<{ name: string; size: number; paths: string[] }>;
  /** Library files that duplicate another library file. */
  libraryDuplicates: Array<DuplicateInfo & { duplicateOf: DuplicateInfo }>;
  /** Library files replaced by a newer upload of the same name (hidden from the library). */
  replaced: ReplacedInfo[];
  notInFolder: Array<DuplicateInfo & { size: number; sourcePath?: string }>;
  /** Every folder file is in the library, and no duplicates / changed / lost replacements. */
  allGood: boolean;
}

/**
 * Compare a local folder (the root the coordinator delivered, subfolders
 * included) with the library: what is in, what is missing, what differs
 * (same name, different size), duplicates on either side, and files a later
 * upload replaced. A local file is "already in the library" when a library
 * file has the same size and the same normalised name (an "APPENDIX XVI "
 * prefix or " (1)" suffix doesn't matter). Rows sharing one stored object
 * count once.
 */
export function compareFolderWithLibrary(
  local: LocalFileEntry[],
  library: LibraryFileLite[],
  superseded: LibraryFileLite[] = []
): FolderCheckResult {
  // One entry per stored object (per-spec link copies share the s3Key).
  const seenKey = new Set<string>();
  const lib = library.filter((f) => {
    const k = f.s3Key || `id:${f.id}`;
    if (seenKey.has(k)) return false;
    seenKey.add(k);
    return true;
  });
  const byNameSize = new Map<string, LibraryFileLite[]>();
  const byName = new Map<string, LibraryFileLite[]>();
  for (const f of lib) {
    const n = normalizedLibraryName(f.name);
    const k = `${f.size}|${n}`;
    byNameSize.set(k, [...(byNameSize.get(k) || []), f]);
    byName.set(n, [...(byName.get(n) || []), f]);
  }
  const used = new Set<string>();
  const info = (f: LibraryFileLite): DuplicateInfo => ({ id: f.id, name: f.name, standardCode: f.standardCode, specCode: f.specCode });
  const out: FolderCheckResult = { present: [], missing: [], changed: [], folderDuplicates: [], libraryDuplicates: [], replaced: [], notInFolder: [], allGood: false };
  const inFolder = new Map<string, { name: string; size: number; paths: string[] }>();
  for (const e of local) {
    const name = String(e.path || '').split(/[\\/]/).pop() || '';
    const n = normalizedLibraryName(name);
    const size = Number(e.size) || 0;
    const fk = `${size}|${n}`;
    const g = inFolder.get(fk) || { name, size, paths: [] };
    g.paths.push(e.path);
    inFolder.set(fk, g);
    const cands = byNameSize.get(fk) || [];
    // Prefer a library file delivered from the same relative path.
    const tail = String(e.path || '').replace(/\\/g, '/').toLowerCase();
    const hit = cands.find((f) => f.sourcePath && tail.endsWith(String(f.sourcePath).toLowerCase())) || cands.find((f) => !used.has(f.id)) || cands[0];
    if (hit) {
      used.add(hit.id);
      out.present.push({ path: e.path, size, match: info(hit) });
      continue;
    }
    const other = (byName.get(n) || []).find((f) => !used.has(f.id)) || (byName.get(n) || [])[0];
    if (other) {
      used.add(other.id);
      out.changed.push({ path: e.path, size, library: { ...info(other), size: other.size } });
    } else {
      out.missing.push({ path: e.path, size });
    }
  }
  out.folderDuplicates = [...inFolder.values()].filter((g) => g.paths.length > 1);
  const dups = findDuplicates(lib);
  const byId = new Map(lib.map((f) => [f.id, f]));
  for (const [id, of] of dups) {
    const f = byId.get(id);
    if (f) out.libraryDuplicates.push({ ...info(f), duplicateOf: of });
  }
  for (const old of superseded) {
    const n = normalizedLibraryName(old.name);
    const cur = (byName.get(n) || []).find((f) => (f.standardCode || '') === (old.standardCode || '') && (f.specCode || '') === (old.specCode || '')) || (byName.get(n) || [])[0];
    out.replaced.push({
      ...info(old),
      size: old.size,
      ...(cur ? { current: { ...info(cur), size: cur.size } } : {}),
      identical: !!cur && cur.size === old.size,
    });
  }
  for (const f of lib) {
    if (!used.has(f.id)) out.notInFolder.push({ ...info(f), size: f.size, sourcePath: f.sourcePath });
  }
  out.allGood =
    local.length > 0 &&
    !out.missing.length &&
    !out.changed.length &&
    !out.folderDuplicates.length &&
    !out.libraryDuplicates.length &&
    !out.replaced.some((r) => !r.identical);
  return out;
}

// ------------------------------------------------------------- appendix map

export interface AppendixMapRow {
  appendix: string;
  appendixTitle: string;
  file: string;
  folder: string;
  filedUnder: string;
  status: string;
  appendixCitedIn: string;
  note: string;
}

/**
 * The whole library as one list, in appendix order (Kennesaw, Monica
 * 2026-12-08: "a complete list of the papers … that should align with
 * Appendix vs. Standards"). One row per file, plus one row for every appendix
 * the self-study cites that has NO file in the library, so a gap shows.
 */
export function appendixMapRows(
  evs: any[],
  catalog: AppendixCatalogEntry[],
  dups: Map<string, DuplicateInfo>,
  isExcluded: (ev: any) => boolean
): AppendixMapRow[] {
  const byNum = new Map(catalog.map((c) => [c.appendix, c]));
  const byId = new Map(evs.map((e) => [String(e._id), e]));
  const byObject = new Map<string, any[]>();
  for (const e of evs) if (e?.file?.s3Key) byObject.set(e.file.s3Key, [...(byObject.get(e.file.s3Key) || []), e]);
  const spec = (s?: string, p?: string) => (s ? `${s}${p ? '.' + p : ''}` : '');
  const rows: Array<AppendixMapRow & { n: number }> = [];
  const seen = new Set<number>();
  for (const ev of evs) {
    const id = String(ev._id);
    const parent = ev?.metadata?.appendixParentId ? byId.get(String(ev.metadata.appendixParentId)) : undefined;
    const ap = evidenceAppendix(ev) || (parent ? evidenceAppendix(parent) : null);
    const cat = ap ? byNum.get(ap.appendix) : undefined;
    if (ap) seen.add(ap.appendix);
    const filed = [spec(ev.standardCode, ev.specCode), ...linkedSpecsOf(ev).map((x) => spec(x.standardCode, x.specCode))].filter(Boolean);
    const parentFiled = parent ? spec(parent.standardCode, parent.specCode) : '';
    const dup = dups.get(id);
    let status: string;
    if (isExcluded(ev)) status = 'Not part of the self-study (curriculum matrix)';
    else if (dup) status = 'Duplicate copy';
    else if (filed.length) status = 'Filed';
    else if (parent) status = 'Filed with its appendix file';
    else status = 'Not filed yet';
    const notes: string[] = [];
    if (dup) notes.push(`Same file as "${dup.name}"${dup.standardCode ? ` (filed under ${spec(dup.standardCode, dup.specCode)})` : ''}`);
    if (parent) notes.push(`Linked to "${evidenceFileName(parent)}"${parentFiled ? ` (${parentFiled})` : ''}`);
    const key = ev?.file?.s3Key;
    if (!dup && key) {
      const others = [...new Set((byObject.get(key) || []).filter((o) => String(o._id) !== id && !dups.has(String(o._id))).map((o) => spec(o.standardCode, o.specCode)).filter((k) => k && !filed.includes(k)))];
      if (others.length) notes.push(`The same file is also filed under ${others.join(', ')} (one copy per answer — not a duplicate)`);
    }
    if (ev.evidenceType === 'url') notes.push(`Link: ${ev.url?.url || ''}`);
    const path = String(ev?.metadata?.sourcePath || '');
    rows.push({
      n: ap ? ap.appendix : 999,
      appendix: ap ? `Appendix ${cat?.label || ap.label}` : '',
      appendixTitle: cat?.title || (ap ? `Appendix ${ap.label}` : ''),
      file: evidenceFileName(ev),
      folder: path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '',
      filedUnder: filed.join(', ') || (parent ? parentFiled : ''),
      status,
      appendixCitedIn: (fileCitedIn(cat, evidenceFileName(ev)) || []).join(', '),
      note: notes.join('; '),
    });
  }
  for (const c of catalog) {
    if (seen.has(c.appendix)) continue;
    rows.push({ n: c.appendix, appendix: `Appendix ${c.label}`, appendixTitle: c.title, file: '', folder: '', filedUnder: '', status: 'No file in the library', appendixCitedIn: c.citedIn.join(', '), note: 'Your self-study cites this appendix, but no file for it was found' });
  }
  rows.sort((a, b) => a.n - b.n || a.file.localeCompare(b.file, undefined, { numeric: true, sensitivity: 'base' }));
  return rows.map(({ n: _n, ...r }) => r);
}

const CSV_HEAD: Array<[keyof AppendixMapRow, string]> = [
  ['appendix', 'Appendix'], ['appendixTitle', 'Appendix title'], ['file', 'File'], ['folder', 'Folder'],
  ['filedUnder', 'Filed under'], ['status', 'Status'], ['appendixCitedIn', 'Answers that cite this appendix'], ['note', 'Note'],
];

/** CSV with a BOM so Excel opens accents/dashes correctly; cells starting with = + - @ are kept as text. */
export function appendixMapCsv(rows: AppendixMapRow[]): string {
  const cell = (v: string) => {
    let s = String(v ?? '');
    if (/^[=+\-@]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [CSV_HEAD.map(([, h]) => cell(h)).join(',')];
  for (const r of rows) lines.push(CSV_HEAD.map(([k]) => cell(r[k])).join(','));
  return '﻿' + lines.join('\r\n') + '\r\n';
}

export interface IntroductionAppendices {
  /** Appendices the program introduction cites, in appendix order. */
  appendices: Array<{ appendix: number; label: string; title: string }>;
  /** Library files of those appendices (numbered items the introduction names, when it names items). */
  files: Array<{ id: string; appendix: number }>;
}

/**
 * The appendices the program INTRODUCTION cites ("See Appendix I Required
 * Introductory Material … 1 Kennesaw Campus Map 2 Marietta Campus Map") and the
 * library files that belong to them. Kennesaw (Dec 10): the File Library had no
 * way to see the files the introduction cites. When the introduction names
 * numbered items, only those items' files count (like a standard's answer).
 */
export function introductionAppendices(
  introText: string,
  evs: any[],
  catalog: AppendixCatalogEntry[],
  skip: (ev: any) => boolean = () => false
): IntroductionAppendices {
  const intro = appendixCatalog([{ standardCode: 'introduction', specCode: 'intro', content: introText || '' } as NarrativeTuple]);
  if (!intro.length) return { appendices: [], files: [] };
  const byNumber = new Map(intro.map((c) => [c.appendix, c]));
  const main = new Map(catalog.map((c) => [c.appendix, c]));
  const files: IntroductionAppendices['files'] = [];
  for (const ev of evs) {
    if (skip(ev)) continue;
    const ap = evidenceAppendix(ev);
    const cat = ap ? byNumber.get(ap.appendix) : undefined;
    if (!ap || !cat) continue;
    if ((fileCitedIn(cat, evidenceFileName(ev)) || []).length) files.push({ id: String(ev._id), appendix: ap.appendix });
  }
  return {
    appendices: intro.map((c) => ({ appendix: c.appendix, label: c.label, title: main.get(c.appendix)?.title || c.title })),
    files,
  };
}
