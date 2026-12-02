/**
 * Linked pages — read the web pages a supporting-evidence file POINTS TO.
 *
 * Coordinators often deliver a "links" document instead of the documents
 * themselves (Kennesaw 2026-12-02: "APPENDIX IV 1 SYLLABI LINKS.docx" lists
 * ~30 Simple Syllabus URLs, one per course section). The evaluator only ever
 * saw the list of URLs, so it reported "no syllabus provided". Here we fetch
 * each linked page, extract its text and keep it as a LINK evidence row
 * ("HS 2100 … syllabus, linked from APPENDIX IV 1 SYLLABI LINKS") so the
 * coverage reviewer and the evaluator read the syllabus itself.
 *
 * Simple Syllabus pages are a JavaScript app (the HTML shell is empty), so for
 * *.simplesyllabus.com/…/doc/<code>/… we read the same public JSON the page
 * itself loads (`/api2/doc-full-page-get?code=<code>`).
 */

const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const FETCH_TIMEOUT_MS = 20_000;
export const MAX_LINKED_TEXT = 60_000;
export const MAX_LINKS_PER_DOCUMENT = 60;

export interface LinkRef {
  url: string;
  /** Human label: the text before the URL on its line, prefixed with the
   *  nearest heading above it ("HS 2100: OVERVIEW OF HUMAN SERVICES — Fall 2026 = HS2100 (01)"). */
  label: string;
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;

function cleanUrl(u: string): string {
  return u.replace(/[.,;:!?)\]]+$/, '');
}

/** Pages that are never course documents (video, social) — not worth fetching. */
export function isSkippableUrl(url: string): boolean {
  return /(youtube\.com|youtu\.be|vimeo\.com|facebook\.com|twitter\.com|x\.com|instagram\.com|tiktok\.com|linkedin\.com)\//i.test(url);
}

/** Every http(s) link in the text with a readable label, de-duplicated. */
export function extractLinkRefs(text: string): LinkRef[] {
  const out: LinkRef[] = [];
  const seen = new Set<string>();
  let heading = '';
  for (const rawLine of (text || '').split(/\r?\n/)) {
    const line = rawLine.replace(/ /g, ' ').trim();
    if (!line) continue;
    const urls = line.match(URL_RE);
    if (!urls) {
      // A short non-link line is the heading for the links under it.
      if (line.length <= 160) heading = line.replace(/[:\s]+$/, '');
      continue;
    }
    const before = line.slice(0, line.search(URL_RE)).replace(/[=:\-–\s]+$/, '').trim();
    for (const u0 of urls) {
      const url = cleanUrl(u0);
      if (seen.has(url)) continue;
      seen.add(url);
      const label = [heading, before].filter(Boolean).join(' — ') || url;
      out.push({ url, label: label.slice(0, 200) });
    }
  }
  return out;
}

/**
 * A document whose PURPOSE is to point at other documents: its name says
 * "link(s)", or links make up a large share of its lines. Only these are
 * followed — an ordinary paper that cites a few web sources is not.
 */
export function isLinkListDocument(name: string, text: string): boolean {
  const refs = extractLinkRefs(text).filter((r) => !isSkippableUrl(r.url));
  if (refs.length < 2) return false;
  if (/\blinks?\b/i.test((name || '').replace(/[_]+/g, ' '))) return true;
  const lines = (text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const linkLines = lines.filter((l) => /https?:\/\//i.test(l));
  return refs.length >= 5 && linkLines.length / Math.max(1, lines.length) >= 0.3;
}

export function htmlToText(html: string): string {
  return (html || '')
    .replace(/<(script|style|noscript|svg|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h\d|\/tr|\/td|\/th)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number(n)))
    .replace(/[ \t ]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

/** "https://kennesaw.simplesyllabus.com/en-US/doc/nb2shyzoe/…" → { host, code } */
export function simpleSyllabusDoc(url: string): { host: string; code: string } | null {
  const m = (url || '').match(/^https?:\/\/([a-z0-9.-]+\.simplesyllabus\.com)\/(?:[^?#]*\/)?doc\/([a-z0-9]+)(?:[/?#]|$)/i);
  return m ? { host: m[1], code: m[2] } : null;
}

/** Text of a Simple Syllabus doc-full-page-get JSON response. */
export function simpleSyllabusText(json: any): { title: string; text: string } {
  const dd = json?.items?.[0]?.doc_data || {};
  const term = typeof dd.term === 'object' && dd.term ? dd.term.name || '' : '';
  const title = [dd.title, dd.sub_title, term].filter(Boolean).join(' · ');
  const comps: any[] = Array.isArray(dd.components) ? [...dd.components] : [];
  comps.sort((a, b) => (a?.sort_order ?? 0) - (b?.sort_order ?? 0));
  const text = comps.map((c) => htmlToText(String(c?.html || ''))).filter(Boolean).join('\n');
  return { title, text };
}

async function fetchWithTimeout(url: string, accept: string): Promise<Response> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    return await fetch(url, { headers: { 'User-Agent': BROWSER_UA, Accept: accept }, redirect: 'follow', signal: ctl.signal });
  } finally {
    clearTimeout(t);
  }
}

/**
 * Fetch one linked page and return its readable text. Never throws: a page we
 * cannot read comes back with `error` set (and is shown as such, not dropped).
 */
export async function fetchLinkedPageText(url: string): Promise<{ title: string; text: string; error?: string }> {
  try {
    const ss = simpleSyllabusDoc(url);
    if (ss) {
      const r = await fetchWithTimeout(`https://${ss.host}/api2/doc-full-page-get?code=${encodeURIComponent(ss.code)}`, 'application/json, text/plain, */*');
      if (!r.ok) return { title: '', text: '', error: `Simple Syllabus returned ${r.status}` };
      const { title, text } = simpleSyllabusText(await r.json());
      if (text.length < 80) return { title, text, error: 'The syllabus page has no public text (it may be private).' };
      return { title, text: text.slice(0, MAX_LINKED_TEXT) };
    }
    const r = await fetchWithTimeout(url, 'text/html,application/xhtml+xml,*/*;q=0.8');
    if (!r.ok) return { title: '', text: '', error: `The page returned ${r.status}` };
    const ct = (r.headers.get('content-type') || '').toLowerCase();
    if (!/text\/html|text\/plain|xhtml/.test(ct)) return { title: '', text: '', error: `Not a web page (${ct.split(';')[0] || 'unknown type'})` };
    const html = await r.text();
    const title = htmlToText((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
    const text = htmlToText(html.replace(/<(nav|footer|header|aside)[\s\S]*?<\/\1>/gi, ' '));
    if (text.length < 80) return { title, text, error: 'No readable text on the page.' };
    return { title, text: text.slice(0, MAX_LINKED_TEXT) };
  } catch (e: any) {
    return { title: '', text: '', error: e?.name === 'AbortError' ? 'The page took too long to answer.' : `Could not open the page (${e?.message || e}).` };
  }
}
