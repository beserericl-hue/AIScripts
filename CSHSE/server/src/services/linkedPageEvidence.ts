/**
 * Follow the links inside a "links" evidence document (e.g. "APPENDIX IV 1
 * SYLLABI LINKS.docx") and keep each linked page as its own LINK evidence row
 * with the page's text — so the coverage reviewer, the evaluator and the
 * library search read the syllabus itself, not just its URL.
 *
 * Idempotent: a page already kept for this document (same href, tagged
 * `linked-from:<id>`) is refreshed in place, never duplicated.
 */
import { SupportingEvidence } from '../models/SupportingEvidence';
import { indexEvidenceFile } from './evidenceIndexer';
import {
  extractLinkRefs,
  fetchLinkedPageText,
  isLinkListDocument,
  isSkippableUrl,
  MAX_LINKS_PER_DOCUMENT,
} from './linkedPages';

export const LINKED_PAGE_TAG = 'linked-page';
export const linkedFromTag = (id: string) => `linked-from:${id}`;

export interface LinkedPagesResult {
  evidenceId: string;
  fileName: string;
  links: number;
  read: number;
  failed: Array<{ url: string; label: string; error: string }>;
  /** Pages new or changed since the last read (queued for library indexing). */
  indexQueued?: number;
}

function sourceText(ev: any): string {
  return String(ev?.metadata?.description || ev?.extractedText || '');
}

export function evidenceName(ev: any): string {
  return String(ev?.file?.originalName || ev?.url?.title || ev?.description || 'file');
}

/** Is this evidence row a document whose job is to list links? */
export function isLinkListEvidence(ev: any): boolean {
  if (!ev || ev.evidenceType === 'url') return false;
  if ((ev.tags || []).includes(LINKED_PAGE_TAG)) return false;
  return isLinkListDocument(evidenceName(ev), sourceText(ev));
}

export async function fetchLinkedPagesForEvidence(
  ev: any,
  opts: { concurrency?: number; fetchFn?: typeof fetchLinkedPageText; skipIndex?: boolean } = {}
): Promise<LinkedPagesResult> {
  const fetchFn = opts.fetchFn || fetchLinkedPageText;
  const name = evidenceName(ev);
  const refs = extractLinkRefs(sourceText(ev)).filter((r) => !isSkippableUrl(r.url)).slice(0, MAX_LINKS_PER_DOCUMENT);
  const result: LinkedPagesResult = { evidenceId: String(ev._id), fileName: name, links: refs.length, read: 0, failed: [] };
  if (!refs.length) return result;

  // The appendix prefix of the parent ("APPENDIX IV 1") is kept at the START of
  // the child's title so appendix routing / citation lookups treat the linked
  // page as part of the same appendix item.
  const parentTitle = name.replace(/\.[a-z0-9]+$/i, '').replace(/[_]+/g, ' ').trim();
  const fromTag = linkedFromTag(String(ev._id));
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next++;
      if (i >= refs.length) return;
      const ref = refs[i];
      const page = await fetchFn(ref.url);
      const pageTitle = page.title || ref.label;
      const title = `${parentTitle} — ${pageTitle}`.slice(0, 240);
      const body = page.text
        ? `${pageTitle}\n(linked from “${name}”: ${ref.label})\n${ref.url}\n\n${page.text}`
        : '';
      if (page.error) result.failed.push({ url: ref.url, label: ref.label, error: page.error });
      else result.read += 1;
      const set: any = {
        institutionId: ev.institutionId,
        submissionId: ev.submissionId,
        uploadedBy: ev.uploadedBy,
        evidenceType: 'url',
        url: { href: ref.url, title, addedBy: ev.uploadedBy, addedAt: new Date(), isAccessible: !page.error },
        description: title,
        isCurrentVersion: true,
        isDeleted: false,
        // Filed with the document that links to it.
        ...(ev.standardCode ? { standardCode: ev.standardCode } : {}),
        ...(ev.specCode ? { specCode: ev.specCode } : {}),
        ...(body ? { extractedText: body.slice(0, 6000), 'metadata.description': body.slice(0, 60000) } : {}),
        'metadata.linkedFrom': { evidenceId: String(ev._id), fileName: name, label: ref.label, error: page.error || null, fetchedAt: new Date() },
      };
      const key = { submissionId: ev.submissionId, tags: fromTag, 'url.href': ref.url };
      const prior: any = await SupportingEvidence.findOne(key).select('metadata.description').lean();
      const unchanged = !!body && String(prior?.metadata?.description || '') === body.slice(0, 60000);
      const saved: any = await SupportingEvidence.findOneAndUpdate(
        key,
        {
          $set: set,
          $setOnInsert: { versionNumber: 1, linkedNarratives: [], tags: ['ai-import', LINKED_PAGE_TAG, fromTag] },
        },
        { upsert: true, new: true }
      );
      // Index for library search — only new/changed pages, later, two at a time
      // (37 syllabi indexed at once starved the coverage reviewer on dev).
      if (body && saved && !unchanged) {
        const plain = typeof saved.toObject === 'function' ? saved.toObject() : saved;
        toIndex.push({ ...plain, extractedText: body.slice(0, INDEX_CHARS) });
      }
    }
  };
  const toIndex: any[] = [];
  await Promise.all(Array.from({ length: Math.min(opts.concurrency || 4, refs.length) }, () => worker()));
  result.indexQueued = toIndex.length;
  if (toIndex.length && !opts.skipIndex) void indexInBackground(String(ev.institutionId), String(ev.submissionId), toIndex);
  return result;
}

const INDEX_CHARS = 30_000;

/** Index pages a couple at a time, in the background (never blocks a request). */
async function indexInBackground(institutionId: string, submissionId: string, rows: any[], concurrency = 2): Promise<void> {
  let next = 0;
  const run = async () => {
    for (;;) {
      const i = next++;
      if (i >= rows.length) return;
      await indexEvidenceFile(institutionId, submissionId, rows[i]).catch((e) => console.warn('[linked-pages] index failed:', e?.message || e));
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, rows.length) }, () => run()));
}
