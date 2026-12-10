/**
 * CR-043 — submission-scoped Review state controller.
 *
 * The persisted aiReviewState lives on Submission. These endpoints
 * give the client read + per-item mutation access independent of any
 * particular SelfStudyImport's lifecycle.
 *
 *   GET    /api/submissions/:submissionId/review            — full state
 *   POST   /api/submissions/:submissionId/review/approve    — per-item approve / unapprove
 *   POST   /api/submissions/:submissionId/review/discard    — per-item discard / undiscard
 *   POST   /api/submissions/:submissionId/review/clear-item — drop an item entirely (Discard button on the rail)
 *   POST   /api/submissions/:submissionId/review/apply      — read aiReviewState, push approved items to the editor

 */
import { introItemHasBody } from '../services/introItems';
import { syncPartApprovalsFromReview } from '../services/specPartApprovals';
import { splitReviewStateIntoParts, composeSpecNarrativeHtml } from '../services/specPartSplit';
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { createHash } from 'crypto';
import { withoutDeletedFileCards } from '../services/reviewEvidenceDocs';
import { stripGlyphNames } from '../services/glyphNames';

const contentHash = (s: string) => createHash('sha1').update(s || '').digest('hex');

import { Document, Packer, Paragraph, HeadingLevel, Table, TableRow, TableCell, WidthType, BorderStyle } from 'docx';

import { Submission } from '../models/Submission';
import { SupportingEvidence } from '../models/SupportingEvidence';
import { SelfStudyImport } from '../models/SelfStudyImport';
import { Assignment } from '../models/Assignment';
import { buildEmptyReviewState, pruneAnsweredPlaceholders } from '../services/aiReviewMerge';
import { ValidationService, STORED_TEXT_CAP } from '../services/validationService';
import { applyAIImportCore } from './aiImportController';
import { downloadFileAsBuffer, generateS3Key, uploadFile, isS3Configured } from '../services/s3Service';
import { v4 as uuidv4 } from 'uuid';
import { extractFileText, reviewCoverage, xrefPlacement } from '../services/cshseAiClient';
import { suggestStandardForFile, NarrativeTuple, titleFromFilename, folderStandardFromPath, appendixFromName, appendixRoute, appendixCitationRoute, appendixCitations } from '../services/evidenceStandardSuggester';
import { fetchLinkedPagesForEvidence, isLinkListEvidence, evidenceName, LinkedPagesResult, LINKED_PAGE_TAG } from '../services/linkedPageEvidence';
import { selectCitedEvidence, CitedCandidate } from '../services/citedEvidence';
import { evidenceAppendix, linkedSpecsOf, findDuplicates, toLibraryFileLite, LibraryFileLite } from '../services/fileLibraryOrganizer';
import { indexEvidenceFile, indexEvidenceFiles, indexAllForSubmission } from '../services/evidenceIndexer';
import { logReviewDecisions, actorFromRequest, describeReviewItems } from '../services/reviewDecisionLog';
import { AuditLogEntry } from '../models/AuditLogEntry';
import { signFileAccessToken } from '../services/fileAccessToken';
import { fixUploadFilename } from '../middleware/utf8Upload';
import { getLevelStandards, normalizeLevel } from '../data/levelStandards';
import { isImportReminderItem, stripImportReminderHtml } from '../services/importReminder';
import {
  CURRICULUM_MATRIX_EXCLUDED_TAG,
  isCurriculumMatrixDocument,
  isCurriculumMatrixText,
  curriculumMatrixExclusionUpdate,
  notCurriculumMatrixFilter,
  withoutCurriculumMatrixDocuments,
} from '../services/curriculumMatrixExclusion';

interface AuthenticatedRequest extends Request {
  user?: any;
}

/**
 * Persist ONLY aiReviewState with an atomic $set — NEVER re-save the whole
 * submission. A full submission.save() rewrites narratives from whatever
 * snapshot the handler loaded; if it lands during a concurrent Approve→
 * materialize, it clobbers the just-written narratives (prod: Standard 2 "did
 * not copy over"). Every review-item handler that touches only aiReviewState
 * uses this so no background/foreground write can lose narratives.
 */
async function persistAiReviewState(submission: any, state: any): Promise<void> {
  const plain = state && typeof state.toObject === 'function' ? state.toObject() : state;
  await Submission.updateOne({ _id: submission._id }, { $set: { aiReviewState: plain } });
}

/**
 * Write ONLY the given Review-rail evidence docs (matched by sectionId) onto a
 * FRESH copy of aiReviewState.evidenceDocs. The evidence endpoints (bulk upload,
 * AI placement, accept, appendix routing) run for seconds to minutes; writing
 * back the whole state they read at the start reverted everything saved
 * meanwhile — e.g. coverage verdicts written by the coverage worker during an
 * upload (Kennesaw 2026-12-02). Falls back to a full write only when the
 * submission has no review state yet.
 */
export async function persistEvidenceDocChanges(submission: any, changed: any[]): Promise<void> {
  if (!changed.length) return;
  const fresh: any = await Submission.findById(submission._id).select('aiReviewState.evidenceDocs aiReviewState.buckets').lean();
  if (!fresh?.aiReviewState) {
    await persistAiReviewState(submission, (submission as any).aiReviewState);
    return;
  }
  const docs: any[] = Array.isArray(fresh.aiReviewState.evidenceDocs) ? fresh.aiReviewState.evidenceDocs : [];
  const plain = (d: any) => (d && typeof d.toObject === 'function' ? d.toObject() : d);
  for (const d of changed) {
    const i = docs.findIndex((x) => x && x.sectionId === d.sectionId);
    if (i >= 0) docs[i] = plain(d);
    else docs.push(plain(d));
  }
  await Submission.updateOne({ _id: submission._id }, { $set: { 'aiReviewState.evidenceDocs': docs } });
}

export async function _loadOwnedSubmission(
  req: AuthenticatedRequest,
  res: Response
): Promise<any | null> {
  const { submissionId } = req.params;
  const submission = await Submission.findById(submissionId);
  if (!submission) {
    res.status(404).json({ error: 'Submission not found' });
    return null;
  }
  // DATA ISOLATION — a submission's review data may only be reached by:
  //   • an admin / superuser (elevated), OR
  //   • a program coordinator who owns it OR is in the same institution, OR
  //   • a reader / lead reader with an ACTIVE assignment to it (or the legacy
  //     institution-level assignment).
  // Everyone else is 403'd. (Impersonation swaps req.user to the effective
  // identity, so user.id / user.institutionId are already the acting user's.)
  const user: any = req.user;
  const isElevated = user?.role === 'admin' || user?.isSuperuser === true;
  if (isElevated) return submission;

  const uid = String(user?.id || user?._id || '');
  const sameInstitution =
    user?.institutionId &&
    submission.institutionId &&
    submission.institutionId.toString() === String(user.institutionId);

  if (user?.role === 'program_coordinator') {
    const isOwner = submission.submitterId?.toString() === uid;
    if (!isOwner && !sameInstitution) {
      res.status(403).json({ error: 'Forbidden: cross-institution access' });
      return null;
    }
    return submission;
  }

  if (user?.role === 'reader' || user?.role === 'lead_reader') {
    const hasAssignment = await Assignment.exists({
      submissionId: submission._id,
      userId: uid,
      status: 'active',
    });
    const sub: any = submission;
    const legacyAssigned =
      (Array.isArray(sub.assignedReaderIds) && sub.assignedReaderIds.some((id: any) => id?.toString() === uid)) ||
      (Array.isArray(sub.assignedReaders) && sub.assignedReaders.some((id: any) => id?.toString() === uid)) ||
      sub.assignedLeadReaderId?.toString() === uid ||
      sub.leadReader?.toString() === uid;
    if (!hasAssignment && !legacyAssigned) {
      res.status(403).json({ error: 'Forbidden: not assigned to this submission' });
      return null;
    }
    return submission;
  }

  // Any other non-elevated role has no business here.
  res.status(403).json({ error: 'Forbidden' });
  return null;
}

/**
 * CR-048 — enumerate every draft item's sectionId across the review
 * state: bucket narratives/evidenceText/evidenceFiles, tags, CVs,
 * evidence docs, and introduction items. Used by finishReview to
 * resolve "the rest" and by the unresolved-count rollups.
 */
function collectAllSectionIds(state: any): string[] {
  const ids: string[] = [];
  for (const bucket of Object.values(state?.buckets || {}) as any[]) {
    for (const kind of ['narratives', 'evidenceText', 'evidenceFiles']) {
      for (const it of (bucket?.[kind] || [])) {
        if (it?.sectionId) ids.push(it.sectionId);
      }
    }
  }
  for (const t of (state?.tags || [])) if (t?.sectionId) ids.push(t.sectionId);
  for (const c of (state?.cvs || [])) if (c?.sectionId) ids.push(c.sectionId);
  for (const e of (state?.evidenceDocs || [])) if (e?.sectionId) ids.push(e.sectionId);
  for (const ib of Object.values(state?.introductions || {}) as any[]) {
    for (const it of (ib?.items || [])) if (it?.sectionId) ids.push(it.sectionId);
  }
  return ids;
}

/** GET /api/submissions/:submissionId/review */
export async function getReviewState(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const state = (submission as any).aiReviewState || null;
  // Numbered parts (4.a.1 …): a narrative answering a spec with parts is split
  // into one item per part heading. Runs once per item (idempotent) and heals
  // review states imported before the split existed; persisted atomically.
  if (state?.buckets) {
    try {
      const plainState = typeof state.toObject === 'function' ? state.toObject() : state;
      if (splitReviewStateIntoParts(plainState, (submission as any).programLevel)) {
        await persistAiReviewState(submission, plainState);
        (submission as any).aiReviewState = plainState;
      }
    } catch (splitErr) {
      console.warn('[spec-parts] split on read failed (non-fatal):', splitErr);
    }
  }
  // Stamp each spec bucket with its AUTHORITATIVE validation verdict so the rail
  // dot mirrors the on-screen pass/fail (the reader-facing result) instead of a
  // divergent coverage-reviewer score. Not persisted — derived on read.
  const ss: any = (submission as any).standardsStatus;
  const verdictOf = (std: string, spec: string): 'pass' | 'needs_improvement' | 'fail' | null => {
    const k = `${std}_${spec}`;
    const v = ss instanceof Map ? ss.get(k) : ss?.[k];
    if (v?.verdict === 'pass' || v?.verdict === 'needs_improvement' || v?.verdict === 'fail') return v.verdict;
    if (v?.validationStatus === 'pass') return 'pass';
    if (v?.validationStatus === 'fail') return 'fail';
    return null;
  };
  // Also on read: so old imports drop rows that aren't specifications at this
  // level (bacc 16.d–f were really 16.c's numbered parts), EMPTY out-of-catalog
  // buckets are left out of the response. Nothing is deleted from storage.
  const level = (submission as any).programLevel;
  const levelCatalog = getLevelStandards(level);
  const inCatalog = new Set<string>();
  for (const std of levelCatalog || []) for (const sp of std.specifications) inCatalog.add(`${std.code}.${sp.code}`);
  const readState = (submission as any).aiReviewState || null;
  let outState = readState;
  if (readState?.buckets) {
    const buckets: Record<string, any> = {};
    for (const key of Object.keys(readState.buckets)) {
      const b: any = readState.buckets[key];
      if (b?.standardCode && b?.specCode) {
        const std = String(b.standardCode), spec = String(b.specCode);
        const empty = !(b.narratives || []).length && !(b.evidenceText || []).length && !(b.evidenceFiles || []).length;
        if (levelCatalog && /^\d+$/.test(std) && !inCatalog.has(`${std}.${spec}`) && empty) continue;
        b.validationVerdict = verdictOf(std, spec);
      }
      buckets[key] = b;
    }
    outState = { ...(typeof readState.toObject === 'function' ? readState.toObject() : readState), buckets };
    // "Unwritten" = prompts the document leaves unanswered — never the stacked
    // lists of earlier imports or prompts answered elsewhere. Derived on read.
    if (Array.isArray(outState.placeholderSections)) {
      outState.placeholderSections = pruneAnsweredPlaceholders(outState.placeholderSections, outState);
    }
    // Files deleted from the File Library no longer show as review cards.
    if (Array.isArray(outState.evidenceDocs)) {
      try { outState.evidenceDocs = await withoutDeletedFileCards(outState.evidenceDocs); }
      catch (e) { console.warn('[review] deleted-file filter failed (non-fatal):', (e as any)?.message); }
    }
  }
  res.json({
    submissionId: String(submission._id),
    aiReviewState: outState
  });
}

/**
 * GET /api/submissions/:submissionId/review/evidence-doc/:sectionId/file
 *
 * Streams the appendix's OWN stored file (the native PDF the MCC pipeline
 * sliced out and uploaded to S3) so "View source" on an appendix card shows
 * exactly that appendix as its own PDF — not the whole self-study HTML where
 * you can't tell where one appendix ends and the next begins. Access-gated by
 * _loadOwnedSubmission; the S3 key comes from the persisted review state, never
 * from the client.
 */
export async function getReviewEvidenceDocFile(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const { sectionId } = req.params;
  const state = (submission as any).aiReviewState;
  const doc = ((state?.evidenceDocs as any[]) || []).find((e) => e?.sectionId === sectionId);
  if (!doc) {
    res.status(404).json({ error: 'Evidence file not found in this submission’s review state' });
    return;
  }
  if (!doc.s3Key) {
    res.status(404).json({ error: 'This appendix has no stored file yet (S3 upload may have failed at import).' });
    return;
  }
  try {
    const buf = await downloadFileAsBuffer(String(doc.s3Key));
    const name = String(doc.fileName || `${doc.mccCode || 'appendix'}.pdf`).replace(/[\r\n"]/g, '');
    res.setHeader('Content-Type', String(doc.mimeType || 'application/pdf'));
    res.setHeader('Content-Disposition', `inline; filename="${name}"`);
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.send(buf);
  } catch (err: any) {
    console.error('[getReviewEvidenceDocFile] S3 fetch failed:', err?.message || err);
    res.status(502).json({ error: 'Could not fetch the stored file from storage.' });
  }
}

/** POST /api/submissions/:submissionId/review/approve */
export async function approveItem(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const { sectionId, approved } = req.body || {};
  if (!sectionId || typeof sectionId !== 'string') {
    res.status(400).json({ error: 'sectionId is required' });
    return;
  }
  const state = (submission as any).aiReviewState;
  if (!state) {
    res.status(409).json({ error: 'aiReviewState is empty' });
    return;
  }
  const _before = { approvedIds: [...(state.approvedIds || [])], discardedIds: [...(state.discardedIds || [])] };
  state.approvedIds = (state.approvedIds || []).filter((id: string) => id !== sectionId);
  if (approved !== false) {
    state.approvedIds.push(sectionId);
    // Approving overrides a prior discard.
    state.discardedIds = (state.discardedIds || []).filter((id: string) => id !== sectionId);
  }
  state.lastUpdatedAt = new Date();
  await persistAiReviewState(submission, state);
  await logReviewDecisions({ actor: actorFromRequest(req), submissionId: String(submission._id), state, before: _before, after: { approvedIds: state.approvedIds, discardedIds: state.discardedIds }, via: 'approve' });
  res.json({ ok: true, approvedIds: state.approvedIds });
}

/** POST /api/submissions/:submissionId/review/discard */
export async function discardItem(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const { sectionId, discarded } = req.body || {};
  if (!sectionId || typeof sectionId !== 'string') {
    res.status(400).json({ error: 'sectionId is required' });
    return;
  }
  const state = (submission as any).aiReviewState;
  if (!state) {
    res.status(409).json({ error: 'aiReviewState is empty' });
    return;
  }
  const _before = { approvedIds: [...(state.approvedIds || [])], discardedIds: [...(state.discardedIds || [])] };
  state.discardedIds = (state.discardedIds || []).filter((id: string) => id !== sectionId);
  if (discarded !== false) {
    state.discardedIds.push(sectionId);
    state.approvedIds = (state.approvedIds || []).filter((id: string) => id !== sectionId);
  }
  state.lastUpdatedAt = new Date();
  await persistAiReviewState(submission, state);
  await logReviewDecisions({ actor: actorFromRequest(req), submissionId: String(submission._id), state, before: _before, after: { approvedIds: state.approvedIds, discardedIds: state.discardedIds }, via: 'discard' });
  res.json({ ok: true, discardedIds: state.discardedIds });
}

/**
 * POST /api/submissions/:submissionId/review/clear-item
 *
 * Hard remove from aiReviewState (vs Discard which is a soft mark).
 * The wizard's existing Discard-and-confirm UI uses this when the PC
 * is sure the item shouldn't even appear in the rail. Removes the
 * item from whatever kind/spec it sat in + from approvedIds/discardedIds
 * + from itemSources.
 */
export async function clearItem(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const { sectionId } = req.body || {};
  if (!sectionId || typeof sectionId !== 'string') {
    res.status(400).json({ error: 'sectionId is required' });
    return;
  }
  const state = (submission as any).aiReviewState;
  if (!state) {
    res.status(409).json({ error: 'aiReviewState is empty' });
    return;
  }

  // Remove from per-spec bucket kinds.
  for (const specKey of Object.keys(state.buckets || {})) {
    const bucket = state.buckets[specKey];
    if (!bucket) continue;
    for (const kind of ['narratives', 'evidenceText', 'evidenceFiles'] as const) {
      bucket[kind] = (bucket[kind] || []).filter((it: any) => it.sectionId !== sectionId);
    }
  }
  state.tags = (state.tags || []).filter((t: any) => t.sectionId !== sectionId);
  state.cvs = (state.cvs || []).filter((c: any) => c.sectionId !== sectionId);
  state.evidenceDocs = (state.evidenceDocs || []).filter((e: any) => e.sectionId !== sectionId);
  for (const introKey of Object.keys(state.introductions || {})) {
    const ib = state.introductions[introKey];
    if (!ib) continue;
    ib.items = (ib.items || []).filter((it: any) => it.sectionId !== sectionId);
  }
  const _before = { approvedIds: [...(state.approvedIds || [])], discardedIds: [...(state.discardedIds || [])] };
  const _items = describeReviewItems(state);
  state.approvedIds = (state.approvedIds || []).filter((id: string) => id !== sectionId);
  state.discardedIds = (state.discardedIds || []).filter((id: string) => id !== sectionId);
  delete (state.itemSources || {})[sectionId];
  state.lastUpdatedAt = new Date();

  await persistAiReviewState(submission, state);
  // The item is gone from the state now — describe it from the pre-removal copy.
  await logReviewDecisions({ actor: actorFromRequest(req), submissionId: String(submission._id), state, before: _before, after: { approvedIds: state.approvedIds, discardedIds: state.discardedIds }, via: 'clear-item', items: _items });
  res.json({ ok: true });
}

/**
 * POST /api/submissions/:submissionId/review/route-evidence
 *
 * Persist a coordinator's Standard/Substandard assignment for a CV, syllabus,
 * or paper directly onto aiReviewState (so it survives reload AND Re-run
 * detectors, which merges with reimport:false and keeps existing items). The
 * client's assignment dropdowns call this on change — without it the routing
 * lived only in the browser store and was lost the moment the rail refetched.
 *
 * Sets resolvedStd/resolvedSpec (the display fields) AND routing.{std,spec}
 * (what apply-ai reads to stamp SupportingEvidence.standardCode/specCode).
 * Passing empty std/spec clears the assignment back to "Unassigned".
 */
export async function routeEvidence(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const { sectionId, std, spec } = req.body || {};
  if (!sectionId || typeof sectionId !== 'string') {
    res.status(400).json({ error: 'sectionId is required' });
    return;
  }
  const state = (submission as any).aiReviewState;
  if (!state) {
    res.status(409).json({ error: 'aiReviewState is empty' });
    return;
  }

  const stdVal = typeof std === 'string' && std ? std : undefined;
  const specVal = typeof spec === 'string' && spec ? spec : undefined;

  const apply = (item: any): boolean => {
    if (!item || item.sectionId !== sectionId) return false;
    item.resolvedStd = stdVal;
    item.resolvedSpec = specVal;
    item.routing = {
      ...(item.routing || {}),
      std: stdVal,
      spec: specVal,
      source: 'coordinator',
    };
    return true;
  };

  let found = false;
  for (const c of state.cvs || []) if (apply(c)) found = true;
  for (const e of state.evidenceDocs || []) if (apply(e)) found = true;

  if (!found) {
    res.status(404).json({ error: 'No CV or evidence doc with that sectionId' });
    return;
  }

  state.lastUpdatedAt = new Date();
  await persistAiReviewState(submission, state);
  res.json({ ok: true, sectionId, resolvedStd: stdVal, resolvedSpec: specVal });
}

/**
 * POST /api/submissions/:submissionId/review/evidence-doc-references
 *
 * Persist MULTIPLE Standard/Substandard references for a single appendix /
 * evidence doc (or CV) so one file can be linked under several specs (e.g.
 * Appendix A10 → both the Introduction AND Standard 1.e). Mirrors
 * routeEvidence, but writes `referencedBySpecs: [{std, spec}]` — the list the
 * materialize path (setApproved) fans out over to create one SupportingEvidence
 * per referenced spec. Back-compat: also mirrors the FIRST reference onto
 * resolvedStd/resolvedSpec/routing so the single-dropdown prefill + fallback
 * still work when the list is empty.
 */
export async function setEvidenceDocReferences(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const { sectionId, references } = req.body || {};
  if (!sectionId || typeof sectionId !== 'string') {
    res.status(400).json({ error: 'sectionId is required' });
    return;
  }
  const state = (submission as any).aiReviewState;
  if (!state) {
    res.status(409).json({ error: 'aiReviewState is empty' });
    return;
  }

  // Normalize + dedupe the incoming references (keep only entries with a std).
  const seen = new Set<string>();
  const refs: Array<{ std: string; spec?: string }> = [];
  for (const r of Array.isArray(references) ? references : []) {
    if (!r || !r.std) continue;
    const std = String(r.std);
    const spec = r.spec ? String(r.spec) : undefined;
    const key = `${std}::${spec ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ std, spec });
  }

  const first = refs[0];

  const apply = (item: any): boolean => {
    if (!item || item.sectionId !== sectionId) return false;
    item.referencedBySpecs = refs;
    // Back-compat: keep the single-routing display fields + apply fallback in
    // sync with the FIRST reference (or clear them when the list is empty).
    item.resolvedStd = first?.std;
    item.resolvedSpec = first?.spec;
    item.routing = {
      ...(item.routing || {}),
      std: first?.std,
      spec: first?.spec,
      source: 'coordinator',
    };
    return true;
  };

  let found = false;
  for (const c of state.cvs || []) if (apply(c)) found = true;
  for (const e of state.evidenceDocs || []) if (apply(e)) found = true;

  if (!found) {
    res.status(404).json({ error: 'No CV or evidence doc with that sectionId' });
    return;
  }

  state.lastUpdatedAt = new Date();
  await persistAiReviewState(submission, state);
  res.json({ ok: true, sectionId, referencedBySpecs: refs });
}

/**
 * POST /api/submissions/:submissionId/review/save-state
 *
 * Autosave the review-rail CONTENT so every coordinator action on the Review
 * screen (change-kind, reassign, inline edit, revert, move-to-introduction,
 * bulk moves, standalone-CV routing) is persisted to the DB immediately —
 * instead of surviving only in browser localStorage until "Apply to editor".
 * Only the content fields are replaced; approvedIds / discardedIds /
 * itemSources are owned by their dedicated endpoints and left
 * untouched.
 */
const COVERAGE_FIELDS = ['coverageScore', 'coverageCovered', 'coverageGaps', 'coverageStrengths'] as const;

const SAVEABLE_FIELDS = [
  'buckets',
  'tags',
  'cvs',
  'evidenceDocs',
  'introductions',
  'placeholderSections',
  // Apply-gate state: which coverage-verifier "missing fragments" the
  // coordinator has resolved. Persist it so the gate survives a refresh
  // instead of resetting (and silently re-blocking Apply).
  'resolvedMissingFragmentIds',
] as const;

/**
 * Merge the browser's evidenceDocs onto the server's for an autosave: the
 * browser's version of each doc wins (it carries the coordinator's edits), but
 * server-only BULK-imported docs are kept and server-added references are kept.
 */
export function mergeBulkEvidenceDocs(serverDocs: any[], clientDocs: any[]): any[] {
  const out = clientDocs.map((d) => d);
  const bySection = new Map<string, any>();
  for (const d of out) if (d?.sectionId) bySection.set(String(d.sectionId), d);
  for (const sd of serverDocs) {
    if (!sd?.bulkImported || !sd.sectionId) continue;
    const cd = bySection.get(String(sd.sectionId));
    if (!cd) {
      out.push(sd);
      continue;
    }
    const refs: Array<{ std: string; spec?: string }> = Array.isArray(cd.referencedBySpecs) ? [...cd.referencedBySpecs] : [];
    for (const r of Array.isArray(sd.referencedBySpecs) ? sd.referencedBySpecs : []) {
      if (!refs.some((x) => String(x.std) === String(r.std) && (x.spec || '') === (r.spec || ''))) refs.push(r);
    }
    if (refs.length) cd.referencedBySpecs = refs;
  }
  return out;
}

export async function saveReviewState(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  // UPSERT: if this submission has no aiReviewState yet (the import callback
  // never seeded it, or seeding failed), DON'T reject — initialize an empty
  // state and save into it. Previously this returned 409, which meant the
  // client's recovery autosave (it has the content, the server doesn't) could
  // never heal a never-seeded submission, leaving that content stranded in the
  // browser. All parsed/entered content must be able to reach the database.
  let state = (submission as any).aiReviewState;
  if (!state) {
    state = buildEmptyReviewState();
    (submission as any).aiReviewState = state;
  }
  const body = req.body || {};

  // ── DATA ISOLATION GUARD ────────────────────────────────────────────────
  // A submission's review state may ONLY hold content that originated from an
  // import of THIS submission. Every merged review item is stamped with its
  // `sourceImportId`; every import belongs to exactly one submission. Reject a
  // save whose items carry an import origin from a DIFFERENT submission — this
  // is what stops a stale browser store from bleeding one institution's parsed
  // document onto another submission (cross-institution data leak).
  const referencedImportIds = new Set<string>();
  const noteOrigin = (v: any) => {
    const id = v && (v.sourceImportId || v.importId);
    if (id) referencedImportIds.add(String(id));
  };
  for (const b of Object.values((body.buckets || {}) as Record<string, any>)) {
    (b?.narratives || []).forEach(noteOrigin);
    (b?.evidenceText || []).forEach(noteOrigin);
    (b?.evidenceFiles || []).forEach(noteOrigin);
  }
  (body.tags || []).forEach(noteOrigin);
  (body.cvs || []).forEach(noteOrigin);
  (body.evidenceDocs || []).forEach(noteOrigin);
  for (const b of Object.values((body.introductions || {}) as Record<string, any>)) {
    (b?.items || []).forEach(noteOrigin);
  }
  if (referencedImportIds.size > 0) {
    const validIds = [...referencedImportIds].filter((id) =>
      mongoose.Types.ObjectId.isValid(id)
    );
    const imports = validIds.length
      ? await SelfStudyImport.find({ _id: { $in: validIds } })
          .select('_id submissionId')
          .lean()
      : [];
    const foreign = imports.filter(
      (imp: any) => String(imp.submissionId) !== String(submission._id)
    );
    if (foreign.length > 0) {
      console.error(
        `[save-state BLOCKED — data isolation] submission ${submission._id} ` +
          `(institution ${(submission as any).institutionId}) received review content ` +
          `from foreign import(s) ${foreign
            .map((i: any) => `${i._id}->submission:${i.submissionId}`)
            .join(', ')} by user ${req.user?.id} (${req.user?.role}). Rejected.`
      );
      res.status(409).json({
        error:
          'This content does not belong to this submission and was blocked to protect ' +
          'institution data. Please reload the page before continuing.',
        code: 'CROSS_SUBMISSION_CONTENT_BLOCKED',
      });
      return;
    }
  }
  // Stamp the owner so the origin is auditable + future reads can double-check.
  (state as any).ownerSubmissionId = String(submission._id);
  (state as any).ownerInstitutionId = (submission as any).institutionId
    ? String((submission as any).institutionId)
    : null;
  // ────────────────────────────────────────────────────────────────────────

  // A long folder upload adds evidence docs SERVER-side batch by batch while the
  // coordinator may keep working in Review (each edit autosaves the browser's
  // copy). The browser's evidenceDocs list can be stale — never let it drop
  // bulk-imported docs it hasn't seen yet, and never drop folder links the
  // server added to a doc both sides have (references only grow here; removing
  // one goes through /evidence-doc-references).
  if (Array.isArray(body.evidenceDocs) && Array.isArray(state.evidenceDocs)) {
    body.evidenceDocs = mergeBulkEvidenceDocs(state.evidenceDocs, body.evidenceDocs);
  }

  // Coverage verdicts are SERVER-owned (only the coverage reviewer writes them;
  // the browser never computes one). A Review tab loaded before a coverage run
  // autosaves its stale copy of every bucket — that used to put back the old
  // verdict (or wipe the new one): Kennesaw 20.d "still red" after a re-check.
  if (body.buckets && typeof body.buckets === 'object' && state.buckets && typeof state.buckets === 'object') {
    for (const [k, b] of Object.entries(body.buckets as Record<string, any>)) {
      const srv = (state.buckets as any)[k];
      if (!srv || !b || typeof b !== 'object') continue;
      for (const f of COVERAGE_FIELDS) {
        if (srv[f] === undefined) delete b[f];
        else b[f] = srv[f];
      }
    }
  }

  let touched = 0;
  for (const f of SAVEABLE_FIELDS) {
    if (body[f] !== undefined) {
      state[f] = body[f];
      touched += 1;
    }
  }
  if (touched === 0) {
    res.status(400).json({ error: `provide at least one of: ${SAVEABLE_FIELDS.join(', ')}` });
    return;
  }
  state.lastUpdatedAt = new Date();
  // BUG FIX 2026-07-13 (prod: "Approve all → Standard didn't copy over") —
  // this used submission.save(), which rewrites the ENTIRE document from the
  // snapshot loaded at the top of this handler. save-state is fired on every
  // Approve; when it lands AFTER the concurrent set-approved materialize, its
  // stale narratives snapshot clobbered the just-written narratives (lost
  // update — exactly what wiped Standard 2). Write ONLY aiReviewState with an
  // atomic $set so narratives (and every other field) are never touched.
  //
  // Kennesaw 2026-12-06 — and it must not write the WHOLE aiReviewState either:
  // that snapshot also carries approvedIds. An edit's autosave that was still
  // running when the coordinator clicked Approve landed after set-approved and
  // put the old approved set back (10.b, 13.f, 21.j — each edited, approved,
  // then silently un-approved and missing from the Standards tab). Write only
  // the content fields this request carries; approvals belong to set-approved.
  const plainState =
    typeof (state as any)?.toObject === 'function' ? (state as any).toObject() : state;
  const hadState = !!(await Submission.exists({ _id: submission._id, aiReviewState: { $type: 'object' } }));
  const contentFields: Record<string, unknown> = {
    'aiReviewState.ownerSubmissionId': plainState.ownerSubmissionId,
    'aiReviewState.ownerInstitutionId': plainState.ownerInstitutionId,
    'aiReviewState.lastUpdatedAt': plainState.lastUpdatedAt,
  };
  for (const f of SAVEABLE_FIELDS) {
    if (body[f] !== undefined) contentFields[`aiReviewState.${f}`] = plainState[f];
  }
  await Submission.updateOne(
    { _id: submission._id },
    { $set: hadState ? contentFields : { aiReviewState: plainState } }
  );
  res.json({ ok: true, saved: touched });
}

/**
 * POST /api/submissions/:submissionId/review/set-approved
 *
 * Replace the whole approved-id set in one shot. Backs the Review surface's
 * Approve / Approve-all / Clear actions so a coordinator's "Reviewed" marks are
 * persisted to the DB (they previously lived only in the browser store and were
 * wiped on reload). Idempotent; dedups; clears with an empty array.
 */
function escapeHtml(s: string): string {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * IDEMPOTENT materialize — recompute the Self-Study editor from the currently
 * approved Review items. Replaces "Apply to editor": Approve / Approve-all now
 * move text straight into the editor. Idempotent because each spec's content is
 * RECOMPUTED as the concatenation of its approved items (replace, not append),
 * so re-running on every approve never duplicates. A spec with no approved
 * items is left untouched (un-approving the last item doesn't wipe prior work).
 *
 * Evidence files / CVs / syllabi / papers are materialized into the File
 * Library as SupportingEvidence, deduped by a `rev:<sectionId>` tag so repeated
 * runs don't create duplicate files.
 */
async function materializeApprovedToEditor(
  submission: any,
  userId: any
): Promise<Array<{ std: string; spec: string }>> {
  const state = submission.aiReviewState;
  // BUG FIX 2026-06-08: previously bailed when `state.buckets` was empty/missing.
  // A submission can have ONLY evidence (approved CVs / syllabi / papers) and no
  // narrative buckets — bailing here meant those evidence files were NEVER
  // materialized into SupportingEvidence (invisible to the editor + the AI eval).
  // Only bail when there's no review state at all; treat missing buckets as {}.
  if (!state) return [];
  const buckets = state.buckets || {};
  const approved = new Set<string>(state.approvedIds || []);
  const affected: Array<{ std: string; spec: string }> = [];

  // --- 1) narratives + supporting-evidence text → submission.narratives (Map) ---
  const bySpec = new Map<string, { std: string; spec: string; narr: Array<{ html: string; partN?: number; partText?: string; coversParts?: number[]; coversPartTexts?: string[] }>; ev: string[] }>();
  const slot = (std: string, spec: string) => {
    const k = `${std}.${spec}`;
    if (!bySpec.has(k)) bySpec.set(k, { std, spec, narr: [], ev: [] });
    return bySpec.get(k)!;
  };
  for (const bucket of Object.values(buckets) as any[]) {
    const std = bucket?.standardCode;
    const spec = bucket?.specCode;
    if (!std || !spec) continue;
    for (const it of bucket.narratives || []) {
      if (approved.has(it.sectionId)) {
        slot(std, spec).narr.push({
          html: it.htmlSnippet || `<p>${escapeHtml(it.snippet || '')}</p>`,
          partN: typeof it.partN === 'number' ? it.partN : undefined,
          partText: it.partText,
          coversParts: it.coversParts,
          coversPartTexts: it.coversPartTexts,
        });
      }
    }
    for (const it of bucket.evidenceText || []) {
      // "Import reminder — appendix reference" is a Review-only system note,
      // never editor text (Kennesaw 2026-12-07).
      if (isImportReminderItem(it)) continue;
      if (approved.has(it.sectionId)) {
        slot(std, spec).ev.push(it.htmlSnippet || `<p>${escapeHtml(it.snippet || '')}</p>`);
      }
    }
  }
  if (!submission.narratives) submission.narratives = new Map();
  // Kennesaw 2026-12-03 — un-approving must UNDO the approve: what Review put
  // into the editor comes back out when its last approved item is unchecked.
  // We remember a hash of exactly what was materialized per key; content the
  // coordinator has since edited in the editor (hash differs) is never cleared.
  const hashes: Record<string, string> = (state.materializedHashes = { ...(state.materializedHashes || {}) });
  const specHash = (v: any) => contentHash(`${v?.content || ''}\u0000${v?.supportingEvidenceText || ''}`);
  for (const { std, spec, narr, ev } of bySpec.values()) {
    if (narr.length === 0 && ev.length === 0) continue;
    const stdMap: Map<string, any> = submission.narratives.get(std) || new Map();
    const existing = stdMap.get(spec);
    const next = {
      // Numbered parts go under their own "4.a.2 …" heading, in official order.
      content: narr.length ? composeSpecNarrativeHtml(narr, std, spec) : existing?.content || '',
      supportingEvidenceText: ev.length ? ev.join('\n\n') : stripImportReminderHtml(existing?.supportingEvidenceText || ''),
      lastModified: new Date(),
      isComplete: existing?.isComplete ?? false,
      linkedDocuments: existing?.linkedDocuments || [],
    };
    stdMap.set(spec, next);
    hashes[`spec:${std}.${spec}`] = specHash(next);
    submission.narratives.set(std, stdMap);
    affected.push({ std, spec });
  }
  // Keys that were materialized before but have NO approved item now.
  for (const key of Object.keys(hashes)) {
    if (!key.startsWith('spec:')) continue;
    const [std, spec] = key.slice(5).split('.');
    if (bySpec.has(`${std}.${spec}`) && (bySpec.get(`${std}.${spec}`)!.narr.length || bySpec.get(`${std}.${spec}`)!.ev.length)) continue;
    const stdMap: Map<string, any> | undefined = submission.narratives.get(std);
    const existing = stdMap?.get(spec);
    if (existing && specHash(existing) === hashes[key]) {
      stdMap!.set(spec, { ...(existing.toObject ? existing.toObject() : existing), content: '', supportingEvidenceText: '', lastModified: new Date() });
      submission.narratives.set(std, stdMap);
      affected.push({ std, spec });
    }
    delete hashes[key];
  }
  submission.markModified('narratives');

  // --- 1b) approved INTRODUCTION items → documentIntroduction / standardIntroductions ---
  // BUG FIX 2026-06-09: materialize previously handled narratives + evidence +
  // CVs/docs but NOT Introduction items, so an approved Document/Standard
  // introduction was never written into the editor's Introduction section.
  // Mirror the narrative semantics: a key's content is the concatenation of its
  // approved intro items (replace, not append) so re-running is idempotent.
  const introsState = (state.introductions || {}) as Record<string, { items?: any[] }>;
  let introTouched = false;
  for (const [ik, ib] of Object.entries(introsState)) {
    // An empty draft (no text) never overwrites the editor's introduction.
    const approvedItems = (ib?.items || []).filter((it: any) => approved.has(it.sectionId) && introItemHasBody(it));
    const hk = `intro:${ik}`;
    const current: string =
      ik === 'document'
        ? submission.documentIntroduction || ''
        : ik.startsWith('standard-')
        ? (submission.standardIntroductions?.get?.(ik.slice('standard-'.length)) as string) || ''
        : '';
    let html: string;
    if (approvedItems.length === 0) {
      // Un-approved its last item: take back exactly what Review put there.
      if (!hashes[hk]) continue;
      const unchanged = contentHash(current) === hashes[hk];
      delete hashes[hk];
      if (!unchanged) continue;
      html = '';
    } else {
      html = approvedItems
        .map((it: any) => it.htmlSnippet || `<p>${escapeHtml(it.snippet || '')}</p>`)
        .join('\n<hr class="ai-import-merge"/>\n');
      hashes[hk] = contentHash(html);
    }
    if (ik === 'document') {
      submission.documentIntroduction = html;
      introTouched = true;
    } else if (ik.startsWith('standard-')) {
      const code = ik.slice('standard-'.length);
      if (!submission.standardIntroductions) submission.standardIntroductions = new Map<string, string>();
      (submission.standardIntroductions as Map<string, string>).set(String(code), html);
      introTouched = true;
    }
  }
  submission.markModified('aiReviewState');
  if (introTouched) {
    submission.markModified('documentIntroduction');
    submission.markModified('standardIntroductions');
  }

  // --- 2) approved evidence files / CVs / docs → SupportingEvidence ---
  //
  // 2026-06-07 (user-reported: "no evidence file should be invisible to the AI
  // evaluation; files must be findable; place them in the spec they belong to"):
  //  (a) We NO LONGER drop unassigned (un-routed) CVs / docs. Every approved
  //      evidence item now materializes so it is findable in the File Library.
  //      Routed items carry their (std, spec); un-routed items are saved with
  //      no code (the evaluator treats those as general submission evidence —
  //      see validationService — so they are still visible to every spec's AI
  //      evaluation rather than silently lost).
  //  (b) We store the actual evidence TEXT in `metadata.description` (and a
  //      short title in `description`). The evaluator reads that text, so the
  //      AI finally SEES the file content — previously it only got the title
  //      (e.g. "(data table)") and reported it couldn't see the evidence.
  //  (c) Existing records are now UPSERTED (not skipped): re-running set-approved
  //      heals records created before this fix (adds text + (std, spec) when the
  //      coordinator later assigns one), instead of leaving them content-less.
  const fileItems: Array<{ sectionId: string; std?: string; spec?: string; title: string; body: string; html?: string | null; kind: string; s3Key?: string; s3Bucket?: string; mimeType?: string; fileName?: string; fileSize?: number; aiText?: string }> = [];
  for (const bucket of Object.values(buckets) as any[]) {
    for (const it of bucket.evidenceFiles || []) {
      if (approved.has(it.sectionId)) {
        // Files are frequently tables — the real content lives in htmlSnippet;
        // `snippet` is just a "(data table)" placeholder. Prefer the richer one.
        const body = evidenceBodyText(it.htmlSnippet, it.snippet);
        fileItems.push({ sectionId: it.sectionId, std: bucket.standardCode, spec: bucket.specCode, title: it.heading || 'Evidence file', body, html: it.htmlSnippet, kind: 'file' });
      }
    }
  }
  for (const c of state.cvs || []) {
    if (approved.has(c.sectionId)) {
      const body = evidenceBodyText(c.htmlSnippet, c.snippet || c.fullText);
      fileItems.push({ sectionId: c.sectionId, std: c.resolvedStd || c.routing?.std, spec: c.resolvedSpec || c.routing?.spec, title: `${c.facultyName || 'Faculty'} — CV`, body, html: c.htmlSnippet, kind: 'cv' });
    }
  }
  for (const e of state.evidenceDocs || []) {
    if (!approved.has(e.sectionId)) continue;
    const body = evidenceBodyText(e.htmlSnippet, e.snippet || e.summary);
    const common = {
      title: e.title || 'Evidence document',
      body,
      html: e.htmlSnippet,
      kind: e.docSubKind || 'paper',
      // MCC appendix files arrive pre-sliced as native PDFs already in S3.
      // Carry the S3 handle + the HIDDEN extracted text (AI-eval only).
      s3Key: e.s3Key || undefined,
      s3Bucket: e.s3Bucket || undefined,
      mimeType: e.mimeType || undefined,
      fileName: e.fileName || undefined,
      fileSize: e.fileSize || undefined,
      aiText: (e as any).extractedText || undefined,
    };
    // THIRD PASS multi-link: materialize the file under EVERY spec its text
    // cites (referencedBySpecs), so each spec's File Library shows exactly the
    // documents it references — not just the first-citing spec. Falls back to
    // the single resolved routing (incl. 'introduction' / unassigned) when the
    // parser produced no multi-spec list (CVs, non-MCC docs, intro-only files).
    const specs: Array<{ std?: string; spec?: string }> =
      Array.isArray((e as any).referencedBySpecs) && (e as any).referencedBySpecs.length
        ? (e as any).referencedBySpecs.map((r: any) => ({
            std: String(r.std),
            // An 'introduction' reference has no substandard — must stay
            // undefined, NOT the literal string "undefined".
            spec: r.spec != null && r.spec !== '' ? String(r.spec) : undefined,
          }))
        : [{ std: e.resolvedStd || e.routing?.std, spec: e.resolvedSpec || e.routing?.spec }];
    for (const { std, spec } of specs) {
      // Distinct rev tag per (file, spec) so one appendix can appear under every
      // citing spec without colliding on the upsert key.
      const perSpecId = specs.length > 1 && std && spec ? `${e.sectionId}::${std}.${spec}` : e.sectionId;
      fileItems.push({ sectionId: perSpecId, std, spec, ...common });
    }
  }
  // Record a stat even when nothing matched, so the set-approved response can
  // distinguish "no approved evidence" from a materialization failure.
  (submission as any).__evidenceStats = { items: fileItems.length, created: 0, updated: 0, errors: 0, firstError: '' };
  if (fileItems.length === 0) return affected;

  // Per-item try/catch: one bad evidence item must NOT abort materialization of
  // the rest (the previous single wrapping try/catch silently dropped every
  // remaining item on the first failure). Stats are stashed on the submission so
  // the set-approved response can surface them.
  let _evCreated = 0;
  let _evUpdated = 0;
  let _evErrors = 0;
  let _evFirstError = '';
  // Files this pass actually added (or re-pointed at a new S3 object) — the
  // ONLY ones that need indexing. Every approve re-materializes ALL approved
  // files, so re-indexing the whole submission per click flooded cshse-ai
  // (Kennesaw 2026-12-07: ~300 files per click, requests aged past the 300s
  // HMAC window → 401 → every AI review failed and the queue stopped moving).
  const _toIndex: any[] = [];
  for (const fi of fileItems) {
    try {
      const tag = `rev:${fi.sectionId}`;
      // The AI evaluator reads `metadata.description` / `description` for the
      // evidence text — store the real body there so the file is visible to it.
      const bodyText = (fi.body || '').trim();

      // ── Native S3-backed file (MCC appendix PDF, OR a bulk-imported
      // pdf/docx/xlsx/pptx): keep the ORIGINAL file as-is — NOT flattened to a
      // synthesized .docx. The reader opens the real file (natively / via the
      // Office web viewer); the HIDDEN extracted text goes to
      // metadata.description so the AI evaluator can read the content.
      if (fi.s3Key && fi.mimeType) {
        const extByMime = (fi.mimeType || '').includes('spreadsheetml') ? '.xlsx'
          : (fi.mimeType || '').includes('presentationml') ? '.pptx'
          : (fi.mimeType || '').includes('wordprocessingml') ? '.docx'
          : (fi.mimeType || '').includes('pdf') ? '.pdf' : '';
        const nativeName = (fi.fileName || `${String(fi.title).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || 'evidence'}${extByMime}`);
        const aiText = (fi.aiText || bodyText || '').trim();
        const existingPdf: any = await SupportingEvidence.findOne({ submissionId: submission._id, tags: tag, isDeleted: false });
        const fileData = {
          filename: nativeName,
          originalName: nativeName,
          mimeType: fi.mimeType,
          size: fi.fileSize || 0,
          s3Key: fi.s3Key,
          s3Bucket: fi.s3Bucket,
          storageType: 's3' as const,
          uploadedAt: new Date(),
          uploadedBy: userId || submission.submitterId,
        };
        if (existingPdf) {
          const s3Changed = String(existingPdf.file?.s3Key || '') !== String(fi.s3Key);
          existingPdf.standardCode = fi.std || undefined;
          existingPdf.specCode = fi.spec || undefined;
          existingPdf.description = fi.title;
          existingPdf.metadata = { ...(existingPdf.metadata || {}), description: aiText };
          existingPdf.markModified('metadata');
          existingPdf.file = { ...(existingPdf.file || {}), ...fileData } as any;
          existingPdf.markModified('file');
          await existingPdf.save();
          if (s3Changed) _toIndex.push(existingPdf.toObject());
          _evUpdated += 1;
        } else {
          const createdEv: any = await SupportingEvidence.create({
            institutionId: submission.institutionId,
            submissionId: submission._id,
            uploadedBy: userId || submission.submitterId,
            standardCode: fi.std || undefined,
            specCode: fi.spec || undefined,
            evidenceType: 'document',
            file: fileData as any,
            description: fi.title,
            // HIDDEN AI-readable text (extracted/OCR); reader sees the file only.
            metadata: { description: aiText },
            versionNumber: 1, isCurrentVersion: true, isDeleted: false,
            linkedNarratives: [],
            tags: ['ai-import', 'native-file', `kind:${fi.kind}`, tag],
          });
          _toIndex.push(createdEv.toObject());
          _evCreated += 1;
        }
        if (fi.std && fi.spec) affected.push({ std: fi.std, spec: fi.spec });
        continue;
      }

      // Build the .docx with REAL tables when the source has them (evidence is
      // frequently tabular). Mammoth round-trips real Word tables back to <table>
      // so the File-Library preview is readable instead of a run-on paragraph.
      const children: any[] = [
        new Paragraph({ text: fi.title, heading: HeadingLevel.HEADING_1 }),
        ...evidenceDocxBlocks(fi.html, bodyText),
      ];
      const buffer = await Packer.toBuffer(new Document({ creator: 'CSHSE', title: fi.title, sections: [{ properties: {}, children }] }));
      const filename = `${String(fi.title).replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80) || 'evidence'}.docx`;
      const existing: any = await SupportingEvidence.findOne({ submissionId: submission._id, tags: tag, isDeleted: false });
      if (existing) {
        // Heal/upgrade an already-materialized record: refresh routing + text AND
        // regenerate the file so older flattened-table .docx files become readable
        // (real tables) on the next set-approved.
        existing.standardCode = fi.std || undefined;
        existing.specCode = fi.spec || undefined;
        existing.description = fi.title;
        existing.metadata = { ...(existing.metadata || {}), description: bodyText };
        existing.markModified('metadata');
        const ef = existing.file || {};
        existing.file = {
          ...ef,
          filename: ef.filename || filename,
          originalName: ef.originalName || filename,
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          size: buffer.byteLength, data: buffer.toString('base64'), encoding: 'base64',
          storageType: 'base64', uploadedAt: new Date(), uploadedBy: userId || submission.submitterId,
        };
        existing.markModified('file');
        await existing.save();
        _evUpdated += 1;
        if (fi.std && fi.spec) affected.push({ std: fi.std, spec: fi.spec });
        continue;
      }
      await SupportingEvidence.create({
        institutionId: submission.institutionId,
        submissionId: submission._id,
        uploadedBy: userId || submission.submitterId,
        standardCode: fi.std || undefined,
        specCode: fi.spec || undefined,
        evidenceType: 'document',
        file: {
          filename, originalName: filename,
          mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          size: buffer.byteLength, data: buffer.toString('base64'), encoding: 'base64',
          storageType: 'base64', uploadedAt: new Date(), uploadedBy: userId || submission.submitterId,
        } as any,
        description: fi.title,
        // AI-readable evidence text (the evaluator selects metadata.description).
        metadata: { description: bodyText },
        versionNumber: 1, isCurrentVersion: true, isDeleted: false,
        linkedNarratives: [],
        tags: ['ai-import', `kind:${fi.kind}`, tag],
      });
      _evCreated += 1;
      if (fi.std && fi.spec) affected.push({ std: fi.std, spec: fi.spec });
    } catch (itemErr: any) {
      _evErrors += 1;
      if (!_evFirstError) _evFirstError = `${fi.kind}:${itemErr?.message || itemErr}`.slice(0, 300);
      console.warn(`[materializeApprovedToEditor] evidence item ${fi.sectionId} failed (non-fatal):`, itemErr);
    }
  }
  (submission as any).__evidenceStats = {
    ...((submission as any).__evidenceStats || {}),
    items: fileItems.length, created: _evCreated, updated: _evUpdated, errors: _evErrors, firstError: _evFirstError,
  };
  // Index newly-materialized supporting files into the institution vector store
  // (fire-and-forget) so the coverage + validation evaluators can retrieve them.
  if (_toIndex.length > 0 && (submission as any).institutionId) {
    void indexEvidenceFiles(String((submission as any).institutionId), String(submission._id), _toIndex).catch(() => undefined);
  }
  return affected;
}

/**
 * Best-effort plain-text body for an evidence record. Prefers the structural
 * htmlSnippet (which carries the real table/cell content) over the short
 * `snippet` placeholder (often just "(data table)"). Strips tags, decodes a
 * few common entities, and collapses whitespace so the AI evaluator receives
 * readable content rather than markup.
 */
function evidenceBodyText(html?: string | null, fallback?: string | null): string {
  const stripped = (html || '')
    .replace(/<\s*(br|tr|\/p|\/div|\/li|\/h[1-6])\s*\/?>/gi, '\n')
    .replace(/<\s*(td|th)\b[^>]*>/gi, ' \t')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const fb = (fallback || '').trim();
  // Use the HTML-derived text when it's clearly richer than the placeholder
  // snippet (which is often "(data table)" / a couple of words).
  if (stripped.length > fb.length) return stripped;
  return fb || stripped;
}

function _cellText(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

const _TBL_BORDER = { style: BorderStyle.SINGLE, size: 1, color: '999999' } as const;

/** Parse one `<table>…</table>` HTML block into a real Word table. */
function _htmlTableToDocx(tableHtml: string): Table | null {
  const rows: TableRow[] = [];
  const trRe = /<tr\b[\s\S]*?<\/tr>/gi;
  let tr: RegExpExecArray | null;
  let maxCols = 0;
  const rawRows: string[][] = [];
  while ((tr = trRe.exec(tableHtml))) {
    const cells: string[] = [];
    const cellRe = /<(td|th)\b[\s\S]*?<\/\1>/gi;
    let c: RegExpExecArray | null;
    while ((c = cellRe.exec(tr[0]))) cells.push(_cellText(c[0]));
    if (cells.length) { rawRows.push(cells); maxCols = Math.max(maxCols, cells.length); }
  }
  if (rawRows.length === 0 || maxCols === 0) return null;
  for (const cells of rawRows) {
    // Pad short rows so every row has the same column count (valid OOXML table).
    while (cells.length < maxCols) cells.push('');
    rows.push(new TableRow({
      children: cells.map((t) => new TableCell({ children: [new Paragraph({ text: t })] })),
    }));
  }
  return new Table({
    rows,
    width: { size: 100, type: WidthType.PERCENTAGE },
    borders: {
      top: _TBL_BORDER, bottom: _TBL_BORDER, left: _TBL_BORDER, right: _TBL_BORDER,
      insideHorizontal: _TBL_BORDER, insideVertical: _TBL_BORDER,
    },
  });
}

/**
 * Build DOCX body blocks (paragraphs + REAL tables) for an evidence item.
 * Evidence items are frequently tables — rendering them as a flat paragraph
 * makes the File-Library preview unreadable. When `html` carries `<table>`s we
 * emit real Word tables (so mammoth round-trips them back to <table> in preview)
 * and paragraphs for the surrounding prose; otherwise we fall back to plain-text
 * paragraphs.
 */
function evidenceDocxBlocks(html?: string | null, fallbackText?: string): Array<Paragraph | Table> {
  const out: Array<Paragraph | Table> = [];
  const src = html || '';
  const pushProse = (chunk: string) => {
    const parts = chunk
      .replace(/<\/(p|div|h[1-6]|li|tr)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .split('\n')
      .map(_cellText)
      .filter(Boolean);
    for (const p of parts) out.push(new Paragraph({ text: p }));
  };

  if (/<table[\s>]/i.test(src)) {
    const re = /<table\b[\s\S]*?<\/table>/gi;
    let last = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(src))) {
      if (m.index > last) pushProse(src.slice(last, m.index));
      const t = _htmlTableToDocx(m[0]);
      if (t) out.push(t);
      last = re.lastIndex;
    }
    if (last < src.length) pushProse(src.slice(last));
  } else {
    // No HTML tables — split the readable text into paragraphs.
    for (const p of String(fallbackText || evidenceBodyText(html, fallbackText)).split(/\n\s*\n/)) {
      const t = p.trim();
      if (t) out.push(new Paragraph({ text: t }));
    }
  }
  if (out.length === 0) out.push(new Paragraph({ text: (fallbackText || '').trim() }));
  return out;
}

/**
 * Auto-run the AI evaluation for the specs whose editor content just changed,
 * so the final-editing step already has verdicts/suggestions — no manual
 * "Validate" click per spec. Fire-and-forget with a small concurrency cap so a
 * big "Approve all" doesn't flood the AI service; failures are swallowed (the
 * coordinator can still Validate manually).
 */
async function runAutoEvaluations(
  submission: any,
  affected: Array<{ std: string; spec: string }>
): Promise<{ requested: number; evaluated: number; error?: string }> {
  if (!affected || affected.length === 0) return { requested: 0, evaluated: 0 };
  // Bound how many we evaluate synchronously so a giant "Approve all" can't
  // hang the request indefinitely; the rest get evaluated on the next approve.
  const MAX_SYNC = 24;
  const todo = affected.slice(0, MAX_SYNC);
  try {
    const svc = new ValidationService();
    const getContent = (std: string, spec: string) => {
      const stdMap = submission.narratives?.get?.(std);
      const entry = stdMap?.get?.(spec);
      return entry?.content || '';
    };
    let evaluated = 0;
    const CONCURRENCY = 3;
    const PER_CALL_MS = 30_000;
    for (let i = 0; i < todo.length; i += CONCURRENCY) {
      const batch = todo.slice(i, i + CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map(({ std, spec }) =>
          Promise.race([
            svc.validateSection({
              submissionId: String(submission._id),
              standardCode: std,
              specCode: spec,
              narrativeText: getContent(std, spec),
              validationType: 'manual_save',
            }),
            new Promise((_, rej) => setTimeout(() => rej(new Error('eval-timeout')), PER_CALL_MS)),
          ])
        )
      );
      evaluated += results.filter((r) => r.status === 'fulfilled').length;
    }
    return { requested: todo.length, evaluated };
  } catch (err) {
    console.warn('[runAutoEvaluations] failed (non-fatal):', err);
    return { requested: todo.length, evaluated: 0, error: String(err).slice(0, 200) };
  }
}

export async function setApprovedIds(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const { approvedIds } = req.body || {};
  if (!Array.isArray(approvedIds)) {
    res.status(400).json({ error: 'approvedIds must be an array' });
    return;
  }
  const state = (submission as any).aiReviewState;
  if (!state) {
    res.status(409).json({ error: 'aiReviewState is empty' });
    return;
  }
  const clean = [...new Set(approvedIds.filter((x: unknown) => typeof x === 'string'))];
  const _before = { approvedIds: [...(state.approvedIds || [])], discardedIds: [...(state.discardedIds || [])] };
  state.approvedIds = clean;
  // Approving overrides a prior discard for the same id.
  state.discardedIds = (state.discardedIds || []).filter((id: string) => !clean.includes(id));
  state.lastUpdatedAt = new Date();
  (submission as any).markModified('aiReviewState');
  // Auto-apply: approving moves the text straight into the editor (replaces the
  // old separate "Apply to editor" button). Idempotent — safe on every call.
  const affected = await materializeApprovedToEditor(submission, req.user?.id);
  // Approving a numbered part's draft (4.a.2 …) approves that part, so the
  // rail's "n/4 parts" and the submit gate follow Review.
  syncPartApprovalsFromReview(submission, req.user?.id);
  // Write ONLY the review fields approving owns. Saving the whole aiReviewState
  // (Mixed) from this request's snapshot could put back the Review CONTENT a
  // concurrent save-state had just written (an edit made right before Approve).
  const approvalFields = {
    'aiReviewState.approvedIds': state.approvedIds,
    'aiReviewState.discardedIds': state.discardedIds,
    'aiReviewState.lastUpdatedAt': state.lastUpdatedAt,
    'aiReviewState.materializedHashes': state.materializedHashes || {},
  };
  (submission as any).unmarkModified('aiReviewState');
  await submission.save();
  await Submission.updateOne({ _id: submission._id }, { $set: approvalFields });
  await logReviewDecisions({ actor: actorFromRequest(req), submissionId: String(submission._id), state, before: _before, after: { approvedIds: state.approvedIds, discardedIds: state.discardedIds } });
  // 2026-06-09 — instead of synchronously evaluating up to 24 specs (which left
  // the rest un-evaluated), ENQUEUE every affected spec for background AI
  // evaluation. The worker drains the queue in batches so "Approve all" runs the
  // AI against EVERYTHING without blocking the request/UI.
  const evalQueued = await enqueueSpecsForEval(submission._id, affected.map((a) => `${a.std}.${a.spec}`));
  res.json({
    ok: true,
    approvedIds: state.approvedIds,
    specPartApprovals: (submission as any).specPartApprovals || {},
    evidence: (submission as any).__evidenceStats ?? null,
    evalQueued, // how many specs were (re)queued for background evaluation
  });
}

/** Specs (as "std.spec") that currently have non-empty narrative content. */
function specsWithContent(submission: any): string[] {
  const out: string[] = [];
  const narr = submission.narratives;
  if (!narr) return out;
  const stdEntries: Array<[string, any]> =
    narr instanceof Map ? Array.from(narr.entries()) : Object.entries(narr);
  for (const [std, specMap] of stdEntries) {
    const specEntries: Array<[string, any]> =
      specMap instanceof Map ? Array.from(specMap.entries()) : Object.entries(specMap || {});
    for (const [spec, entry] of specEntries) {
      if (((entry?.content as string) || '').trim()) out.push(`${std}.${spec}`);
    }
  }
  return out;
}

/** Merge spec keys into the submission's background eval queue (atomic). Exported for tests. */
export async function enqueueSpecsForEval(submissionId: any, keys: string[]): Promise<number> {
  const unique = [...new Set(keys.filter(Boolean))];
  if (unique.length === 0) return 0;

  // Read the pre-enqueue state FIRST so we grow the CUMULATIVE total by the number
  // of genuinely-new specs — never reset it from the current queue length.
  //
  // The old high-water-mark (`total = max(total, queue.length)`) silently forgot
  // specs the worker had already drained: approving a 2nd standard while the queue
  // still held un-drained items pushed `remaining` up WITHOUT crediting the
  // already-evaluated specs, so `done = total - remaining` went BACKWARDS
  // (user-reported: badge "6/71 reviewed" → "3/72" after approving another
  // standard). We instead track `total` as "cumulative specs ever queued in this
  // run" and only ever add the count of specs not already in the queue.
  const before: any = await Submission.findById(submissionId)
    .select('aiEvalQueue aiEvalQueueTotal');
  const beforeQueue: string[] = Array.isArray(before?.aiEvalQueue) ? before.aiEvalQueue : [];
  const beforeSet = new Set(beforeQueue);
  // Count only specs NOT already queued. Computed from the snapshot taken before
  // our write, so it's race-safe against the worker's concurrent $pull (which only
  // REMOVES items — correctly shrinking `remaining` and growing `done`).
  const added = unique.filter((k) => !beforeSet.has(k)).length;
  // An empty queue means either a brand-new run or one that fully drained
  // (doneAt stamped). Either way this is a FRESH run: the cumulative total
  // restarts at the number of specs we're adding (so done starts at 0/N).
  const freshRun = beforeQueue.length === 0;

  await Submission.updateOne(
    { _id: submissionId },
    {
      $addToSet: { aiEvalQueue: { $each: unique } },
      $set: { aiEvalQueueStartedAt: new Date() },
      $unset: { aiEvalQueueDoneAt: '' },
    }
  );

  const priorTotal = freshRun ? 0 : (before?.aiEvalQueueTotal || 0);
  const total = priorTotal + added;
  await Submission.updateOne({ _id: submissionId }, { $set: { aiEvalQueueTotal: total } });
  return unique.length;
}

/**
 * POST /api/submissions/:submissionId/review/evaluate-all
 * Queue EVERY spec-with-content for background AI evaluation ("Validate all").
 * Returns immediately; the worker drains the queue. Progress via /eval-progress.
 */
export async function evaluateAllSpecs(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const keys = specsWithContent(submission);
  await Submission.updateOne(
    { _id: submission._id },
    {
      $set: {
        aiEvalQueue: keys,
        aiEvalQueueTotal: keys.length,
        aiEvalQueueStartedAt: new Date(),
      },
      $unset: { aiEvalQueueDoneAt: '' },
    }
  );
  res.json({ ok: true, queued: keys.length });
}

/**
 * GET /api/submissions/:submissionId/review/eval-progress
 * Progress of the background AI-evaluation queue.
 */
export async function getEvalProgress(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const remaining = ((submission as any).aiEvalQueue || []).length;
  const total = (submission as any).aiEvalQueueTotal || 0;
  res.json({
    total,
    remaining,
    done: Math.max(0, total - remaining),
    running: remaining > 0,
    doneAt: (submission as any).aiEvalQueueDoneAt || null,
  });
}

/**
 * POST /api/submissions/:submissionId/review/split-item
 *
 * Move part of a card into another subspec. The parser sometimes dumps a whole
 * Standard's prose into its first subspec; the coordinator selects the text
 * that belongs elsewhere and moves it. This:
 *   1. trims the SOURCE item's content to the remainder (selection removed),
 *   2. creates a NEW item (the moved selection) in the target spec bucket.
 * Both halves live in aiReviewState, so the split survives reload + apply.
 *
 * body: { sourceSectionId, kind ('narratives'|'evidenceText'|'evidenceFiles'),
 *         remainderHtml, movedHtml, targetStd, targetSpec, newSectionId, heading }
 */
const BUCKET_KINDS = ['narratives', 'evidenceText', 'evidenceFiles'] as const;
type BucketKind = (typeof BUCKET_KINDS)[number];

function htmlToText(html: string): string {
  return String(html || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function splitReviewItem(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const {
    sourceSectionId,
    kind,
    remainderHtml,
    movedHtml,
    targetStd,
    targetSpec,
    newSectionId,
    heading,
  } = req.body || {};

  if (!sourceSectionId || typeof sourceSectionId !== 'string') {
    res.status(400).json({ error: 'sourceSectionId is required' });
    return;
  }
  if (!BUCKET_KINDS.includes(kind)) {
    res.status(400).json({ error: `kind must be one of ${BUCKET_KINDS.join(', ')}` });
    return;
  }
  if (!targetStd || !targetSpec) {
    res.status(400).json({ error: 'targetStd and targetSpec are required' });
    return;
  }
  if (!newSectionId || typeof newSectionId !== 'string') {
    res.status(400).json({ error: 'newSectionId is required' });
    return;
  }
  if (typeof movedHtml !== 'string' || !htmlToText(movedHtml)) {
    res.status(400).json({ error: 'movedHtml must contain text' });
    return;
  }

  const state = (submission as any).aiReviewState;
  if (!state || !state.buckets) {
    res.status(409).json({ error: 'aiReviewState is empty' });
    return;
  }

  // 1) Trim the source item to the remainder, wherever it lives.
  let sourceItem: any = null;
  for (const specKey of Object.keys(state.buckets)) {
    const bucket = state.buckets[specKey];
    if (!bucket) continue;
    for (const k of BUCKET_KINDS) {
      const hit = (bucket[k] || []).find((it: any) => it.sectionId === sourceSectionId);
      if (hit) {
        sourceItem = hit;
        hit.htmlSnippet = typeof remainderHtml === 'string' ? remainderHtml : hit.htmlSnippet;
        hit.snippet = htmlToText(remainderHtml ?? hit.snippet ?? '');
        hit.wordCount = hit.snippet ? hit.snippet.split(' ').length : 0;
        break;
      }
    }
    if (sourceItem) break;
  }
  if (!sourceItem) {
    res.status(404).json({ error: 'source item not found' });
    return;
  }

  // 2) Ensure the target bucket exists, then add the moved selection as a new item.
  const targetKey = `${targetStd}.${targetSpec}`;
  if (!state.buckets[targetKey]) {
    state.buckets[targetKey] = {
      standardCode: String(targetStd),
      specCode: String(targetSpec),
      standardTitle: '',
      specPrompt: '',
      narratives: [],
      evidenceText: [],
      evidenceFiles: [],
    };
  }
  const target = state.buckets[targetKey];
  const movedText = htmlToText(movedHtml);
  const newItem = {
    sectionId: newSectionId,
    heading: heading || `Moved from ${sourceSectionId}`,
    snippet: movedText,
    htmlSnippet: movedHtml,
    wordCount: movedText ? movedText.split(' ').length : 0,
    confidence: typeof sourceItem.confidence === 'number' ? sourceItem.confidence : 1,
    acceptState: 'pending',
    rationale: 'Moved here from another subspec by the coordinator.',
    sourceImportId: sourceItem.sourceImportId,
    sourceFilename: sourceItem.sourceFilename,
  };
  target[kind as BucketKind] = [...(target[kind as BucketKind] || []), newItem];

  // Provenance breadcrumb for the new item.
  state.itemSources = state.itemSources || {};
  if (state.itemSources[sourceSectionId]) {
    state.itemSources[newSectionId] = { ...state.itemSources[sourceSectionId] };
  }

  state.lastUpdatedAt = new Date();
  await persistAiReviewState(submission, state);
  res.json({ ok: true, newSectionId, targetKey });
}

/**
 * POST /api/submissions/:submissionId/review/finish
 *
 * CR-048 — "I've reviewed enough." Mark every still-untriaged draft
 * (neither approved nor already discarded) as discarded, i.e. an
 * explicit "not included in the self-study". Items stay in the state
 * (visible under a Discarded filter, individually un-discardable later),
 * but the unresolved count drops to zero so the workflow stops treating
 * Review as having pending work. Idempotent: a second call is a no-op.
 */
export async function finishReview(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const state = (submission as any).aiReviewState;
  if (!state) {
    res.status(409).json({ error: 'aiReviewState is empty' });
    return;
  }
  const _before = { approvedIds: [...(state.approvedIds || [])], discardedIds: [...(state.discardedIds || [])] };
  const approved = new Set<string>(state.approvedIds || []);
  const discarded = new Set<string>(state.discardedIds || []);
  let newlyDiscarded = 0;
  for (const id of collectAllSectionIds(state)) {
    if (!approved.has(id) && !discarded.has(id)) {
      discarded.add(id);
      newlyDiscarded++;
    }
  }
  state.discardedIds = Array.from(discarded);
  state.lastUpdatedAt = new Date();
  await persistAiReviewState(submission, state);
  await logReviewDecisions({ actor: actorFromRequest(req), submissionId: String(submission._id), state, before: _before, after: { approvedIds: state.approvedIds, discardedIds: state.discardedIds }, via: 'finish-review' });
  res.json({ ok: true, discardedIds: state.discardedIds, newlyDiscarded });
}

/**
 * POST /api/submissions/:submissionId/review/apply
 *
 * Read from aiReviewState filtered to approvedIds, push into the
 * Submission's narratives + standardIntroductions + supporting evidence,
 * via the existing applyAIImportCore. Empties the corresponding bits of
 * aiReviewState (approved items move out; un-approved items stay).
 */
export async function applyReviewState(
  req: AuthenticatedRequest,
  res: Response
): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const state = (submission as any).aiReviewState;
  if (!state) {
    res.status(409).json({ error: 'aiReviewState is empty — nothing to apply' });
    return;
  }
  const approvedSet = new Set<string>(state.approvedIds || []);
  if (approvedSet.size === 0) {
    res.status(400).json({ error: 'No items are approved yet' });
    return;
  }
  // Build an Apply payload from approved items only.
  const payload: any = {
    narratives: {},
    supportingEvidenceText: {},
    supportingEvidenceFiles: [],
    importTags: [],
    placeholderSections: [],
    introductions: {},
    evidenceDocs: [],
    cvs: [],
    idempotencyKey: `review-apply-${submission._id}-${Date.now().toString(36)}`,
    globalMergeMode: req.body?.mergeMode || 'merge',
    perSpecResolution: req.body?.perSpecResolution || {}
  };

  for (const [specKey, bucket] of Object.entries(state.buckets || {})) {
    const b: any = bucket;
    const std = b.standardCode;
    const spec = b.specCode;
    // Every approved narrative of the spec (one per numbered part after the
    // part split) — previously each overwrote the last, keeping only one.
    const approvedNarr = (b.narratives || []).filter((item: any) => approvedSet.has(item.sectionId));
    if (approvedNarr.length) {
      payload.narratives[std] = payload.narratives[std] || {};
      payload.narratives[std][spec] = {
        content:
          approvedNarr.length === 1 && !approvedNarr[0].partN
            ? approvedNarr[0].snippet || ''
            : composeSpecNarrativeHtml(
                approvedNarr.map((item: any) => ({
                  html: item.htmlSnippet || `<p>${escapeHtml(item.snippet || '')}</p>`,
                  partN: typeof item.partN === 'number' ? item.partN : undefined,
                  partText: item.partText,
                  coversParts: item.coversParts,
                  coversPartTexts: item.coversPartTexts,
                })),
                String(std),
                String(spec)
              ),
        mode: 'merge'
      };
    }
    for (const item of (b.evidenceText || [])) {
      if (!approvedSet.has(item.sectionId)) continue;
      if (isImportReminderItem(item)) continue;
      payload.supportingEvidenceText[std] = payload.supportingEvidenceText[std] || {};
      payload.supportingEvidenceText[std][spec] = {
        text: item.snippet || '',
        mode: 'merge'
      };
    }
    for (const item of (b.evidenceFiles || [])) {
      if (!approvedSet.has(item.sectionId)) continue;
      payload.supportingEvidenceFiles.push({
        std,
        spec,
        sectionId: item.sectionId,
        title: item.heading || item.sectionId
      });
    }
    void specKey;
  }
  // Introductions — write approved items to per-key intro buckets.
  for (const [introKey, ib] of Object.entries(state.introductions || {})) {
    const items = ((ib as any).items || []).filter((it: any) => approvedSet.has(it.sectionId));
    if (items.length === 0) continue;
    // Aggregate the approved items into one HTML blob per intro key,
    // mirroring the wizard's apply payload shape.
    const content = items.map((it: any) => (it.htmlSnippet || it.snippet || '')).join('\n\n');
    payload.introductions[introKey] = {
      scope: introKey === 'document' ? 'document' : 'standard',
      standardCode: introKey === 'document' ? null : introKey.replace(/^standard-/, ''),
      content
    };
  }
  // CVs + evidenceDocs ride the existing per-import apply path; we
  // pass through only the approved ones so the editor's supporting
  // file library lands the right set.
  payload.cvs = (state.cvs || []).filter((c: any) => approvedSet.has(c.sectionId));
  payload.evidenceDocs = (state.evidenceDocs || []).filter((e: any) =>
    approvedSet.has(e.sectionId)
  );

  // applyAIImportCore wants an importRecord; build a minimal proxy that
  // carries the bits the core reads (aiStatus + aiLastIdempotencyKey +
  // aiTags + aiPlaceholderSections + aiIntroductions + aiCVs +
  // aiEvidenceDocs + aiCompletedAt + save()).
  const proxyImport: any = {
    _id: new mongoose.Types.ObjectId(),
    submissionId: submission._id,
    aiStatus: 'parsed',
    aiAppliedCounts: undefined,
    aiLastIdempotencyKey: undefined,
    aiTags: [],
    aiPlaceholderSections: [],
    aiErrors: [],
    async save() {
      // No-op: we don't persist this proxy — Submission writes carry the
      // applied state. The core's importRecord.save() calls fall here
      // and intentionally do nothing.
    },
    markModified(_path: string): void {
      // No-op: the proxy is in-memory only; nothing to flag dirty.
    }
  };

  const useTransaction = process.env.MONGO_SUPPORTS_TRANSACTIONS === 'true';
  const session = useTransaction ? await mongoose.startSession() : null;
  if (session) session.startTransaction();
  try {
    const result = await applyAIImportCore({
      importRecord: proxyImport,
      payload,
      userId: req.user?.id || req.user?._id,
      session,
      externalSession: !!session
    });
    if (result.ok === false) {
      if (session) {
        try { await session.abortTransaction(); } catch { /* ignore */ }
      }
      res.status(result.httpStatus ?? 500).json({
        ok: false,
        status: result.status,
        error: result.error
      });
      return;
    }
    // After apply: drop the approved items from aiReviewState so they
    // don't re-apply on the next click. Remaining items (un-approved
    // OR discarded) stay so the PC can keep working on them.
    for (const specKey of Object.keys(state.buckets || {})) {
      const b: any = state.buckets[specKey];
      if (!b) continue;
      b.narratives = (b.narratives || []).filter((it: any) => !approvedSet.has(it.sectionId));
      b.evidenceText = (b.evidenceText || []).filter((it: any) => !approvedSet.has(it.sectionId));
      b.evidenceFiles = (b.evidenceFiles || []).filter((it: any) => !approvedSet.has(it.sectionId));
    }
    for (const introKey of Object.keys(state.introductions || {})) {
      state.introductions[introKey].items = (state.introductions[introKey].items || []).filter(
        (it: any) => !approvedSet.has(it.sectionId)
      );
    }
    state.cvs = (state.cvs || []).filter((c: any) => !approvedSet.has(c.sectionId));
    state.evidenceDocs = (state.evidenceDocs || []).filter(
      (e: any) => !approvedSet.has(e.sectionId)
    );
    // Approved-then-applied items leave both lists; itemSources keeps
    // the provenance breadcrumb for the audit log even after apply.
    for (const sid of approvedSet) {
      // remove from approvedIds; leave discardedIds untouched (already
      // mutually exclusive with approved).
      state.approvedIds = (state.approvedIds || []).filter((id: string) => id !== sid);
    }
    state.lastUpdatedAt = new Date();
    (submission as any).markModified('aiReviewState');
    await submission.save(session ? { session } : {});
    if (session) await session.commitTransaction();
    res.json({
      ok: true,
      status: result.status,
      appliedCounts: result.appliedCounts
    });
  } catch (err: any) {
    if (session) {
      try { await session.abortTransaction(); } catch { /* ignore */ }
    }
    res.status(500).json({ ok: false, error: err?.message || String(err) });
  } finally {
    if (session) await session.endSession();
  }
}

// ============================================================================
// Bulk supporting-evidence import (drag-and-drop many files into the Review)
// ============================================================================

/** Infer a proper MIME from the filename when the client sent a generic one. */
function normalizeMime(mime: string, filename: string): string {
  const m = (mime || '').toLowerCase();
  if (m && m !== 'application/octet-stream' && m !== 'binary/octet-stream') return mime;
  const ext = (filename.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  const byExt: Record<string, string> = {
    pdf: 'application/pdf',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
    webp: 'image/webp', tif: 'image/tiff', tiff: 'image/tiff',
  };
  return byExt[ext] || mime || 'application/octet-stream';
}

/** Strip HTML → plain text for reference matching. */
export function htmlToPlain(html?: string | null): string {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Collect every (standardCode, specCode, plain-text) tuple the coordinator has
 * imported — from the in-review buckets/introductions AND the applied
 * narratives/standardIntroductions — so we can reference-match a dropped file
 * against whatever the self-study actually says.
 */
export function gatherNarrativeTuples(submission: any): NarrativeTuple[] {
  const tuples: NarrativeTuple[] = [];
  const push = (std?: string, spec?: string, text?: string) => {
    const t = (text || '').trim();
    if (std && t) tuples.push({ standardCode: String(std), specCode: spec ? String(spec) : undefined, content: t });
  };

  const state = submission.aiReviewState || {};
  // In-review buckets (pre-Apply).
  for (const bucket of Object.values(state.buckets || {}) as any[]) {
    const parts: string[] = [];
    for (const it of [...(bucket?.narratives || []), ...(bucket?.evidenceText || [])]) {
      parts.push(it.htmlSnippet ? htmlToPlain(it.htmlSnippet) : it.snippet || '');
    }
    push(bucket?.standardCode, bucket?.specCode, parts.join(' \n '));
  }
  // In-review introductions (keyed e.g. `_intro:standard-2`).
  for (const [key, ib] of Object.entries(state.introductions || {}) as any[]) {
    const items = (ib?.items || []) as any[];
    const text = items.map((it) => (it.htmlSnippet ? htmlToPlain(it.htmlSnippet) : it.snippet || '')).join(' \n ');
    const m = String(key).match(/standard-(\d+)/);
    if (m) push(m[1], undefined, text);
  }

  // Applied narratives (post-Apply) — Mongoose nested Maps.
  const narr = submission.narratives;
  if (narr && typeof narr.forEach === 'function') {
    narr.forEach((specMap: any, std: string) => {
      if (specMap && typeof specMap.forEach === 'function') {
        specMap.forEach((val: any, spec: string) => push(std, spec, htmlToPlain(val?.content)));
      }
    });
  }
  const intros = submission.standardIntroductions;
  if (intros && typeof intros.forEach === 'function') {
    intros.forEach((val: any, std: string) => push(std, undefined, htmlToPlain(val)));
  }

  return tuples;
}

/**
 * POST /api/submissions/:submissionId/review/bulk-evidence
 * multipart: files[] (up to 30). For each file:
 *   1. store the ORIGINAL file to S3 (native format preserved),
 *   2. create a SupportingEvidence row immediately (unassigned) so it appears
 *      in the File Library right away — the Approve button only stamps the
 *      (standard, spec) later,
 *   3. extract its text + suggest a (standard, sub-spec) by reference-matching
 *      the imported narratives and the AI placement matcher,
 *   4. add it to aiReviewState.evidenceDocs so it shows in the Review Evidence
 *      rail with its suggestion pre-filled.
 * Returns the added docs (with suggestions) so the client can refresh the rail.
 */
export async function bulkAddEvidence(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const files = (req as any).files as Express.Multer.File[] | undefined;
  if (!files || files.length === 0) {
    const skipped = ((req as any).skippedFiles || []) as Array<{ fileName: string; reason: string }>;
    if (skipped.length) { res.status(400).json({ error: 'None of the selected files can be uploaded.', skipped }); return; }
    res.status(400).json({ error: 'No files uploaded (field name must be "files").' });
    return;
  }
  if (!isS3Configured()) {
    res.status(503).json({ error: 'File storage (S3) is not configured on this server.' });
    return;
  }

  const userId = req.user?.id || req.user?._id;
  const institutionId = submission.institutionId;
  const programLevel = String(submission.programLevel || 'bachelors');
  const bucketName = process.env.AWS_S3_BUCKET_NAME || '';

  // One narrative snapshot for the whole batch (cheap, avoids re-gathering).
  const narratives = gatherNarrativeTuples(submission);

  // Ensure a review-state object exists (a submission may have only evidence).
  let state = (submission as any).aiReviewState;
  if (!state || typeof state !== 'object') {
    state = buildEmptyReviewState();
    (submission as any).aiReviewState = state;
  }
  if (!Array.isArray(state.evidenceDocs)) state.evidenceDocs = [];

  // Bounded-concurrency processing — a folder drop can be 20+ files and each may
  // call the AI classifier + extractor, so serial awaits would time out. Order is
  // preserved in the response.
  const CONCURRENCY = 5;
  const results: Array<{ doc: any; summary: any } | null> = new Array(files.length).fill(null);
  const errors: Array<any | null> = new Array(files.length).fill(null);

  // Relative folder paths, parallel to files[] (sent by the folder-aware client
  // as a JSON array). "Evidence/Standard 13/x.pdf" files x under Standard 13.
  let relPaths: string[] = [];
  try {
    const raw = (req.body as any)?.paths;
    const arr = typeof raw === 'string' ? JSON.parse(raw) : Array.isArray(raw) ? raw : [];
    if (Array.isArray(arr)) relPaths = arr.map((x: any) => String(x || ''));
  } catch { relPaths = []; }
  const pathOf = (i: number, f: Express.Multer.File): string => {
    const rp = relPaths[i];
    // Only trust a path whose last segment IS this file (order safety).
    return rp && rp.split(/[\\/]/).pop() === f.originalname ? rp : f.originalname;
  };

  // The self-study document itself usually sits in the delivered folder (ETSU:
  // "Draft for Submission.docx" at the root AND in a working-copy subfolder).
  // It is already imported as the narrative — don't file it as evidence.
  const importedDocNames = new Set<string>(
    (await SelfStudyImport.find({ submissionId: submission._id }).select('originalFilename').lean())
      .map((i: any) => String(i.originalFilename || '').toLowerCase())
      .filter(Boolean)
  );

  // The same file (name+size) twice in ONE batch — the 2nd waits for the 1st,
  // then takes the duplicate path (adds a link) instead of a racing 2nd upload.
  const inFlight = new Map<string, Promise<unknown>>();

  // Review-rail docs this request adds or changes — only these are written back.
  const touchedDocIds = new Set<string>();
  const hadState = !!(submission as any).aiReviewState && typeof (submission as any).aiReviewState === 'object' && !!(submission as any).aiReviewState.buckets;

  // Link an already-uploaded file to one more standard (a same-file copy that
  // sits in another standard's folder). Updates its review-rail references so
  // Approve materializes it under every standard folder it was delivered in.
  const linkExisting = (evidenceId: string, ref: { std: string; spec?: string }): boolean => {
    const d = (state.evidenceDocs || []).find((x: any) => String(x.fileId || '') === evidenceId);
    if (!d) return false;
    const refs: Array<{ std: string; spec?: string }> = Array.isArray(d.referencedBySpecs) ? d.referencedBySpecs : [];
    if (!refs.length && (d.resolvedStd || d.routing?.std)) refs.push({ std: String(d.resolvedStd || d.routing?.std), spec: d.resolvedSpec || d.routing?.spec || undefined });
    if (refs.some((r) => r.std === ref.std && (r.spec || '') === (ref.spec || ''))) { d.referencedBySpecs = refs; return true; }
    refs.push(ref);
    d.referencedBySpecs = refs;
    if (!d.resolvedStd) { d.resolvedStd = ref.std; d.resolvedSpec = ref.spec; d.routing = { std: ref.std, spec: ref.spec, source: 'suggestion' }; }
    d.alsoInFolders = [...(d.alsoInFolders || []), ref.std];
    touchedDocIds.add(d.sectionId);
    return true;
  };

  // Multer hands us latin1-decoded names ("â\u0080\u0093" for "–"); fix once.
  for (const f of files) f.originalname = fixLatin1Filename(f.originalname);
  const processOne = async (f: Express.Multer.File, relPath: string): Promise<{ doc: any; summary: any }> => {
      const sectionId = `bulk-${uuidv4()}`;
      const title = titleFromFilename(f.originalname);
      if (importedDocNames.has(f.originalname.toLowerCase())) {
        return { doc: null, summary: { fileName: f.originalname, sourcePath: relPath, skippedSelfStudy: true,
          error: 'This is your imported self-study document — not added as supporting evidence.' } };
      }
      const folderHit = folderStandardFromPath(relPath);
      const dupKey = `${f.originalname}::${f.size}`;
      const prior = inFlight.get(dupKey);
      let release: () => void = () => undefined;
      if (prior) await prior.catch(() => undefined);
      else inFlight.set(dupKey, new Promise<void>((r) => { release = r; }));
      try {

      // Duplicate guard — the SAME file (name + size) already in this
      // self-study's library is not uploaded again (a retry must not pile up
      // hidden versions). Reported back so the coordinator sees it.
      const dup: any = await SupportingEvidence.findOne({
        submissionId: submission._id,
        isDeleted: { $ne: true },
        isCurrentVersion: { $ne: false },
        'file.originalName': f.originalname,
        'file.size': f.size,
      }).select('_id standardCode specCode').lean();
      if (dup) {
        // Same file delivered in ANOTHER standard's folder → it is evidence for
        // that standard too: link it there instead of silently dropping it.
        const differs = folderHit && !(String(dup.standardCode || '') === folderHit.std && (!folderHit.spec || dup.specCode === folderHit.spec));
        const linked = differs ? linkExisting(String(dup._id), { std: folderHit!.std, spec: folderHit!.spec }) : false;
        return { doc: null, summary: { fileName: f.originalname, sourcePath: relPath, duplicateOf: String(dup._id), placedStd: dup.standardCode || null, placedSpec: dup.specCode || null,
          alsoLinkedTo: linked ? { std: folderHit!.std, spec: folderHit!.spec || null } : null,
          note: linked ? `Already in your File Library — also linked to Standard ${folderHit!.std}${folderHit!.spec ? '.' + folderHit!.spec : ''} (from folder "${folderHit!.folder}").` : 'Already in your File Library — not uploaded again.' } };
      }

      // `.url` internet shortcut → LINK evidence (no file bytes to store).
      if (/\.url$/i.test(f.originalname)) {
        const href = (f.buffer.toString('utf8').match(/^\s*URL\s*=\s*(\S+)/im) || [])[1];
        if (!href || !/^https?:\/\//i.test(href)) throw new Error('This shortcut has no web address (URL=…) inside.');
        const { best, suggestions } = await suggestStandardForFile({ title, filename: f.originalname, text: '', narratives, programLevel, institutionId: String(institutionId) });
        const placeNow = !!(best && best.source === 'filename' && best.confidence >= 0.9);
        const ev = await SupportingEvidence.create({
          institutionId, submissionId: submission._id, uploadedBy: userId || submission.submitterId,
          ...(placeNow ? { standardCode: best!.standardCode, ...(best!.specCode ? { specCode: best!.specCode } : {}) } : {}),
          evidenceType: 'url',
          url: { href, title, addedBy: userId || submission.submitterId, addedAt: new Date() },
          description: title, versionNumber: 1, isCurrentVersion: true, isDeleted: false, linkedNarratives: [],
          tags: ['ai-import', 'bulk-import', 'link-shortcut'],
        });
        return { doc: null, summary: { sectionId, fileName: f.originalname, fileId: String(ev._id), link: href,
          placedStd: placeNow ? best!.standardCode : null, placedSpec: placeNow ? best!.specCode || null : null,
          aiSuggestionRationale: best ? best.rationale : (suggestions[0] ? 'Not confident — please assign.' : 'Could not determine a standard — please assign.') } };
      }
      const mime = normalizeMime(f.mimetype, f.originalname);
      const versionId = uuidv4();
      const s3Key = generateS3Key(String(institutionId), versionId, f.originalname);
      const { bucket } = await uploadFile(s3Key, f.buffer, mime);

      // Extract text (best-effort) for suggestion + hidden AI-eval body.
      // CSV / plain text: read directly (the ai-service extractor has no csv path).
      const extracted = /\.(csv|txt)$/i.test(f.originalname) || /^text\//.test(mime)
        ? { text: f.buffer.toString('utf8').slice(0, 200_000), error: undefined as string | undefined }
        // No retry here: a slow upload request trips the proxy's 100s limit
        // (prod 524). Files left without text are filled by fill-missing-text.
        : await extractFileText({ s3Key, s3Bucket: bucket, mimeType: mime, filename: f.originalname });
      const text = stripGlyphNames(extracted.text || '');

      // A curriculum matrix is kept in the File Library but is NOT part of the
      // self-study: never suggested/filed under a Standard, never indexed, never
      // put on the review rail (the model's pre-save hook tags + un-assigns it).
      if (isCurriculumMatrixDocument({ file: { originalName: f.originalname } }, text)) {
        const ev = await SupportingEvidence.create({
          institutionId,
          submissionId: submission._id,
          uploadedBy: userId || submission.submitterId,
          evidenceType: (mime || '').startsWith('image/') ? 'image' : 'document',
          file: {
            filename: f.originalname, originalName: f.originalname, mimeType: mime, size: f.size,
            s3Key, s3Bucket: bucket, storageType: 's3', uploadedAt: new Date(), uploadedBy: userId || submission.submitterId,
          },
          description: title,
          ...(text ? { extractedText: text.slice(0, STORED_TEXT_CAP) } : {}),
          ...(relPath !== f.originalname ? { metadata: { sourcePath: relPath } } : {}),
          versionNumber: 1, isCurrentVersion: true, isDeleted: false, linkedNarratives: [],
          tags: ['ai-import', 'bulk-import', CURRICULUM_MATRIX_EXCLUDED_TAG],
        });
        return { doc: null, summary: { fileName: f.originalname, sourcePath: relPath, fileId: String(ev._id),
          excludedCurriculumMatrix: true, placedStd: null, placedSpec: null,
          note: 'Curriculum matrix — kept in your File Library but not part of the self-study (not indexed or evaluated).' } };
      }

      // Suggest a placement (reference-match + semantic).
      const sugg = await suggestStandardForFile({
        title,
        filename: f.originalname,
        text,
        narratives,
        programLevel,
        institutionId: String(institutionId),
        // Folder already names the standard → no AI topic call (a 380-file
        // ETSU folder took ~30 min mostly waiting on the classifier).
        skipSemantic: !!folderHit,
      });
      const suggestions = sugg.suggestions;
      let best = sugg.best;
      // The FOLDER the coordinator filed it in ("Standard 13/") is as explicit
      // as a filename — it wins over a topic guess. An explicit standard in the
      // filename itself still wins over the folder (it is more specific); the
      // folder's standard is then kept as an extra reference below.
      if (folderHit && !(best && best.source === 'filename')) {
        best = {
          standardCode: folderHit.std,
          specCode: folderHit.spec || (best && best.standardCode === folderHit.std ? best.specCode : undefined),
          confidence: 0.92,
          source: 'filename',
          rationale: `Delivered in the folder "${folderHit.folder}"`,
        };
      }

      // Create the SupportingEvidence row NOW (unassigned) so it's already in
      // the File Library; the rev tag is the upsert key set-approved uses later.
      const evTag = `rev:${sectionId}`;
      // When the FILENAME itself declares the placement (Standard/Std/4.b, or an
      // appendix the self-study maps to a standard), file it there NOW so it
      // shows under the right standard in the File Library at once. Weaker
      // (topic) guesses still wait for the coordinator's Approve.
      const placeNow = !!(best && best.source === 'filename' && best.confidence >= 0.9);
      const ev = await SupportingEvidence.create({
        institutionId,
        submissionId: submission._id,
        uploadedBy: userId || submission.submitterId,
        ...(placeNow ? { standardCode: best!.standardCode, ...(best!.specCode ? { specCode: best!.specCode } : {}) } : {}),
        // otherwise no standardCode/specCode yet — Approve stamps it.
        evidenceType: (mime || '').startsWith('image/') ? 'image' : 'document',
        file: {
          filename: f.originalname,
          originalName: f.originalname,
          mimeType: mime,
          size: f.size,
          s3Key,
          s3Bucket: bucket,
          storageType: 's3',
          uploadedAt: new Date(),
          uploadedBy: userId || submission.submitterId,
        },
        description: title,
        // hidden extracted text — the AI evaluator reads metadata.description.
        // sourcePath = where it sat in the coordinator's delivered folder tree.
        metadata: { description: text.slice(0, STORED_TEXT_CAP), ...(relPath !== f.originalname ? { sourcePath: relPath } : {}) },
        versionNumber: 1,
        isCurrentVersion: true,
        isDeleted: false,
        linkedNarratives: [],
        tags: ['ai-import', 'bulk-import', evTag],
      });

      // Index the new file's content into the evidence vector DB (best-effort,
      // fire-and-forget so the upload response isn't blocked).
      void indexEvidenceFile(String(institutionId), String(submission._id), ev).catch(() => undefined);
      // A "links" document (e.g. SYLLABI LINKS.docx): read the linked pages
      // too, so the evaluator sees the syllabi, not just their URLs.
      if (isLinkListEvidence(ev)) void fetchLinkedPagesForEvidence(ev).catch((e) => console.warn('[linked-pages]', e?.message || e));

      // Detect a syllabus by name so the rail groups it correctly.
      // …or by its delivered folder ("CSHSE EVIDENCE AND LINKS/Syllabi/…").
      const isSyllabus = /syllab|course outline/i.test(f.originalname) || /(^|\/)[^/]*syllab[^/]*\//i.test(relPath);
      const doc: any = {
        sectionId,
        docSubKind: isSyllabus ? 'syllabus' : 'paper',
        title,
        sourceFilename: f.originalname,
        fileName: f.originalname,
        s3Key,
        s3Bucket: bucket,
        mimeType: mime,
        fileSize: f.size,
        fileId: String(ev._id),
        pageCountEstimate: 0,
        imageCount: 0,
        summary: text ? text.slice(0, 400) : title,
        extractedText: text.slice(0, STORED_TEXT_CAP),
        // Pre-fill the routing dropdowns with the best suggestion (accept-as-is
        // or override) ONLY when the matcher was confident. A weak/ambiguous
        // match leaves the file UNASSIGNED (it's already in the library) with
        // its closest guesses shown — better than a confident wrong route.
        resolvedStd: best?.standardCode,
        resolvedSpec: best?.specCode,
        routing: best ? { std: best.standardCode, spec: best.specCode, source: 'suggestion' } : undefined,
        // Suggestion metadata for the rationale line + alternates.
        aiSuggestions: suggestions.slice(0, 3),
        aiSuggestionRationale: best
          ? best.rationale
          : suggestions.length
          ? `Not confident enough to auto-assign — please choose. Closest guesses: ${suggestions
              .slice(0, 2)
              .map((s) => `Std ${s.standardCode}${s.specCode ? '.' + s.specCode : ''} (${Math.round(s.confidence * 100)}%)`)
              .join(', ')}`
          : 'Could not determine a standard from the file — please assign it.',
        aiSuggestionConfidence: best?.confidence,
        // RULE: also link the file to every specification IT cites in its own
        // content (Standard N mentions), in addition to the suggested placement,
        // so the AI evaluator reads it for each of those specs. Several links.
        referencedBySpecs: (() => {
          const cited = new Set<string>();
          for (const m of text.matchAll(/\bStandard\s*#?\s*(\d{1,2})\b/g)) {
            const n = parseInt(m[1], 10);
            if (n >= 1 && n <= 30) cited.add(String(n));
          }
          const refs: Array<{ std: string; spec?: string }> = [];
          if (best?.standardCode) refs.push({ std: best.standardCode, spec: best.specCode });
          // Every other spec the self-study cites this file in (appendix item /
          // exact title) — so the evaluator reads it for each of them.
          for (const c of best?.alsoCitedIn || []) {
            if (!refs.some((r) => r.std === c.standardCode && r.spec === c.specCode)) refs.push({ std: c.standardCode, spec: c.specCode });
          }
          // The folder's standard, when the filename named a different one.
          if (folderHit && !refs.some((r) => r.std === folderHit.std)) refs.push({ std: folderHit.std, spec: folderHit.spec });
          for (const std of [...cited].sort((a, b) => Number(a) - Number(b))) {
            if (std !== best?.standardCode) refs.push({ std, spec: undefined });
          }
          return refs;
        })(),
        bulkImported: true,
        ...(relPath !== f.originalname ? { sourcePath: relPath } : {}),
      };
      // Into the review rail NOW (not after the batch) so a same-file copy later
      // in this batch can link onto it.
      state.evidenceDocs.push(doc);
      touchedDocIds.add(sectionId);
      return {
        doc,
        summary: { ...doc, extractedText: undefined, extractedTextChars: text.length, extractError: extracted.error,
          placedStd: placeNow ? best!.standardCode : null, placedSpec: placeNow ? best!.specCode || null : null },
      };
      } finally {
        release();
      }
  };

  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      if (i >= files.length) return;
      try {
        results[i] = await processOne(files[i], pathOf(i, files[i]));
      } catch (err: any) {
        console.error('[bulkAddEvidence] failed for', files[i].originalname, err?.message || err);
        errors[i] = { sectionId: null, fileName: files[i].originalname, error: err?.message || String(err) };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, files.length) }, () => worker()));

  const added: any[] = [];
  for (let i = 0; i < files.length; i++) {
    if (results[i]) {
      added.push(results[i]!.summary);
    } else if (errors[i]) {
      added.push(errors[i]);
    }
  }

  if (hadState) {
    await persistEvidenceDocChanges(submission, (state.evidenceDocs || []).filter((d: any) => touchedDocIds.has(d.sectionId)));
  } else {
    (submission as any).markModified('aiReviewState');
    await persistAiReviewState(submission, state);
  }

  // Files the upload could not place whose FOLDER names an appendix the
  // self-study cites ("APPENDIX XVI …/week 6 scnarios.docx") are filed now with
  // the answers that cite it — like a file named "APPENDIX XVI …".
  const newUnplaced = added.filter((a) => a && a.fileId && !a.placedStd && !a.duplicateOf).map((a) => String(a.fileId));
  if (newUnplaced.length) {
    try {
      const routed = await routeUnassignedAppendixFiles(submission, { ids: newUnplaced });
      for (const f of routed.files) {
        const row = added.find((a) => a && String(a.fileId) === f.id);
        if (row) { row.placedStd = f.std; row.placedSpec = f.spec || null; row.resolvedStd = f.std; row.resolvedSpec = f.spec; row.aiSuggestionRationale = f.rationale; }
      }
    } catch (e: any) {
      console.warn('[bulkAddEvidence] appendix-folder routing failed:', e?.message || e);
    }
  }

  const skipped = ((req as any).skippedFiles || []) as Array<{ fileName: string; reason: string }>;
  res.json({ ok: true, count: added.filter((a) => a.sectionId).length, added, skipped,
    duplicates: added.filter((a) => a.duplicateOf).length });
}

/**
 * POST /api/submissions/:submissionId/evidence/:evidenceId/suggest-standard
 * AI-classify a SINGLE existing library file: download it, extract its text,
 * reference-match it against the submission's narratives + run the AI placement
 * matcher, and return the best (standard, sub-spec) guess with alternates. Used
 * by the File Library's "Suggest" button so a coordinator can place files that
 * never surfaced in the Review panel (bulk/direct uploads the matcher couldn't
 * originally route). This only SUGGESTS — the client still confirms & saves via
 * the evidence PATCH, so nothing is stamped without a human click.
 */
export async function suggestStandardForEvidence(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;

  const ev: any = await SupportingEvidence.findById(req.params.evidenceId);
  if (!ev || ev.isDeleted || String(ev.submissionId) !== String(submission._id)) {
    res.status(404).json({ error: 'Evidence not found for this submission.' });
    return;
  }

  const programLevel = String(submission.programLevel || 'bachelors');
  const bucketName = process.env.AWS_S3_BUCKET_NAME || '';
  const filename = ev.file?.originalName || ev.file?.filename || ev.title || 'file';
  const title = ev.title || titleFromFilename(filename);

  // Best-effort text extraction so the semantic matcher has a body to work with.
  // Reference-matching still works from title/filename alone if extraction fails.
  let text = '';
  try {
    const s3Key = ev.file?.s3Key;
    if (s3Key && isS3Configured()) {
      const extracted = await extractFileText({
        s3Key,
        s3Bucket: bucketName,
        mimeType: ev.file?.mimeType,
        filename,
      });
      text = extracted?.text || '';
    }
  } catch (e) {
    console.warn('[suggest-standard] text extraction failed, matching on title/filename only:', (e as any)?.message);
  }

  // A curriculum matrix is never filed under a Standard — nothing to suggest.
  if (isCurriculumMatrixDocument(ev, text)) {
    if (!isCurriculumMatrixDocument(ev)) await SupportingEvidence.updateOne({ _id: ev._id }, curriculumMatrixExclusionUpdate());
    res.json({ ok: true, best: null, suggestions: [], excluded: CURRICULUM_MATRIX_EXCLUDED_TAG });
    return;
  }

  const narratives = gatherNarrativeTuples(submission);
  const { suggestions, best } = await suggestStandardForFile({
    title,
    filename,
    text,
    narratives,
    programLevel,
    institutionId: String(submission.institutionId),
  });

  res.json({ ok: true, best: best || null, suggestions: (suggestions || []).slice(0, 5) });
}

/**
 * POST /api/submissions/:submissionId/evidence/index-all
 * Backfill: index EVERY supporting file's content into the per-institution
 * Qdrant evidence collection (chunk + embed + upsert via cshse-ai) so the AI
 * evaluators can semantically retrieve supporting passages across all documents,
 * not just the ones the narrative names. Fire-and-forget (indexing ~200 files
 * takes minutes) — poll the collection or re-run if it stalls.
 */
export async function indexEvidenceAll(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const institutionId = String(submission.institutionId);
  const submissionId = String(submission._id);
  const total = await SupportingEvidence.countDocuments({
    submissionId, isDeleted: { $ne: true }, 'file.s3Key': { $exists: true, $ne: null },
    ...notCurriculumMatrixFilter(),
  });
  indexAllForSubmission(institutionId, submissionId).catch((e) =>
    console.error('[indexEvidenceAll] failed:', (e as any)?.message)
  );
  res.json({ ok: true, indexing: total });
}

/**
 * Which filled spec buckets should get a coverage assessment. A spec counts as
 * "filled" if it has narrative, inline bucket evidence, OR File-Library files
 * assigned to it. `onlyMissing` skips specs that already have a verdict.
 */
async function coverageCandidateKeys(submission: any, onlyMissing: boolean): Promise<string[]> {
  const state = (submission as any).aiReviewState;
  if (!state || !state.buckets) return [];
  const withFiles = new Set<string>();
  try {
    const libFiles: any[] = await SupportingEvidence.find({
      submissionId: submission._id,
      isDeleted: { $ne: true },
      standardCode: { $exists: true, $ne: null },
    }).select('standardCode specCode tags file.originalName extractedText').lean();
    // A curriculum matrix never counts toward coverage.
    for (const f of withoutCurriculumMatrixDocuments(libFiles)) {
      if (f.standardCode) withFiles.add(`${String(f.standardCode)}.${f.specCode ? String(f.specCode) : ''}`);
    }
  } catch { /* best-effort */ }
  const keys: string[] = [];
  for (const [key, bAny] of Object.entries(state.buckets)) {
    const b = bAny as any;
    const std = b?.standardCode, spec = b?.specCode;
    if (!std || !spec) continue;
    const narr = b.narratives || [], evt = b.evidenceText || [], evf = b.evidenceFiles || [];
    const hasFiles = withFiles.has(`${String(std)}.${String(spec)}`);
    if (!(narr.length || evt.length || evf.length || hasFiles)) continue;
    if (onlyMissing && (b.coverageScore != null || b.coverageCovered != null)) continue;
    keys.push(key);
  }
  return keys;
}

/**
 * Assess a BATCH of bucket keys (evidence-aware) and persist the results. Shared
 * by the background coverageQueueWorker so a large re-check drains incrementally
 * instead of blocking one request (which used to 524 at the edge). The reviewer
 * sees the narrative + inline evidence + the File-Library files assigned to each
 * spec (text extracted + cached on the doc). Returns the number assessed.
 */
export async function assessCoverageForKeys(submissionId: string, keys: string[]): Promise<number> {
  const submission: any = await Submission.findById(submissionId);
  if (!submission) return 0;
  const state = (submission as any).aiReviewState;
  if (!state || !state.buckets || keys.length === 0) return 0;
  const programLevel = String(submission.programLevel || 'bachelors');

  const filesByKey = new Map<string, any[]>();
  // EVERY current library file (filed or not) — an answer's cited appendix is
  // read wherever its files are filed, and the reviewer's "documents in the
  // library" list must include unassigned files too (it used to list only
  // filed ones, so 180 unassigned appendix files read as "not provided").
  let allLibFiles: any[] = [];
  try {
    const libFiles: any[] = await SupportingEvidence.find({
      submissionId: submission._id,
      isDeleted: { $ne: true },
      isCurrentVersion: { $ne: false },
    }).lean();
    // A curriculum matrix is never coverage evidence.
    allLibFiles = withoutCurriculumMatrixDocuments(libFiles);
    const libById = new Map(allLibFiles.map((f: any) => [String(f._id), f]));
    for (const f of allLibFiles) {
      // A file linked to an appendix FILE is read wherever that appendix is filed.
      const parent = f?.metadata?.appendixParentId ? libById.get(String(f.metadata.appendixParentId)) : null;
      if (parent && parent.standardCode) {
        for (const ref of [{ standardCode: parent.standardCode, specCode: parent.specCode }, ...linkedSpecsOf(parent)]) {
          const pk = `${String(ref.standardCode)}.${ref.specCode ? String(ref.specCode) : ''}`;
          if (!filesByKey.has(pk)) filesByKey.set(pk, []);
          if (!filesByKey.get(pk)!.includes(f)) filesByKey.get(pk)!.push(f);
        }
      }
      if (!f.standardCode) continue;
      const k = `${String(f.standardCode)}.${f.specCode ? String(f.specCode) : ''}`;
      if (!filesByKey.has(k)) filesByKey.set(k, []);
      if (!filesByKey.get(k)!.includes(f)) filesByKey.get(k)!.push(f);
      // Also every other spec the coordinator filed it under ("Assign to Standard", several).
      for (const ls of linkedSpecsOf(f)) {
        const lk = `${ls.standardCode}.${ls.specCode || ''}`;
        if (lk === k) continue;
        if (!filesByKey.has(lk)) filesByKey.set(lk, []);
        filesByKey.get(lk)!.push(f);
      }
    }
  } catch (e) {
    console.warn('[coverage] could not load library evidence:', (e as any)?.message);
  }
  const s3BucketName = process.env.AWS_S3_BUCKET_NAME || '';
  const extractEvidenceText = async (f: any): Promise<string> => {
    if (typeof f.extractedText === 'string' && f.extractedText.trim()) return f.extractedText.slice(0, 6000);
    const s3Key = f.file?.s3Key;
    if (!s3Key || !isS3Configured()) return '';
    try {
      const ex = await extractFileText({ s3Key, s3Bucket: s3BucketName, mimeType: f.file?.mimeType, filename: f.file?.originalName });
      const t = (ex?.text || '').slice(0, 6000);
      if (t && isCurriculumMatrixText(t)) {
        await SupportingEvidence.updateOne({ _id: f._id }, { $set: { extractedText: t }, ...curriculumMatrixExclusionUpdate() }).catch(() => undefined);
        return '';
      }
      if (t) await SupportingEvidence.updateOne({ _id: f._id }, { $set: { extractedText: t } }).catch(() => undefined);
      return t;
    } catch {
      return '';
    }
  };

  const citedCandidates: CitedCandidate[] = allLibFiles
    .map((f: any) => ({
      id: String(f._id),
      name: fixLatin1Filename(f.file?.originalName || f.url?.title || f.description || ''),
      text: String(f.metadata?.description || f.extractedText || ''),
      isLinkedPage: (f.tags || []).includes(LINKED_PAGE_TAG),
      // Appendix by name, delivered folder or "Assign to Appendix" — or, for a
      // file linked to an appendix FILE, that appendix.
      appendix: evidenceAppendix(f)?.appendix ?? (f?.metadata?.appendixParentId ? evidenceAppendix(allLibFiles.find((p: any) => String(p._id) === String(f.metadata.appendixParentId)))?.appendix : undefined),
    }))
    .filter((c) => c.text.trim() && c.appendix);

  const specs: Array<{ standardCode: string; specCode: string; narrativeText: string; narrativeHtml?: string; evidence: any[]; _key: string }> = [];
  for (const key of keys) {
    const b = state.buckets[key] as any;
    if (!b) continue;
    const std = b?.standardCode, spec = b?.specCode;
    if (!std || !spec) continue;
    const narr = b.narratives || [], evt = b.evidenceText || [], evf = b.evidenceFiles || [];
    const assigned = (filesByKey.get(`${String(std)}.${String(spec)}`) || []).slice(0, 8);
    if (!(narr.length || evt.length || evf.length || assigned.length)) continue;
    // Preserve cited web links: htmlToPlain drops <a href> URLs, and the coverage
    // reviewer scrapes URLs it finds in the text — so append the (entity-decoded)
    // hrefs here so cited web policies (e.g. an admissions catalog page) get fetched.
    const specLinks = new Set<string>();
    for (const n of narr as any[]) {
      const h = (n?.htmlSnippet as string) || '';
      for (const m of h.matchAll(/href=["']([^"']+)["']/gi)) {
        const u = String(m[1]).replace(/&amp;/gi, '&').trim();
        if (/^https?:\/\//i.test(u)) specLinks.add(u);
      }
    }
    let narrativeText = narr
      .map((n: any) => (n.htmlSnippet ? htmlToPlain(n.htmlSnippet) : n.snippet || ''))
      .join('\n\n')
      // The WHOLE answer — key data is often in the middle or at the end (was
      // 11.5k, so long answers read as "cut off mid-sentence"). Safety ceiling only.
      .slice(0, 500000);
    // Pictures in the narrative (charts, tables pasted as images) carry required
    // data — e.g. a race/ethnicity chart for 1.e. Send the HTML when it has any so
    // cshse-ai attaches them to the review instead of reporting the data missing.
    const narrHtmlJoined = narr.map((n: any) => (n.htmlSnippet as string) || '').join('\n');
    const narrativeHtml = /<img\b/i.test(narrHtmlJoined) ? narrHtmlJoined : undefined;
    if (specLinks.size) narrativeText += '\n\nCited web links: ' + [...specLinks].slice(0, 8).join(' ');
    const evidence = [...evt, ...evf].map((e: any) => ({
      heading: e.heading || '',
      snippet: (e.htmlSnippet ? htmlToPlain(e.htmlSnippet) : e.snippet || '').slice(0, 1500),
    }));
    const assignedEvidence = await Promise.all(
      assigned.map(async (f: any) => {
        const t = await extractEvidenceText(f);
        const name = f.file?.originalName || f.title || 'Attached file';
        return { heading: name, snippet: (t || `(attached file, no extractable text: ${name})`).slice(0, 1800) };
      })
    );
    evidence.push(...assignedEvidence);
    // Files of every appendix this answer cites (and the syllabi linked from a
    // cited links document) — the best-matching passages, as a reader would.
    const cited = selectCitedEvidence({
      specPrompt: String(b.specPrompt || b.standardTitle || ''),
      narrativeText,
      candidates: citedCandidates,
      excludeIds: new Set(assigned.map((f: any) => String(f._id))),
      max: 8,
    });
    for (const c of cited) evidence.push({ heading: `${c.heading} (cited in this answer)`, snippet: c.snippet });
    specs.push({ standardCode: String(std), specCode: String(spec), narrativeText, narrativeHtml, evidence, _key: key });
  }
  if (specs.length === 0) return 0;

  const libraryFileNames = [...new Set(
    allLibFiles
      .map((f: any) => f.file?.originalName || f.url?.title || f.title)
      .filter(Boolean)
  )].slice(0, 400);
  const { results, error } = await reviewCoverage({
    programLevel,
    institutionId: String(submission.institutionId),
    submissionId: String(submission._id),
    specs: specs.map((s) => ({ standardCode: s.standardCode, specCode: s.specCode, narrativeText: s.narrativeText, ...(s.narrativeHtml ? { narrativeHtml: s.narrativeHtml } : {}), evidence: s.evidence })),
    libraryFileNames,
  });
  if (error && results.length === 0) {
    // Surface it — the worker retries the batch instead of dropping it silently.
    throw new Error(`coverage reviewer failed for ${keys.join(', ')}: ${error}`);
  }
  const byKey = new Map(results.map((r) => [`${r.standardCode}.${r.specCode}`, r]));
  // The review took a while — write the verdicts into the CURRENT state, not
  // the snapshot read at the start, so edits saved meanwhile are kept.
  const fresh: any = await Submission.findById(submissionId).select('aiReviewState');
  const target = fresh?.aiReviewState?.buckets ? fresh.aiReviewState : state;
  let assessed = 0;
  for (const s of specs) {
    const r = byKey.get(`${s.standardCode}.${s.specCode}`);
    if (!r) continue;
    const b = target.buckets[s._key] as any;
    if (!b) continue;
    b.coverageScore = r.coverageScore;
    b.coverageCovered = r.coverageCovered;
    b.coverageGaps = r.coverageGaps || [];
    b.coverageStrengths = r.coverageStrengths || [];
    assessed += 1;
  }
  (submission as any).markModified('aiReviewState');
  await persistAiReviewState(submission, target);
  return assessed;
}

/**
 * POST /api/submissions/:submissionId/review/recompute-coverage
 * ENQUEUE the AI coverage reviewer over the filled spec buckets — the background
 * coverageQueueWorker drains it in small batches, so a full re-check of every
 * spec no longer blocks one request past the edge timeout (Cloudflare 524).
 * Body { onlyMissing?: boolean } (default true → only assess specs with no dot).
 * Poll GET .../review/coverage-progress for completion.
 */
export async function recomputeCoverage(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const state = (submission as any).aiReviewState;
  if (!state || !state.buckets) {
    res.status(409).json({ error: 'No review state / buckets to assess.' });
    return;
  }
  const onlyMissing = req.body?.onlyMissing !== false;
  const keys = await coverageCandidateKeys(submission, onlyMissing);
  if (keys.length === 0) {
    res.json({ ok: true, queued: 0, message: onlyMissing ? 'All filled specs already have a coverage assessment.' : 'No filled specs to assess.' });
    return;
  }
  await Submission.updateOne(
    { _id: submission._id },
    {
      $set: { coverageQueue: keys, coverageQueueTotal: keys.length, coverageQueueStartedAt: new Date() },
      $unset: { coverageQueueDoneAt: '' },
    }
  );
  res.json({ ok: true, queued: keys.length });
}

/**
 * GET /api/submissions/:submissionId/review/coverage-progress
 * Progress of the background coverage re-check queue.
 */
export async function getCoverageProgress(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const remaining = ((submission as any).coverageQueue || []).length;
  const total = (submission as any).coverageQueueTotal || 0;
  res.json({
    total,
    remaining,
    done: Math.max(0, total - remaining),
    running: remaining > 0,
    doneAt: (submission as any).coverageQueueDoneAt || null,
  });
}


/**
 * POST /api/submissions/:submissionId/review/strip-context-bleed
 *
 * Clean an ALREADY-parsed review state (no re-parse → approvals survive) of the
 * CSHSE standard-DESCRIPTOR bleed: a "<Standard Title> Context: <rubric>" block
 * that the old parser accumulated onto the END of the last spec of a standard.
 * Mirrors the template-walker fix for stored data. Idempotent; only touches
 * narratives that actually carry the trailing bleed.
 */
// Trailing "<Title> Context: <descriptor>" appended to a spec's response. The
// title is a capitalized phrase (no periods) directly before "Context:".
const _CONTEXT_BLEED_RE = /\s+[A-Z][A-Za-z0-9 ,&/()'"\-]{1,90}?\s+Context\s*:[\s\S]*$/;
export async function stripContextBleed(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const state = (submission as any).aiReviewState;
  if (!state || !state.buckets) {
    res.status(409).json({ error: 'No review state to clean.' });
    return;
  }
  let cleaned = 0;
  const cleanedSpecs: string[] = [];
  for (const [key, bAny] of Object.entries(state.buckets)) {
    if (!key.includes('.')) continue;
    const b = bAny as any;
    for (const n of (b.narratives || [])) {
      const before = String(n.snippet || '');
      if (!/\bContext\s*:/.test(before)) continue;
      const after = before.replace(_CONTEXT_BLEED_RE, '').replace(/\s+$/, '');
      if (after !== before && after.length > 0) {
        n.snippet = after;
        if (n.htmlSnippet) {
          // Best-effort: drop trailing paragraphs from the Context onward in HTML.
          n.htmlSnippet = String(n.htmlSnippet).replace(
            /(<p>[^<]*Context\s*:[\s\S]*$)/i, ''
          );
        }
        n.wordCount = after.split(/\s+/).filter(Boolean).length;
        cleaned += 1;
        if (!cleanedSpecs.includes(key)) cleanedSpecs.push(key);
      }
    }
  }
  if (cleaned) {
    state.lastUpdatedAt = new Date();
    (submission as any).markModified('aiReviewState');
    await persistAiReviewState(submission, state);
  }
  res.json({ ok: true, cleaned, cleanedSpecs });
}

/**
 * POST /api/submissions/:submissionId/review/dedupe-imports
 *
 * Clean an ALREADY-duplicated review state (no re-parse, so approvals survive):
 * when a document was re-read under a DIFFERENT filename before the merge fix,
 * both parses' items accumulated (every narrative + table duplicated — the
 * Kennesaw bug). This keeps only the NEWEST document parse's items and drops all
 * OLDER document-parse items, preserving separately-added supporting evidence
 * (item.bulkImported). Idempotent.
 */
export async function dedupeImports(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const state = (submission as any).aiReviewState;
  if (!state || !state.buckets) {
    res.status(409).json({ error: 'No review state to dedupe.' });
    return;
  }
  const srcs = state.itemSources || {};
  // Rank document-parse imports by importedAt; the newest is the survivor.
  const byImport: Record<string, number> = {};
  for (const sid of Object.keys(srcs)) {
    const s = srcs[sid];
    if (!s || !s.importId) continue;
    const t = s.importedAt ? new Date(s.importedAt).getTime() : 0;
    byImport[s.importId] = Math.max(byImport[s.importId] || 0, t);
  }
  const imports = Object.keys(byImport);
  if (imports.length <= 1) {
    res.json({ ok: true, removed: 0, message: 'Single (or zero) document parse — nothing to dedupe.', imports });
    return;
  }
  const newest = imports.sort((a, b) => byImport[b] - byImport[a])[0];
  let removed = 0;
  const keep = (it: any): boolean => {
    if (it && it.bulkImported === true) return true;
    const sid = it && it.sectionId;
    const imp = (sid && srcs[sid] && srcs[sid].importId) || (it && it.sourceImportId);
    if (!imp || imp === newest) return true;
    if (sid) {
      state.approvedIds = (state.approvedIds || []).filter((id: string) => id !== sid);
      state.discardedIds = (state.discardedIds || []).filter((id: string) => id !== sid);
      delete srcs[sid];
    }
    removed += 1;
    return false;
  };
  for (const bAny of Object.values(state.buckets)) {
    const b = bAny as any;
    for (const kind of ['narratives', 'evidenceText', 'evidenceFiles']) {
      if (Array.isArray(b[kind])) b[kind] = b[kind].filter(keep);
    }
  }
  if (Array.isArray(state.tags)) state.tags = state.tags.filter(keep);
  if (Array.isArray(state.cvs)) state.cvs = state.cvs.filter(keep);
  if (Array.isArray(state.evidenceDocs)) state.evidenceDocs = state.evidenceDocs.filter(keep);
  for (const key of Object.keys(state.introductions || {})) {
    const intro = state.introductions[key];
    if (intro && Array.isArray(intro.items)) intro.items = intro.items.filter(keep);
  }
  state.lastUpdatedAt = new Date();
  (submission as any).markModified('aiReviewState');
  await persistAiReviewState(submission, state);
  res.json({ ok: true, removed, keptImport: newest, droppedImports: imports.filter((i) => i !== newest) });
}

/**
 * POST /api/submissions/:submissionId/review/reconcile-spec-level
 *
 * Remove EMPTY review buckets whose spec doesn't exist at the submission's degree
 * level. The parse seeds one bucket per spec in the LEVEL catalog; when a
 * submission was parsed at the wrong level (the old blind 'bachelors' import
 * default) an ASSOCIATE program got baccalaureate-only spec rows as phantom
 * EMPTY entries in the rail — e.g. AACC (associate) showed 12.g/12.h, 13.d–f,
 * 16.d–f, 19.f–h, which don't exist for associate and hold nothing from the
 * document (user-reported: "there is no 12g or 12h").
 *
 * Prunes ONLY out-of-level buckets that are completely empty (no narratives,
 * evidence text, or evidence files). A bucket that actually holds content is
 * NEVER dropped — it's reported back as `keptWithContent` so the coordinator can
 * re-route it, so no work is ever lost. Idempotent; no re-import → approvals
 * survive.
 */
export async function reconcileSpecLevel(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const state = (submission as any).aiReviewState;
  if (!state || !state.buckets) {
    res.status(409).json({ error: 'No review state / buckets to reconcile.' });
    return;
  }
  const level = (submission as any).programLevel;
  const catalog = getLevelStandards(level);
  if (!catalog) {
    res.status(409).json({ error: `No standards catalog for level "${level}".` });
    return;
  }
  // allowed spec codes per standard code, at this submission's level
  const allowed = new Map<string, Set<string>>();
  for (const std of catalog) {
    allowed.set(String(std.code), new Set(std.specifications.map((s) => s.code)));
  }

  // Correct spec text per (std, spec) at this level, so a submission parsed at
  // the WRONG level shows the right rail labels — e.g. AACC (associate) Standard
  // 20 is "Field Experience", not the baccalaureate "Knowledge, Theory, Skills…",
  // and 18.f–h / 20.f–j (which don't exist at baccalaureate) get their titles.
  const stdTitle = new Map<string, string>();
  const specCriteria = new Map<string, string>();
  for (const std of catalog) {
    stdTitle.set(String(std.code), std.title);
    for (const sp of std.specifications) {
      specCriteria.set(`${std.code}.${sp.code}`, String((sp as any).text || ''));
    }
  }

  const removed: string[] = [];
  const keptWithContent: string[] = [];
  let relabeled = 0;
  for (const key of Object.keys(state.buckets)) {
    const b = state.buckets[key] as any;
    // Only reconcile real per-spec buckets ("<std>.<spec>"); leave synthetic /
    // intro / appendix buckets alone.
    const std = b?.standardCode != null ? String(b.standardCode) : '';
    const spec = b?.specCode != null ? String(b.specCode) : '';
    if (!std || !spec) continue;
    const allowedSpecs = allowed.get(std);
    if (!allowedSpecs) continue;          // standard not in this level's catalog — leave it
    if (allowedSpecs.has(spec)) {
      // Valid spec at this level — RELABEL from the level catalog (title always;
      // spec prompt only when the catalog has criteria for it) so a wrong-level
      // import's baccalaureate labels are corrected in place. Content untouched.
      const t = stdTitle.get(std);
      if (t != null && b.standardTitle !== t) { b.standardTitle = t; relabeled++; }
      const crit = specCriteria.get(`${std}.${spec}`);
      if (crit && b.specPrompt !== crit) { b.specPrompt = crit; relabeled++; }
      continue;
    }

    // Out-of-level. Prune ONLY if it holds nothing from the document.
    const narr = b.narratives || [], evt = b.evidenceText || [], evf = b.evidenceFiles || [];
    if (narr.length || evt.length || evf.length) {
      keptWithContent.push(key);
      continue;
    }
    delete state.buckets[key];
    removed.push(key);
  }

  // Prune phantom standard-level status/intro keys that don't exist at this level
  // (e.g. a stray "21"/"21_a" on an associate program → the header read "X/21").
  // These are top-level Mongoose Map fields, so $unset them directly.
  const unset: Record<string, ''> = {};
  const prunedKeys: string[] = [];
  const collectPhantom = (fieldName: string, m: any) => {
    if (!m) return;
    const keys = typeof m.keys === 'function' ? Array.from(m.keys()) : Object.keys(m);
    for (const k of keys as string[]) {
      const stdNum = String(k).split('_')[0];
      if (/^\d+$/.test(stdNum) && !allowed.has(stdNum)) {
        unset[`${fieldName}.${k}`] = '';
        prunedKeys.push(`${fieldName}.${k}`);
      }
    }
  };
  collectPhantom('standardsStatus', (submission as any).standardsStatus);
  collectPhantom('standardIntroductions', (submission as any).standardIntroductions);

  if (removed.length || relabeled) {
    state.lastUpdatedAt = new Date();
    (submission as any).markModified('aiReviewState');
    await persistAiReviewState(submission, state);
  }
  if (Object.keys(unset).length) {
    await Submission.updateOne({ _id: submission._id }, { $unset: unset });
  }
  res.json({
    ok: true,
    level: normalizeLevel(level),
    removed,
    removedCount: removed.length,
    keptWithContent,
    relabeled,
    prunedStatusKeys: prunedKeys,
  });
}

/**
 * GET /api/submissions/:submissionId/review/evidence-doc/:sectionId/public-url
 * Mint a short-lived public URL for the Office web viewer (xlsx/pptx). Access is
 * checked here (owned submission); the returned URL carries a signed token.
 */
export async function getReviewEvidenceDocPublicUrl(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const { sectionId } = req.params;
  const state = (submission as any).aiReviewState;
  const doc = ((state?.evidenceDocs as any[]) || []).find((e) => e?.sectionId === sectionId);
  if (!doc || !doc.s3Key) {
    res.status(404).json({ error: 'No stored file for this evidence item.' });
    return;
  }
  const token = signFileAccessToken({
    s3Key: String(doc.s3Key),
    mimeType: String(doc.mimeType || 'application/octet-stream'),
    fileName: String(doc.fileName || 'file'),
    sub: String(submission._id),
  });
  const base = `${req.protocol}://${req.get('host')}`;
  res.json({ url: `${base}/public-file/${token}` });
}


// ============================================================================
// AI cross-reference placement of UNASSIGNED supporting-evidence files
// ============================================================================

/** Multer decodes multipart filenames as latin1. Every upload route now uses
 *  utf8Upload (middleware/utf8Upload), which repairs them on arrival; this
 *  alias still repairs names stored before that fix when they are displayed. */
export const fixLatin1Filename = fixUploadFilename;

/** Text extraction with one retry — under a large folder upload the
 *  ai-service extractor sometimes times out (ETSU: 15 Word/Excel files that
 *  extract in <3s locally came back empty). */
export async function extractFileTextWithRetry(req: Parameters<typeof extractFileText>[0]) {
  let r = await extractFileText(req);
  if (!r.text && r.error && !/unsupported/i.test(r.error)) {
    console.warn('[extract] retrying after:', req.filename, r.error);
    r = await extractFileText(req);
    if (!r.text && r.error) console.warn('[extract] failed twice:', req.filename, r.error);
  }
  return r;
}

/**
 * File every UNASSIGNED appendix-named library file ("APPENDIX XII …") with the
 * specifications that cite that appendix in the self-study (Kennesaw
 * 2026-12-02: 170 course-appendix files sat unassigned because their appendix
 * is a course cited by ~25 answers, not one standard). Deterministic — the
 * coordinator named the appendix and the self-study cites it — so the file is
 * FILED, not just suggested. Files whose appendix no answer cites are left for
 * the AI / coordinator. Updates the Review rail entry too.
 */
export async function routeUnassignedAppendixFiles(submission: any, opts: { ids?: string[] } = {}): Promise<{ routed: number; checked: number; files: Array<{ id: string; name: string; std: string; spec?: string; rationale: string }> }> {
  const narratives = gatherNarrativeTuples(submission);
  const evs: any[] = await SupportingEvidence.find({
    submissionId: submission._id,
    isDeleted: { $ne: true },
    isCurrentVersion: { $ne: false },
    $or: [{ standardCode: { $exists: false } }, { standardCode: null }, { standardCode: '' }],
    ...notCurriculumMatrixFilter(),
    ...(opts.ids ? { _id: { $in: opts.ids.filter((x) => mongoose.Types.ObjectId.isValid(x)) } } : {}),
  });
  const state = (submission as any).aiReviewState;
  const docs: any[] = Array.isArray(state?.evidenceDocs) ? state.evidenceDocs : [];
  const out: Array<{ id: string; name: string; std: string; spec?: string; rationale: string }> = [];
  const changedDocs: any[] = [];
  let checked = 0;
  // An exact copy of a file that is ALREADY filed ("Podcast_Final_Rubric.docx"
  // = the filed "APPENDIX XVI Podcast_Final_Rubric.docx") is not filed a second
  // time under a different answer — it is left as a duplicate to delete.
  const library: any[] = await SupportingEvidence.find({ submissionId: submission._id, isDeleted: { $ne: true }, isCurrentVersion: { $ne: false } })
    .select('file.originalName file.size file.s3Key file.contentHash standardCode specCode metadata.sourcePath createdAt evidenceType')
    .lean();
  const dupOf = findDuplicates(library.map(toLibraryFileLite).filter(Boolean) as LibraryFileLite[]);
  for (const ev of evs) {
    if (dupOf.get(String(ev._id))?.standardCode) continue;
    const fileName = fixLatin1Filename(ev.file?.originalName || ev.url?.title || ev.description || '');
    // The appendix may be named by the FOLDER the file was delivered in
    // ("APPENDIX XVI HS 3110 …/week 6 scnarios.docx") — route it exactly like
    // a file named "APPENDIX XVI …".
    const ap = appendixFromName(fileName) ? null : evidenceAppendix(ev);
    if (!appendixFromName(fileName) && !ap) continue;
    const name = ap ? `APPENDIX ${ap.label} ${fileName}` : fileName;
    checked += 1;
    if (isCurriculumMatrixDocument(ev)) continue;
    const d = docs.find((x) => String(x.fileId || '') === String(ev._id));
    const prior = ev.metadata?.aiPlacement && ev.metadata.aiPlacement.kind !== 'working_file'
      ? { standardCode: ev.metadata.aiPlacement.standardCode, specCode: ev.metadata.aiPlacement.specCode }
      : d ? { standardCode: d.resolvedStd, specCode: d.resolvedSpec } : undefined;
    const text = String(ev.metadata?.description || ev.extractedText || '');
    // A standard-mapped appendix ("Appendix IV Standard IV") keeps its route;
    // otherwise the citing specifications decide.
    const r = appendixRoute({ filename: name, title: titleFromFilename(name), text }, narratives);
    const cited = appendixCitationRoute({ filename: name, title: titleFromFilename(name), text }, narratives, prior);
    const best = cited && r && (r as any).citedIn ? cited : r;
    if (!best || best.confidence < 0.9) continue;
    ev.standardCode = best.standardCode;
    ev.specCode = best.specCode || undefined;
    ev.tags = Array.from(new Set([...(ev.tags || []), 'appendix-routed']));
    const meta = ev.metadata?.toObject ? ev.metadata.toObject() : ev.metadata || {};
    ev.metadata = {
      ...meta,
      appendixRoute: {
        appendix: (best as any).appendixLabel || appendixFromName(name)!.label,
        standardCode: best.standardCode,
        specCode: best.specCode,
        citedIn: (best as any).citedIn || [],
        course: (best as any).course,
        source: ap ? ap.source : 'name',
        ...(ap?.folder ? { folder: ap.folder } : {}),
        at: new Date(),
      },
    };
    ev.markModified('metadata');
    await ev.save();
    if (d) {
      d.resolvedStd = best.standardCode;
      d.resolvedSpec = best.specCode || undefined;
      d.routing = { std: best.standardCode, spec: best.specCode || undefined, source: 'appendix' };
      d.aiSuggestionRationale = best.rationale;
      d.aiSuggestionConfidence = best.confidence;
      d.aiTentative = false;
      d.referencedBySpecs = [{ std: best.standardCode, spec: best.specCode || undefined }];
    }
    out.push({ id: String(ev._id), name: fileName, std: best.standardCode, spec: best.specCode, rationale: best.rationale });
    if (d) changedDocs.push(d);
  }
  if (changedDocs.length) await persistEvidenceDocChanges(submission, changedDocs);
  return { routed: out.length, checked, files: out };
}

/**
 * POST /api/submissions/:submissionId/evidence/route-appendix-files
 * Files unassigned "APPENDIX <n> …" files with the answers that cite them.
 */
export async function routeAppendixFiles(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const r = await routeUnassignedAppendixFiles(submission);
  res.json({ ok: true, ...r });
}

/**
 * POST /api/submissions/:submissionId/evidence/fetch-linked-pages
 * body { evidenceIds?: string[] }
 * Reads the pages linked from every "links" document (or the given files) and
 * keeps each as LINK evidence with its text (see linkedPageEvidence).
 */
export async function fetchLinkedPages(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const { evidenceIds } = (req.body || {}) as { evidenceIds?: string[] };
  const q: any = { submissionId: submission._id, isDeleted: { $ne: true }, isCurrentVersion: { $ne: false }, evidenceType: { $ne: 'url' } };
  if (Array.isArray(evidenceIds) && evidenceIds.length) q._id = { $in: evidenceIds.filter((x) => mongoose.Types.ObjectId.isValid(x)) };
  const evs: any[] = await SupportingEvidence.find(q).lean();
  // The same links document uploaded twice (same name) is read once.
  const seenNames = new Set<string>();
  const results: LinkedPagesResult[] = [];
  for (const ev of evs.sort((a, b) => String(b._id).localeCompare(String(a._id)))) {
    if (!isLinkListEvidence(ev)) continue;
    const nm = evidenceName(ev).toLowerCase();
    if (seenNames.has(nm)) continue;
    seenNames.add(nm);
    results.push(await fetchLinkedPagesForEvidence(ev));
  }
  res.json({ ok: true, documents: results.length, pagesRead: results.reduce((s, r) => s + r.read, 0), results });
}

const AI_PLACE_BATCH = 12; // keeps each call well under the prod proxy's 100s limit

/**
 * POST /api/submissions/:submissionId/evidence/ai-place-unassigned
 * body { evidenceIds?: string[], force?: boolean }
 *
 * For up to 20 UNASSIGNED library files per call (the client loops while
 * `remaining > 0`): read the file's text, retrieve the self-study passages that
 * talk about it, and let the AI choose the specification it supports — or mark
 * it an internal working file. Stored TENTATIVELY on the file
 * (metadata.aiPlacement) and pre-selected in the Review rail; the coordinator
 * accepts (one by one or "Accept all ≥75%") — nothing is filed automatically.
 */
export async function aiPlaceUnassignedEvidence(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const { evidenceIds, force } = (req.body || {}) as { evidenceIds?: string[]; force?: boolean };

  const base: any = {
    submissionId: submission._id,
    isDeleted: { $ne: true },
    isCurrentVersion: { $ne: false },
    $or: [{ standardCode: { $exists: false } }, { standardCode: null }, { standardCode: '' }],
    // A curriculum matrix is never AI-placed (it is not part of the self-study).
    ...notCurriculumMatrixFilter(),
  };
  if (Array.isArray(evidenceIds) && evidenceIds.length) base._id = { $in: evidenceIds.filter((x) => mongoose.Types.ObjectId.isValid(x)) };
  if (!force) base['metadata.aiPlacement'] = { $exists: false };
  // Appendix files the self-study itself cites are filed deterministically
  // first — the AI only guesses for what is left.
  const appendixRouted = (await routeUnassignedAppendixFiles(submission).catch((e) => {
    console.warn('[ai-place] appendix routing failed:', e?.message || e);
    return { routed: 0 };
  })).routed;
  const todo: any[] = await SupportingEvidence.find(base).limit(AI_PLACE_BATCH);
  const remainingAfter = Math.max(0, (await SupportingEvidence.countDocuments(base)) - todo.length);
  if (!todo.length) {
    res.json({ ok: true, processed: 0, remaining: 0, results: [], appendixRouted });
    return;
  }

  const levelStandards = getLevelStandards(String(submission.programLevel || 'bachelors')) || [];
  const specs = levelStandards.flatMap((st: any) => st.specifications.map((sp: any) => ({ std: String(st.code), spec: String(sp.code), prompt: String(sp.text || '') })));
  const narratives = gatherNarrativeTuples(submission)
    .filter((t) => t.specCode)
    .map((t) => ({ std: t.standardCode, spec: t.specCode, text: t.content.slice(0, 40000) }));
  const bucketName = process.env.AWS_S3_BUCKET_NAME || '';

  const files: Array<{ id: string; name: string; path?: string; text: string }> = [];
  const excludedIds = new Set<string>();
  for (const ev of todo) {
    const name = fixLatin1Filename(ev.file?.originalName || ev.url?.title || ev.description || 'file');
    let text = String(ev.metadata?.description || '');
    if (!text && ev.file?.s3Key && isS3Configured() && !/\.(csv|txt)$/i.test(name)) {
      const r = await extractFileTextWithRetry({ s3Key: ev.file.s3Key, s3Bucket: ev.file.s3Bucket || bucketName, mimeType: ev.file?.mimeType, filename: name });
      text = r.text || '';
      if (text) {
        ev.metadata = { ...(ev.metadata?.toObject ? ev.metadata.toObject() : ev.metadata || {}), description: text.slice(0, STORED_TEXT_CAP) };
        ev.markModified('metadata');
      }
    }
    if (isCurriculumMatrixDocument(ev, text)) {
      // Identified by its text: the save's pre-save hook tags + un-assigns it.
      excludedIds.add(String(ev._id));
      await ev.save();
      continue;
    }
    if (ev.evidenceType === 'url' && ev.url?.href) text = `Web link: ${ev.url.href}\n${text}`;
    files.push({ id: String(ev._id), name, path: ev.metadata?.sourcePath || '', text: text.slice(0, 12000) });
  }

  const out = await xrefPlacement({ specs, narratives, files });
  if (out.error && !out.results.length) {
    res.status(502).json({ error: `AI placement unavailable: ${out.error}` });
    return;
  }

  const state = (submission as any).aiReviewState;
  const docs: any[] = Array.isArray(state?.evidenceDocs) ? state.evidenceDocs : [];
  const byId = new Map(out.results.map((r) => [String(r.id), r]));
  const changedDocs: any[] = [];
  let placed = 0, working = 0, low = 0, failed = 0;
  for (const ev of todo) {
    if (excludedIds.has(String(ev._id))) continue;
    const r = byId.get(String(ev._id));
    if (!r || r.error) { failed += 1; if (ev.isModified()) await ev.save(); continue; }
    const conf = typeof r.confidence === 'number' ? r.confidence : 0;
    const ai = { kind: r.kind || 'evidence', standardCode: r.std || null, specCode: r.spec || null, confidence: conf, reason: r.reason || '', at: new Date() };
    ev.metadata = { ...(ev.metadata?.toObject ? ev.metadata.toObject() : ev.metadata || {}), aiPlacement: ai };
    ev.markModified('metadata');
    await ev.save();
    if (ai.kind === 'working_file') working += 1;
    else if (ai.standardCode && conf >= 0.5) placed += 1;
    else low += 1;

    const d = docs.find((x) => String(x.fileId || '') === String(ev._id));
    if (d) {
      changedDocs.push(d);
      const pct = Math.round(conf * 100);
      if (ai.kind === 'working_file') {
        d.aiWorkingFile = true;
        d.aiSuggestionRationale = `Looks like internal working material, not evidence — ${ai.reason}`;
      } else if (ai.standardCode) {
        d.aiSuggestionRationale = `AI (tentative, ${pct}%): ${ai.reason}`;
        d.aiSuggestionConfidence = conf;
        d.aiTentative = true;
        if (conf >= 0.5) {
          d.resolvedStd = ai.standardCode;
          d.resolvedSpec = ai.specCode || undefined;
          d.routing = { std: ai.standardCode, spec: ai.specCode || undefined, source: 'ai-xref' };
          const rest = (Array.isArray(d.referencedBySpecs) ? d.referencedBySpecs : []).filter((x: any) => !(String(x.std) === ai.standardCode && (x.spec || '') === (ai.specCode || '')));
          d.referencedBySpecs = [{ std: ai.standardCode, spec: ai.specCode || undefined }, ...rest];
        }
      }
    }
  }
  if (changedDocs.length) await persistEvidenceDocChanges(submission, changedDocs);
  res.json({ ok: true, processed: todo.length, placed, workingFiles: working, lowConfidence: low, failed, remaining: remainingAfter, appendixRouted,
    results: out.results.map((r) => ({ ...r })) });
}

/**
 * POST /api/submissions/:submissionId/evidence/accept-ai-placements
 * body { minConfidence?: number (default 0.75), evidenceIds?: string[] }
 * Files the tentative AI placements: every unassigned file whose AI placement
 * is evidence with confidence ≥ minConfidence (or, when evidenceIds is given,
 * exactly those files regardless of confidence).
 */
export async function acceptAiPlacements(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  // `all: true` = "Use Recommended": every AI-recommended placement, whatever its confidence.
  const { evidenceIds, minConfidence, all } = (req.body || {}) as { evidenceIds?: string[]; minConfidence?: number; all?: boolean };
  const min = typeof minConfidence === 'number' ? minConfidence : 0.75;
  const q: any = {
    submissionId: submission._id,
    isDeleted: { $ne: true },
    isCurrentVersion: { $ne: false },
    $or: [{ standardCode: { $exists: false } }, { standardCode: null }, { standardCode: '' }],
    'metadata.aiPlacement.kind': 'evidence',
    'metadata.aiPlacement.standardCode': { $nin: [null, ''] },
    // A curriculum matrix is never filed under a Standard.
    ...notCurriculumMatrixFilter(),
  };
  if (Array.isArray(evidenceIds) && evidenceIds.length) q._id = { $in: evidenceIds.filter((x) => mongoose.Types.ObjectId.isValid(x)) };
  else if (all !== true) q['metadata.aiPlacement.confidence'] = { $gte: min };
  const evs: any[] = await SupportingEvidence.find(q);
  const state = (submission as any).aiReviewState;
  const docs: any[] = Array.isArray(state?.evidenceDocs) ? state.evidenceDocs : [];
  let accepted = 0;
  const changedDocs: any[] = [];
  for (const ev of evs) {
    if (isCurriculumMatrixDocument(ev)) continue;
    accepted += 1;
    const ai = ev.metadata.aiPlacement;
    ev.standardCode = ai.standardCode;
    ev.specCode = ai.specCode || undefined;
    ev.tags = Array.from(new Set([...(ev.tags || []), 'ai-placed']));
    await ev.save();
    const d = docs.find((x) => String(x.fileId || '') === String(ev._id));
    if (d) {
      changedDocs.push(d);
      d.resolvedStd = ai.standardCode;
      d.resolvedSpec = ai.specCode || undefined;
      d.routing = { std: ai.standardCode, spec: ai.specCode || undefined, source: 'coordinator' };
    }
  }
  if (changedDocs.length) await persistEvidenceDocChanges(submission, changedDocs);
  res.json({ ok: true, accepted });
}


/**
 * POST /api/submissions/:submissionId/evidence/fill-missing-text
 * Library files that have no extracted text (screenshots, scanned PDFs, or an
 * extraction that timed out during a big upload) get read again — this time
 * with OCR. Works within a ~60s budget per call (under the proxy's 100s limit);
 * the client loops while `remaining > 0`. Each file is tried once
 * (metadata.textAttemptedAt), so unreadable formats (.doc/.xls) don't loop.
 * The text is what the AI evaluator and AI placement read.
 */
/** Last time the AI service's file reader gained a format (legacy Word .doc,
 *  RTF saved as .doc, OCR of picture-only .docx). Files whose read was tried
 *  before this are read once more by fill-missing-text. */
export const TEXT_READER_UPDATED_AT = new Date('2026-12-04T00:00:00Z');

/** The library files fill-missing-text still has to read (exported for tests). */
export function missingTextFilter(submissionId: any): any {
  return {
    submissionId,
    isDeleted: { $ne: true },
    isCurrentVersion: { $ne: false },
    'file.s3Key': { $exists: true, $ne: '' },
    // Not tried yet — or tried before the reader learned a format (legacy
    // .doc / RTF, picture-only .docx), so those files get one more read.
    $or: [
      { 'metadata.textAttemptedAt': { $exists: false } },
      { 'metadata.textAttemptedAt': { $lt: TEXT_READER_UPDATED_AT } },
    ],
    // No text yet (missing, empty or only blank lines).
    'metadata.description': { $not: /\S/ },
    // A curriculum matrix is not part of the self-study — no text is read for it.
    ...notCurriculumMatrixFilter(),
  };
}

export async function fillMissingEvidenceText(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  if (!isS3Configured()) { res.status(503).json({ error: 'File storage (S3) is not configured on this server.' }); return; }
  const q: any = missingTextFilter(submission._id);
  const started = Date.now();
  const BUDGET_MS = 60_000;
  const bucketName = process.env.AWS_S3_BUCKET_NAME || '';
  let processed = 0, filled = 0;
  const filledNames: string[] = [];
  for (;;) {
    if (Date.now() - started > BUDGET_MS) break;
    const ev: any = await SupportingEvidence.findOne(q);
    if (!ev) break;
    const name = fixLatin1Filename(ev.file?.originalName || 'file');
    const r = await extractFileText({ s3Key: ev.file.s3Key, s3Bucket: ev.file.s3Bucket || bucketName, mimeType: ev.file?.mimeType, filename: name, ocr: true });
    const text = (r.text || '').trim();
    const meta = ev.metadata?.toObject ? ev.metadata.toObject() : { ...(ev.metadata || {}) };
    meta.textAttemptedAt = new Date();
    if (text) { meta.description = text.slice(0, STORED_TEXT_CAP); filled += 1; filledNames.push(name); }
    ev.metadata = meta;
    ev.markModified('metadata');
    await ev.save();
    processed += 1;
    if (text) {
      // Keep the review rail's hidden copy in sync for the AI evaluator.
      const state = (submission as any).aiReviewState;
      const d = (state?.evidenceDocs || []).find((x: any) => String(x.fileId || '') === String(ev._id));
      if (d) { d.extractedText = text.slice(0, STORED_TEXT_CAP); d.summary = d.summary && String(d.summary).trim() && d.summary !== d.title ? d.summary : text.slice(0, 400); (submission as any).__textDirty = true; }
    }
  }
  if ((submission as any).__textDirty) {
    (submission as any).markModified('aiReviewState');
    await persistAiReviewState(submission, (submission as any).aiReviewState);
  }
  const remaining = await SupportingEvidence.countDocuments(q);
  res.json({ ok: true, processed, filled, remaining, filledNames });
}

/**
 * GET /api/submissions/:submissionId/review/approval-history
 *   ?userId=<id>  only that user's decisions   ?sectionId=<id>  one item's history
 *   ?limit (≤1000) &offset
 * The self-study's Review decisions (approved / un-approved / set aside /
 * restored), newest first, plus a per-user summary. Same access as the Review.
 */
export async function getApprovalHistory(req: AuthenticatedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req, res);
  if (!submission) return;
  const q: any = { submissionId: submission._id, action: { $in: ['review.approved', 'review.unapproved', 'review.discarded', 'review.undiscarded'] } };
  const userId = typeof req.query.userId === 'string' ? req.query.userId : '';
  if (userId) {
    if (!mongoose.Types.ObjectId.isValid(userId)) { res.status(400).json({ error: 'userId is not a valid id' }); return; }
    const oid = new mongoose.Types.ObjectId(userId);
    q.$or = [{ actorId: oid }, { 'impersonation.actualUserId': oid }];
  }
  if (typeof req.query.sectionId === 'string' && req.query.sectionId) q.targetId = req.query.sectionId;
  const limit = Math.min(Math.max(parseInt(String(req.query.limit || '200'), 10) || 200, 1), 1000);
  const offset = Math.max(parseInt(String(req.query.offset || '0'), 10) || 0, 0);
  const [entries, total, byUser] = await Promise.all([
    AuditLogEntry.find(q).sort({ timestamp: -1 }).skip(offset).limit(limit).lean(),
    AuditLogEntry.countDocuments(q),
    AuditLogEntry.aggregate([
      { $match: { submissionId: submission._id, action: q.action } },
      { $sort: { timestamp: -1 } },
      { $group: { _id: { actorId: '$actorId', action: '$action' }, name: { $first: '$actorName' }, role: { $first: '$actorRole' }, n: { $sum: 1 }, last: { $first: '$timestamp' } } },
    ]),
  ]);
  const users = new Map<string, any>();
  for (const g of byUser as any[]) {
    const id = String(g._id.actorId);
    const u = users.get(id) || { userId: id, name: g.name, role: g.role, approved: 0, unapproved: 0, discarded: 0, undiscarded: 0, last: g.last };
    u[String(g._id.action).replace('review.', '')] = g.n;
    if (g.last > u.last) u.last = g.last;
    users.set(id, u);
  }
  res.json({
    total, limit, offset,
    users: [...users.values()].sort((a, b) => +new Date(b.last) - +new Date(a.last)),
    entries: entries.map((e: any) => ({
      at: e.timestamp, action: e.action, userId: String(e.actorId), user: e.actorName, role: e.actorRole,
      sectionId: e.targetId, ...(e.payload || {}),
      ...(e.impersonation ? { impersonatedBy: e.impersonation.actualName } : {}),
    })),
  });
}
