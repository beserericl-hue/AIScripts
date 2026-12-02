/**
 * CR-043 — submission-scoped Review state merge service.
 *
 * Called by receiveAICallback on every parse-complete. Takes the
 * import's parse output and merges it into Submission.aiReviewState
 * using the per-kind dedupe rules from the CR:
 *
 *   Fresh import (default):
 *     ADD all items; stamp each with itemSources[sectionId].
 *
 *   Reimport (aiIsReimport === true):
 *     REPLACE items whose (sourceFilename + sourceContentHash) matches
 *     prior items. Items from a DIFFERENT source are left alone.
 *     Approved/discarded marks tied to (importId,sectionId) are
 *     stripped from replaced items — coordinator must re-confirm.
 *
 * On the FIRST import for a submission after CR-043 ships, the handler
 * also clears any pre-CR-043 wizard state from prior SelfStudyImport
 * records on the same submission — user-directed cutover behavior
 * (no auto-hydrate, deliberate clean slate).
 */
import crypto from 'crypto';
import type { IAIReviewState, IAIItemSource } from '../models/Submission';

export interface MergeKindCounts {
  kept: number;
  replaced: number;
  added: number;
}

export interface MergeReport {
  counts: Record<string, MergeKindCounts>;
  cleared: boolean;
}

interface ImportInputs {
  importId: string;
  sourceFilename: string;
  sourceContentHash: string;   // SHA-256 of the original docx
  importedAt: Date;
  reimport: boolean;
  buckets: Record<string, any>;
  tags: any[];
  cvs: any[];
  evidenceDocs: any[];
  introductions: Record<string, any>;
  placeholderSections: any[];
  coverageReport?: any;
  /**
   * Import ids to PRESERVE when a document parse replaces prior parse content —
   * i.e. the current import's same-batch siblings, so a multi-file batch does
   * not wipe itself. Omit/empty for the normal single-document case, where any
   * prior document parse is fully replaced.
   */
  keepImportIds?: string[];
}

/** SHA-256 hex of an arbitrary string — used for client-provided
 *  content where the docx hash isn't available at write time. Mostly
 *  a fallback; the upload path stamps `aiDocumentVersionId.sha256`
 *  on the import record. */
export function sha256Hex(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function emptyState(): IAIReviewState {
  return {
    buckets: {},
    tags: [],
    cvs: [],
    evidenceDocs: [],
    introductions: {},
    placeholderSections: [],
    coverageReport: undefined,
    approvedIds: [],
    discardedIds: [],
    itemSources: {},
    mergeLog: [],
    lastUpdatedAt: new Date()
  };
}

function ensureItemSource(state: IAIReviewState, sectionId: string, src: IAIItemSource): void {
  if (!state.itemSources[sectionId]) {
    state.itemSources[sectionId] = src;
  }
}

/**
 * Same-source match: an item from a prior merge MATCHES the new import when it
 * came from the same FILE — by filename (a re-imported, possibly EDITED, "v2"
 * of the same document) OR by content hash (the same content under a different
 * name). The template walker mints random sectionIds every import, so matching
 * on sectionId alone let the same file's items pile up as duplicates; matching
 * on the source means a re-import REPLACES its prior items instead of adding.
 */
function isSameSource(
  state: IAIReviewState,
  sectionId: string,
  newSourceFilename: string,
  newSourceHash: string
): boolean {
  const src = state.itemSources[sectionId];
  if (!src) return false;
  return src.sourceFilename === newSourceFilename || src.sourceContentHash === newSourceHash;
}

function stampItem<T extends { sectionId?: string }>(it: T, source: IAIItemSource): T & {
  sourceImportId: string;
  sourceFilename: string;
} {
  return {
    ...it,
    sourceImportId: source.importId,
    sourceFilename: source.sourceFilename
  };
}

function dropApprovalsForSection(state: IAIReviewState, sectionId: string): void {
  state.approvedIds = state.approvedIds.filter((id) => id !== sectionId);
  state.discardedIds = state.discardedIds.filter((id) => id !== sectionId);
}

/**
 * Merge one import's output into the submission's persisted Review
 * state. Mutates `state` in place and returns the per-kind counts for
 * audit-log purposes.
 */
export function mergeImportIntoReviewState(
  state: IAIReviewState,
  inputs: ImportInputs
): MergeReport {
  // Normalize a possibly-partial state so the merge can never throw on a
  // missing collection (e.g. a submission whose aiReviewState was cleared or
  // partially written left `buckets` undefined — the merge then threw and the
  // import silently failed to land, showing "AI returned zero items").
  if (!state.buckets || typeof state.buckets !== 'object') state.buckets = {} as any;
  if (!Array.isArray(state.tags)) state.tags = [] as any;
  if (!Array.isArray(state.cvs)) state.cvs = [] as any;
  if (!Array.isArray(state.evidenceDocs)) state.evidenceDocs = [] as any;
  if (!state.introductions || typeof state.introductions !== 'object') state.introductions = {} as any;
  if (!Array.isArray(state.placeholderSections)) state.placeholderSections = [] as any;
  if (!state.itemSources || typeof state.itemSources !== 'object') state.itemSources = {} as any;
  if (!Array.isArray(state.approvedIds)) state.approvedIds = [] as any;
  if (!Array.isArray(state.discardedIds)) state.discardedIds = [] as any;
  if (!Array.isArray(state.mergeLog)) state.mergeLog = [] as any;

  const source: IAIItemSource = {
    importId: inputs.importId,
    sourceFilename: inputs.sourceFilename,
    sourceContentHash: inputs.sourceContentHash,
    importedAt: inputs.importedAt
  };
  const counts: Record<string, MergeKindCounts> = {
    narratives: { kept: 0, replaced: 0, added: 0 },
    evidenceText: { kept: 0, replaced: 0, added: 0 },
    evidenceFiles: { kept: 0, replaced: 0, added: 0 },
    tags: { kept: 0, replaced: 0, added: 0 },
    cvs: { kept: 0, replaced: 0, added: 0 },
    evidenceDocs: { kept: 0, replaced: 0, added: 0 },
    introductions: { kept: 0, replaced: 0, added: 0 },
    placeholders: { kept: 0, replaced: 0, added: 0 }
  };

  // REQUIREMENT (user): reading in a document REPLACES the previously-read
  // document's items — filename/content-hash is IRRELEVANT. Before merging a
  // real document parse (non-empty buckets), purge every item that came from a
  // PRIOR document parse (a different importId that is NOT a same-batch sibling),
  // EXCEPT separately-added supporting evidence (item.bulkImported). This is what
  // stops a re-parse of an edited/renamed self-study from duplicating every
  // narrative + table (the Kennesaw bug: "DRAFT TO ERIC" then "2026 New
  // Accreditation Draft" both accumulated). Same-batch files are kept so a
  // multi-file batch import does not wipe itself.
  const isDocumentParse = !!inputs.buckets && Object.keys(inputs.buckets).length > 0;
  if (isDocumentParse) {
    const keepIds = new Set<string>([inputs.importId, ...((inputs.keepImportIds || []))]);
    // returns TRUE to KEEP the item, FALSE to drop it (prior parse content)
    const keepItem = (it: any): boolean => {
      if (it && it.bulkImported === true) return true; // separately-added evidence survives
      const src = it && it.sectionId ? state.itemSources[it.sectionId] : undefined;
      const imp = (src && (src as any).importId) || (it && it.sourceImportId);
      if (!imp) return true;             // untracked provenance → can't safely drop
      if (keepIds.has(imp)) return true; // current import or a same-batch sibling
      if (it.sectionId) {                // prior document parse → drop it
        dropApprovalsForSection(state, it.sectionId);
        delete state.itemSources[it.sectionId];
      }
      return false;
    };
    for (const bk of Object.values(state.buckets)) {
      for (const kind of ['narratives', 'evidenceText', 'evidenceFiles'] as const) {
        if (Array.isArray((bk as any)[kind])) {
          const before = (bk as any)[kind].length;
          (bk as any)[kind] = (bk as any)[kind].filter(keepItem);
          counts[kind].replaced += before - (bk as any)[kind].length;
        }
      }
    }
    if (Array.isArray(state.tags)) {
      const before = state.tags.length; state.tags = state.tags.filter(keepItem);
      counts.tags.replaced += before - state.tags.length;
    }
    if (Array.isArray(state.cvs)) {
      const before = state.cvs.length; state.cvs = state.cvs.filter(keepItem);
      counts.cvs.replaced += before - state.cvs.length;
    }
    if (Array.isArray(state.evidenceDocs)) {
      const before = state.evidenceDocs.length; state.evidenceDocs = state.evidenceDocs.filter(keepItem);
      counts.evidenceDocs.replaced += before - state.evidenceDocs.length;
    }
    for (const key of Object.keys(state.introductions || {})) {
      const intro = (state.introductions as any)[key];
      if (intro && Array.isArray(intro.items)) intro.items = intro.items.filter(keepItem);
    }
    // "Unwritten" prompts belong to the document that was read: the new parse
    // brings its own list. Placeholders carry no sectionId and their source is
    // lost on autosave, so without this every re-import ADDED its list (Kennesaw:
    // 10 versions → "Unwritten 175" for a document with 38).
    if (Array.isArray(state.placeholderSections)) {
      const before = state.placeholderSections.length;
      state.placeholderSections = state.placeholderSections.filter((p: any) => p && p.sourceImportId && keepIds.has(p.sourceImportId));
      counts.placeholders.replaced += before - state.placeholderSections.length;
    }
  }

  // --- buckets (narratives + evidenceText + evidenceFiles per spec) ---
  for (const [specKey, incomingBucket] of Object.entries(inputs.buckets || {})) {
    const existing = state.buckets[specKey];
    if (!existing) {
      // Brand new spec; copy + stamp.
      const stamped = {
        ...incomingBucket,
        narratives: (incomingBucket.narratives || []).map((it: any) => stampItem(it, source)),
        evidenceText: (incomingBucket.evidenceText || []).map((it: any) => stampItem(it, source)),
        evidenceFiles: (incomingBucket.evidenceFiles || []).map((it: any) => stampItem(it, source))
      };
      state.buckets[specKey] = stamped;
      for (const it of stamped.narratives) ensureItemSource(state, it.sectionId, source);
      for (const it of stamped.evidenceText) ensureItemSource(state, it.sectionId, source);
      for (const it of stamped.evidenceFiles) ensureItemSource(state, it.sectionId, source);
      counts.narratives.added += stamped.narratives.length;
      counts.evidenceText.added += stamped.evidenceText.length;
      counts.evidenceFiles.added += stamped.evidenceFiles.length;
      continue;
    }
    // Merge per kind.
    let bucketChanged = false;
    for (const kindKey of ['narratives', 'evidenceText', 'evidenceFiles'] as const) {
      const incomingItems: any[] = incomingBucket[kindKey] || [];
      const existingItems: any[] = existing[kindKey] || [];
      let kept = 0;
      let replaced = 0;
      let added = 0;
      let merged = [...existingItems];

      if (inputs.reimport) {
        // Remove prior items whose source matches the incoming source
        // (strict-match on filename + content hash). Items from a
        // DIFFERENT source survive.
        const keep: any[] = [];
        for (const it of existingItems) {
          if (isSameSource(state, it.sectionId, inputs.sourceFilename, inputs.sourceContentHash)) {
            replaced += 1;
            dropApprovalsForSection(state, it.sectionId);
            delete state.itemSources[it.sectionId];
          } else {
            keep.push(it);
            kept += 1;
          }
        }
        merged = keep;
      } else {
        // Fresh import: skip incoming items whose sectionId already
        // exists (idempotent under retry). Track kept count for
        // accuracy.
        kept = existingItems.length;
      }

      const existingIds = new Set(merged.map((it) => it.sectionId));
      for (const it of incomingItems) {
        if (existingIds.has(it.sectionId)) continue;
        const stamped = stampItem(it, source);
        merged.push(stamped);
        ensureItemSource(state, stamped.sectionId, source);
        added += 1;
        existingIds.add(stamped.sectionId);
      }
      existing[kindKey] = merged;
      if (replaced > 0 || added > 0) bucketChanged = true;
      counts[kindKey].kept += kept;
      counts[kindKey].replaced += replaced;
      counts[kindKey].added += added;
    }
    // The coverage verdict (score / covered / gaps / strengths) describes the
    // bucket's TEXT. When this merge changed that text, the old verdict is stale:
    // take the incoming import's verdict, or clear it ("not assessed") when the
    // import carries none. Previously a re-import replaced the narrative but kept
    // the first import's verdict — e.g. Guttman 17.a stayed red with "cuts off
    // mid-sentence" after the corrected re-import (2026-12-01).
    if (bucketChanged) {
      for (const key of Object.keys(existing)) {
        if (key.startsWith('coverage')) delete (existing as any)[key];
      }
      for (const [key, val] of Object.entries(incomingBucket as any)) {
        if (key.startsWith('coverage') && val !== undefined) (existing as any)[key] = val;
      }
    }
    state.buckets[specKey] = existing;
  }

  // --- tags ---
  const tagCounts = mergeFlatArray(
    state,
    state.tags,
    inputs.tags,
    source,
    inputs.reimport,
    (t: any) => t.tagId,
    (t: any) => t.sectionId  // for itemSource bookkeeping
  );
  state.tags = tagCounts.merged;
  counts.tags = tagCounts.counts;

  // --- cvs ---
  const cvCounts = mergeFlatArray(
    state,
    state.cvs,
    inputs.cvs,
    source,
    inputs.reimport,
    (c: any) => c.sectionId,
    (c: any) => c.sectionId
  );
  state.cvs = cvCounts.merged;
  counts.cvs = cvCounts.counts;

  // --- evidenceDocs ---
  const edCounts = mergeFlatArray(
    state,
    state.evidenceDocs,
    inputs.evidenceDocs,
    source,
    inputs.reimport,
    (e: any) => e.sectionId,
    (e: any) => e.sectionId
  );
  state.evidenceDocs = edCounts.merged;
  counts.evidenceDocs = edCounts.counts;

  // --- introductions (per intro bucket key) ---
  for (const [introKey, incomingBucket] of Object.entries(inputs.introductions || {})) {
    const existing = state.introductions[introKey];
    if (!existing) {
      const stampedItems = (incomingBucket.items || []).map((it: any) => stampItem(it, source));
      state.introductions[introKey] = { ...incomingBucket, items: stampedItems };
      for (const it of stampedItems) ensureItemSource(state, it.sectionId, source);
      counts.introductions.added += stampedItems.length;
      continue;
    }
    const existingItems: any[] = existing.items || [];
    const incomingItems: any[] = incomingBucket.items || [];
    let kept = 0;
    let replaced = 0;
    let added = 0;
    let merged = [...existingItems];

    if (inputs.reimport) {
      const keep: any[] = [];
      for (const it of existingItems) {
        if (isSameSource(state, it.sectionId, inputs.sourceFilename, inputs.sourceContentHash)) {
          replaced += 1;
          dropApprovalsForSection(state, it.sectionId);
          delete state.itemSources[it.sectionId];
        } else {
          keep.push(it);
          kept += 1;
        }
      }
      merged = keep;
    } else {
      kept = existingItems.length;
    }

    const existingIds = new Set(merged.map((it) => it.sectionId));
    for (const it of incomingItems) {
      if (existingIds.has(it.sectionId)) continue;
      const stamped = stampItem(it, source);
      merged.push(stamped);
      ensureItemSource(state, stamped.sectionId, source);
      added += 1;
      existingIds.add(stamped.sectionId);
    }
    existing.items = merged;
    state.introductions[introKey] = existing;
    counts.introductions.kept += kept;
    counts.introductions.replaced += replaced;
    counts.introductions.added += added;
  }

  // --- placeholderSections (replace per source on reimport, else add) ---
  const phCounts = mergeFlatArray(
    state,
    state.placeholderSections,
    inputs.placeholderSections || [],
    source,
    inputs.reimport,
    (p: any) => p.sectionId || `${p.paragraphIndex ?? 0}:${p.heading ?? ''}`,
    (p: any) => p.sectionId || `${p.paragraphIndex ?? 0}:${p.heading ?? ''}`
  );
  // Prompts the document DOES answer (a numbered spec heading whose spec has
  // an answer, a parent heading answered in parts, a section title) are not
  // "unwritten".
  state.placeholderSections = pruneAnsweredPlaceholders(phCounts.merged, state);
  counts.placeholders = { ...phCounts.counts, replaced: phCounts.counts.replaced + counts.placeholders.replaced };

  if (inputs.coverageReport && typeof inputs.coverageReport === 'object') {
    state.coverageReport = inputs.coverageReport;
  }
  state.lastUpdatedAt = new Date();
  state.mergeLog.push({
    importId: inputs.importId,
    importedAt: inputs.importedAt,
    reimport: inputs.reimport,
    counts
  });
  return { counts, cleared: false };
}

/**
 * Flat-array merge helper. Returns the merged array + per-kind counts.
 * `keyFn` builds the dedupe key (e.g. tagId for tags, sectionId for cvs);
 * `sectionFn` returns the id used in itemSources (usually the same).
 */
function mergeFlatArray(
  state: IAIReviewState,
  existing: any[],
  incoming: any[],
  source: IAIItemSource,
  reimport: boolean,
  keyFn: (it: any) => string,
  sectionFn: (it: any) => string
): { merged: any[]; counts: MergeKindCounts } {
  const counts: MergeKindCounts = { kept: 0, replaced: 0, added: 0 };
  let merged = [...existing];
  if (reimport) {
    const keep: any[] = [];
    for (const it of existing) {
      const sid = sectionFn(it);
      if (isSameSource(state, sid, source.sourceFilename, source.sourceContentHash)) {
        counts.replaced += 1;
        dropApprovalsForSection(state, sid);
        delete state.itemSources[sid];
      } else {
        keep.push(it);
        counts.kept += 1;
      }
    }
    merged = keep;
  } else {
    counts.kept = existing.length;
  }
  const existingKeys = new Set(merged.map(keyFn));
  for (const it of incoming) {
    if (existingKeys.has(keyFn(it))) continue;
    const stamped = stampItem(it, source);
    merged.push(stamped);
    ensureItemSource(state, sectionFn(stamped), source);
    counts.added += 1;
    existingKeys.add(keyFn(stamped));
  }
  return { merged, counts };
}

/**
 * CR-043 cutover clear. Called by receiveAICallback when it sees a
 * submission with NO aiReviewState yet AND prior SelfStudyImport
 * records carrying pre-CR-043 wizard fields. Wipes those fields on
 * every prior import for the submission. Idempotent: the caller only
 * invokes this branch when state.aiReviewState === null.
 *
 * Returns the count of imports cleared so the audit log can report it.
 */
export async function clearPreCR043State(
  SelfStudyImportModel: any,
  submissionId: any,
  excludeImportId?: any
): Promise<number> {
  const filter: any = { submissionId };
  if (excludeImportId) {
    filter._id = { $ne: excludeImportId };
  }
  const result = await SelfStudyImportModel.updateMany(filter, {
    $unset: {
      aiBuckets: 1,
      aiTags: 1,
      aiCVs: 1,
      aiEvidenceDocs: 1,
      aiIntroductions: 1,
      aiIntroductionHints: 1,
      aiPlaceholderSections: 1
    }
  });
  return result.modifiedCount ?? 0;
}

/** Build an empty review state for first writes. */
export { emptyState as buildEmptyReviewState };


const PROMPT_VERB = /\b(describe|include|provide|explain|list|identify|demonstrate|specify|attach|submit|discuss|document|summari[sz]e|indicate|outline|state)\b/i;

function normHeading(h: string): string {
  return String(h || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * Drop "unwritten" prompts the self-study actually answers, and duplicates:
 *  • "Standard 15 a. …" / "13c. …" / spec-hinted prompts whose spec has an answer
 *  • "Standard 9: …" standard titles when any of that standard is answered
 *  • "2. Describe the institution." when it is answered in parts (2a., 2b. …)
 *  • short section titles ("I. GENERAL PROGRAM CHARACTERISTICS",
 *    "B. Field Experience") — headings, not prompts
 * Pure; safe to run on every merge and on read.
 */
export function pruneAnsweredPlaceholders(placeholders: any[], state: Pick<IAIReviewState, 'buckets' | 'introductions'>): any[] {
  const answered = new Set<string>();
  const answeredStd = new Set<string>();
  for (const [key, b] of Object.entries(state.buckets || {})) {
    const has = ((b as any)?.narratives || []).length || ((b as any)?.evidenceText || []).length;
    if (!has) continue;
    const std = String((b as any)?.standardCode || key.split('.')[0]);
    const spec = String((b as any)?.specCode || key.split('.')[1] || '').toLowerCase();
    answered.add(`${std}.${spec}`);
    answeredStd.add(std);
  }
  const introHeads: string[] = [];
  for (const ib of Object.values(state.introductions || {}) as any[]) {
    for (const it of ib?.items || []) if (it?.heading) introHeads.push(normHeading(it.heading));
  }
  const seen = new Set<string>();
  const out: any[] = [];
  for (const p of placeholders || []) {
    if (!p) continue;
    const h = String(p.heading || '').replace(/\u00a0/g, ' ').trim();
    const nh = normHeading(h);
    if (!nh || seen.has(nh)) continue;
    const std = p.standardHint != null ? String(p.standardHint) : '';
    const spec = p.specHint != null ? String(p.specHint).toLowerCase() : '';
    if (std && spec && answered.has(`${std}.${spec}`)) continue;
    const m = h.match(/^(?:standard\s*)?(\d{1,2})\s*\.?\s*([a-j])\b/i);
    if (m && answered.has(`${m[1]}.${m[2].toLowerCase()}`)) continue;
    const root = h.match(/^standard\s+(\d{1,2})\s*:/i);
    if ((root && answeredStd.has(root[1])) || (std && !spec && answeredStd.has(std) && /^standard\s+\d/i.test(h))) continue;
    const num = h.match(/^(\d{1,2})\.\s/);
    if (num && introHeads.some((ih) => new RegExp(`^${num[1]}\\s*[a-z]\\b`).test(ih))) continue;
    const words = h.split(/\s+/).length;
    if (/^([ivx]+|[a-j])\.\s/i.test(h) && words <= 12 && !PROMPT_VERB.test(h)) continue;
    seen.add(nh);
    out.push(p);
  }
  return out;
}
