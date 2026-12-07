/**
 * Real-document Compare audit (Kennesaw, 2026-12-07). Runs ONLY when
 * KSU_FIXTURE_DIR points at a local folder holding review.json (GET /review)
 * and src-<importId>.html (GET /imports/:id/content) — institution data is
 * never committed. For every item Compare & edit walks (same order, same
 * inputs as ReviewStep), it locates the item in the source document and
 * measures how much of the item's own text the highlight covers (recall) and
 * how much of the highlight is the item's text (precision).
 *
 *   KSU_FIXTURE_DIR=… npx vitest run sourceLocate.realdoc
 */
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { hideImportReminders, leafBlocks, locateInSource } from './sourceLocate';

const DIR = process.env.KSU_FIXTURE_DIR || '';
const run = DIR && fs.existsSync(path.join(DIR, 'review.json')) ? describe : describe.skip;

const words = (s: string) => (s || '').toLowerCase().replace(/[’‘]/g, "'").match(/[a-z0-9]+/g) || [];
const shingles = (w: string[], n = 4) => {
  const out = new Set<string>();
  for (let i = 0; i + n <= w.length; i += 1) out.add(w.slice(i, i + n).join(' '));
  return out;
};

run('Compare & edit — every Kennesaw item highlights its own text', () => {
  it('locates all items', () => {
    const rv = JSON.parse(fs.readFileSync(path.join(DIR, 'review.json'), 'utf8')).aiReviewState;
    const items: Array<{ sectionId: string; label: string; snippet: string; standard: string | null; importId: string }> = [];
    const intro = rv.introductions || {};
    const push = (it: any, label: string, standard: string | null) =>
      items.push({ sectionId: it.sectionId, label, snippet: it.snippet || '', standard, importId: it.sourceImportId || '' });
    for (const it of intro.document?.items || []) push(it, `Introduction · ${(it.heading || '').slice(0, 40)}`, intro.document?.standardCode ?? null);
    const keys = Object.keys(rv.buckets).sort((a, b) => {
      const [sa, pa] = a.split('.');
      const [sb, pb] = b.split('.');
      return Number(sa) - Number(sb) || String(pa).localeCompare(String(pb));
    });
    let last = '';
    for (const k of keys) {
      const std = k.split('.')[0];
      if (std !== last) {
        const ib = intro[`standard-${std}`];
        for (const it of ib?.items || []) push(it, `Standard ${std} introduction`, ib?.standardCode ? String(ib.standardCode) : null);
        last = std;
      }
      const b = rv.buckets[k];
      for (const it of b.narratives || []) push(it, `${k} · ${(it.heading || '').slice(0, 40)}`, b.standardCode ? String(b.standardCode) : null);
    }
    const html: Record<string, string> = {};
    for (const f of fs.readdirSync(DIR)) if (/^src-.*\.html$/.test(f)) html[f.slice(4, -5)] = fs.readFileSync(path.join(DIR, f), 'utf8');
    const fallbackId = Object.keys(html)[0];

    const rows: any[] = [];
    const roots: Record<string, HTMLElement> = {};
    const docSh: Record<string, Set<string>> = {};
    for (const [n, it] of items.entries()) {
      const id = html[it.importId] ? it.importId : fallbackId;
      if (!roots[id]) {
        const r = document.createElement('div');
        r.innerHTML = html[id];
        document.body.appendChild(r);
        hideImportReminders(r);
        roots[id] = r;
        docSh[id] = new Set<string>();
        for (const b of leafBlocks(r)) shingles(words(b.textContent || '')).forEach((x) => docSh[id].add(x));
      }
      const res = locateInSource(roots[id], { sectionId: it.sectionId, text: it.snippet, standard: it.standard });
      const hl = res.blocks.map((b) => b.textContent || '').join('\n');
      const L = shingles(words(it.snippet));
      const H = new Set<string>();
      const HEAD = /^(standard \d|specifications? for standard|\d{1,2} ?[a-z]\b)/i;
      for (const b of res.blocks) for (const lb of (b.querySelector('p,li,td,th,div,h1,h2,h3,h4') ? leafBlocks(b) : [b])) {
        const bs = shingles(words(lb.textContent || ''));
        let own = 0;
        bs.forEach((x) => { if (L.has(x)) own += 1; });
        // The heading line kept in view above the text isn't the item's text.
        if (b === res.blocks[0] && res.blocks.length > 1 && HEAD.test((lb.textContent || '').trim().replace(/[^a-z0-9 ]/gi, ' ').trim()) && own < bs.size / 2) continue;
        bs.forEach((x) => H.add(x));
      }
      let inter = 0;
      let avail = 0;
      L.forEach((s) => { if (H.has(s)) inter += 1; if (docSh[id].has(s)) avail += 1; });
      rows.push({
        start: res.blocks[0] || null,
        n: n + 1,
        label: it.label,
        how: res.how,
        // recall of the text that exists in the source at all (edited text can't be highlighted)
        recall: avail ? inter / avail : 1,
        inSource: L.size ? avail / L.size : 1,
        kind: res.kind,
        precision: H.size ? inter / H.size : 0,
        words: words(it.snippet).length,
        hlWords: words(hl).length,
      });
    }
    const bad = rows.filter((r) => r.recall < 0.9 || r.precision < 0.75);
    // Two different items must never open on the same spot (12.b.1 vs 12.b.2).
    const byStart = new Map<any, string[]>();
    for (const r of rows) if (r.start) byStart.set(r.start, [...(byStart.get(r.start) || []), r.label]);
    const shared = [...byStart.values()].filter((l) => l.length > 1);
    // eslint-disable-next-line no-console
    console.log('items sharing a highlight start:', JSON.stringify(shared));
    for (const r of rows) delete r.start;
    const out = process.env.KSU_AUDIT_OUT;
    if (out) fs.writeFileSync(out, JSON.stringify(rows, null, 1));
    // eslint-disable-next-line no-console
    console.log(
      `${rows.length} items, ${bad.length} below recall .90 / precision .75\n` +
        bad.map((r) => `${String(r.n).padStart(3)} ${r.how.padEnd(22)} rec=${r.recall.toFixed(2)} src=${r.inSource.toFixed(2)} ${r.kind.slice(0, 5)} prec=${r.precision.toFixed(2)} w=${r.words}/${r.hlWords} | ${r.label}`).join('\n')
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(shared).toEqual([]);
    if (process.env.KSU_STRICT) expect(bad.map((r) => r.label)).toEqual([]);
  }, 600_000);
});
