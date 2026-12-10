/**
 * File Library organisation endpoints (Kennesaw, 2026-12-07):
 *
 *   GET  /api/submissions/:submissionId/evidence-library/insights
 *        → the self-study's appendices (with citing specs), each file's appendix
 *          (name / folder / assigned), its "file by appendix folder" suggestion
 *          and whether it duplicates another library file.
 *   POST /api/submissions/:submissionId/evidence-library/:evidenceId/assign-appendix  { appendix }
 *        → file it under that appendix: linked to every spec that cites it.
 *   PUT  /api/submissions/:submissionId/evidence-library/:evidenceId/specs  { specs: [{standardCode, specCode}] }
 *        → file it under SEVERAL standards/specs (first = its own standard).
 *   POST /api/submissions/:submissionId/evidence-library/compare-folder  { files: [{path, size}] }
 *        → which files of a local folder are already in the library.
 *
 * Unassigned files are filed by their folder through the existing
 * POST /evidence/route-appendix-files (routeUnassignedAppendixFiles).
 */
import { Request, Response } from 'express';
import mongoose from 'mongoose';
import { SupportingEvidence } from '../models/SupportingEvidence';
import { isCurriculumMatrixDocument } from '../services/curriculumMatrixExclusion';
import { appendixCitationRoute, numeralToInt, titleFromFilename } from '../services/evidenceStandardSuggester';
import {
  appendixCatalog,
  appendixMapCsv,
  appendixMapRows,
  backfillAppendixRoute,
  compareFolderWithLibrary,
  evidenceAppendix,
  effectiveAppendixLinks,
  evidenceFileName,
  fileCitedIn,
  introductionAppendices,
  AppendixCatalogEntry,
  filePlacements,
  FilePlacements,
  findDuplicates,
  linkedSpecsOf,
  nameFolderMismatch,
  normalizeSpecChoices,
  specKey,
  toLibraryFileLite,
  LibraryFileLite,
} from '../services/fileLibraryOrganizer';
import { _loadOwnedSubmission, gatherNarrativeTuples, htmlToPlain, persistEvidenceDocChanges } from './aiReviewController';

type AuthedRequest = Request & { user?: any };

const isReader = (req: AuthedRequest) => req.user?.role === 'reader' || req.user?.role === 'lead_reader';

async function loadForWrite(req: AuthedRequest, res: Response): Promise<any | null> {
  if (isReader(req)) {
    res.status(403).json({ error: 'Readers cannot change the File Library.' });
    return null;
  }
  return _loadOwnedSubmission(req as any, res);
}

async function liveLibrary(submissionId: any): Promise<any[]> {
  return SupportingEvidence.find({
    submissionId,
    isDeleted: { $ne: true },
    isCurrentVersion: { $ne: false },
  })
    .select('-file.data -extractedText -metadata.description')
    .lean();
}

/** Keep the Review-rail card (if any) on the same primary placement, so a later Approve doesn't move it back. */
async function syncRailDoc(submission: any, evId: string, std: string, spec: string | undefined, rationale: string): Promise<void> {
  const docs: any[] = Array.isArray(submission?.aiReviewState?.evidenceDocs) ? submission.aiReviewState.evidenceDocs : [];
  const d = docs.find((x) => String(x?.fileId || '') === String(evId));
  if (!d) return;
  d.resolvedStd = std;
  d.resolvedSpec = spec || undefined;
  d.routing = { std, spec: spec || undefined, source: 'manual' };
  d.aiSuggestionRationale = rationale;
  d.aiTentative = false;
  // One per-spec copy per reference is what Approve materialises — keep the
  // primary only; the other links live on the library file itself.
  d.referencedBySpecs = [{ std, spec: spec || undefined }];
  await persistEvidenceDocChanges(submission, [d]);
}

export async function getLibraryInsights(req: AuthedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req as any, res);
  if (!submission) return;
  const narratives = gatherNarrativeTuples(submission);
  const catalog = appendixCatalog(narratives);
  const byNumber = new Map(catalog.map((c) => [c.appendix, c]));
  const evs = await liveLibrary(submission._id);
  // Self-heal links to answers that no longer cite the appendix (readers too:
  // it only removes stale derived links, never a coordinator's choice).
  await pruneStaleAppendixLinks(submission, evs).catch((e) => console.warn('[FileLibrary] prune stale appendix links failed:', e?.message));
  // Files whose NAME/folder says "APPENDIX XI …" but were filed under one answer
  // only: link them to every answer citing that appendix (readers too — it
  // derives links from the self-study's own text, never undoes a removal).
  await backfillAppendixRoutes(submission, evs, catalog).catch((e) => console.warn('[FileLibrary] appendix link backfill failed:', e?.message));
  const liveCited = new Map(catalog.map((c) => [c.appendix, c]));
  const lites = evs.map(toLibraryFileLite).filter(Boolean) as LibraryFileLite[];
  const dups = findDuplicates(lites);
  const byId = new Map(evs.map((e: any) => [String(e._id), e]));
  const byIdAll = byId;
  // Files linked to an appendix FILE (metadata.appendixParentId) — shown with it.
  const childrenOf = new Map<string, Array<{ id: string; name: string; size: number }>>();
  for (const ev of evs) {
    const pid = ev?.metadata?.appendixParentId ? String(ev.metadata.appendixParentId) : '';
    if (!pid || !byIdAll.has(pid)) continue;
    const list = childrenOf.get(pid) || [];
    list.push({ id: String(ev._id), name: evidenceFileName(ev), size: Number(ev.file?.size || 0) });
    childrenOf.set(pid, list);
  }
  for (const l of childrenOf.values()) l.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  const files = evs.map((ev: any) => {
    const id = String(ev._id);
    const pid = ev?.metadata?.appendixParentId ? String(ev.metadata.appendixParentId) : '';
    const parent = pid ? byIdAll.get(pid) : undefined;
    const ap = evidenceAppendix(ev);
    const cat = ap ? byNumber.get(ap.appendix) : undefined;
    const dup = dups.get(id);
    const dupEv = dup ? byId.get(dup.id) : undefined;
    const unassigned = !ev.standardCode && !isCurriculumMatrixDocument(ev);
    return {
      id,
      appendixParent: parent ? { id: pid, name: evidenceFileName(parent), appendix: evidenceAppendix(parent)?.label || null } : null,
      linkedFiles: childrenOf.get(id) || [],
      // Where it shows NOW: filed under + every other answer (extra Standards
      // and the answers that still cite its appendix).
      placements: filePlacements(ev, liveCitedInFor(ev, liveCited)),
      // "APPENDIX XII …" delivered in the APPENDIX XVII folder.
      nameFolderMismatch: (() => {
        const m = nameFolderMismatch(evidenceFileName(ev), ev?.metadata?.sourcePath);
        return m ? { name: m.name.label, folder: m.folder.label, folderName: m.folder.folder || '' } : null;
      })(),
      appendix: ap ? { ...ap, title: cat?.title || `Appendix ${ap.label}`, citedIn: cat?.citedIn || [] } : null,
      // "Appendix XVI → 11.a, 13.a, 16.c … [Accept]" for a file not filed yet.
      appendixSuggestion: unassigned && ap && cat ? { appendix: ap.appendix, label: cat.label, title: cat.title, citedIn: cat.citedIn, source: ap.source, folder: ap.folder } : null,
      duplicateOf: dup
        ? {
            ...dup,
            appendix: dupEv?.metadata?.appendixRoute?.appendix || null,
            citedIn: Array.isArray(dupEv?.metadata?.appendixRoute?.citedIn) ? dupEv.metadata.appendixRoute.citedIn : [],
          }
        : null,
    };
  });
  const safeDuplicateIds = safeDuplicateCopies(evs, dups).map((d) => d.id);
  // Appendices the program introduction cites, with their files (Kennesaw Dec 10).
  const introduction = introductionAppendices(htmlToPlain(submission.documentIntroduction), evs, catalog, (ev) => isCurriculumMatrixDocument(ev));
  res.json({ ok: true, appendices: catalog, files, safeDuplicateIds, introduction });
}

export async function assignEvidenceToAppendix(req: AuthedRequest, res: Response): Promise<void> {
  const submission = await loadForWrite(req, res);
  if (!submission) return;
  const { evidenceId } = req.params;
  const n = numeralToInt(String(req.body?.appendix ?? ''));
  if (!n || n > 30) {
    res.status(400).json({ error: 'Choose an appendix (e.g. "XVI" or 16).' });
    return;
  }
  if (!mongoose.Types.ObjectId.isValid(evidenceId)) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  const ev: any = await SupportingEvidence.findOne({ _id: evidenceId, submissionId: submission._id, isDeleted: { $ne: true } });
  if (!ev) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  if (isCurriculumMatrixDocument(ev)) {
    res.status(400).json({ error: 'A curriculum matrix is not part of the self-study and cannot be assigned.' });
    return;
  }
  const narratives = gatherNarrativeTuples(submission);
  const cat = appendixCatalog(narratives).find((c) => c.appendix === n);
  if (!cat) {
    res.status(400).json({ error: `No answer in your self-study cites Appendix ${String(req.body?.appendix).toUpperCase()}.` });
    return;
  }
  const name = evidenceFileName(ev);
  const text = String(ev.metadata?.description || ev.extractedText || '');
  const hint = ev.standardCode ? { standardCode: ev.standardCode, specCode: ev.specCode } : undefined;
  const route = appendixCitationRoute({ filename: `APPENDIX ${cat.label} ${name}`, title: titleFromFilename(name), text }, narratives, hint);
  if (!route) {
    res.status(400).json({ error: `No answer in your self-study cites Appendix ${cat.label}.` });
    return;
  }
  ev.standardCode = route.standardCode;
  ev.specCode = route.specCode || undefined;
  ev.tags = Array.from(new Set([...(ev.tags || []), 'appendix-routed']));
  const meta = ev.metadata?.toObject ? ev.metadata.toObject() : ev.metadata || {};
  ev.metadata = {
    ...meta,
    appendixRoute: {
      appendix: cat.label,
      standardCode: route.standardCode,
      specCode: route.specCode,
      citedIn: cat.citedIn,
      course: cat.course,
      source: 'assigned',
      at: new Date(),
    },
  };
  ev.markModified('metadata');
  await ev.save();
  await syncRailDoc(submission, String(ev._id), route.standardCode, route.specCode, route.rationale);
  const out = ev.toObject();
  delete out.file?.data;
  res.json({ ok: true, evidence: out, appendix: cat });
}

export async function setEvidenceSpecs(req: AuthedRequest, res: Response): Promise<void> {
  const submission = await loadForWrite(req, res);
  if (!submission) return;
  const { evidenceId } = req.params;
  const specs = normalizeSpecChoices(req.body?.specs);
  if (!specs.length) {
    res.status(400).json({ error: 'Choose at least one Standard.' });
    return;
  }
  if (!mongoose.Types.ObjectId.isValid(evidenceId)) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  const ev: any = await SupportingEvidence.findOne({ _id: evidenceId, submissionId: submission._id, isDeleted: { $ne: true } });
  if (!ev) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  if (isCurriculumMatrixDocument(ev)) {
    res.status(400).json({ error: 'A curriculum matrix is not part of the self-study and cannot be assigned to a Standard.' });
    return;
  }
  const [primary, ...rest] = specs;
  ev.standardCode = primary.standardCode;
  ev.specCode = primary.specCode || undefined;
  const meta = ev.metadata?.toObject ? ev.metadata.toObject() : ev.metadata || {};
  ev.metadata = { ...meta, linkedSpecs: rest };
  ev.markModified('metadata');
  await ev.save();
  const label = specs.map((s) => (s.specCode ? `${s.standardCode}.${s.specCode}` : s.standardCode)).join(', ');
  await syncRailDoc(submission, String(ev._id), primary.standardCode, primary.specCode, `Filed by the coordinator under ${label}`);
  const out = ev.toObject();
  delete out.file?.data;
  res.json({ ok: true, evidence: out, specs });
}

const MAX_FOLDER_FILES = 5000;

export async function compareFolder(req: AuthedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req as any, res);
  if (!submission) return;
  const raw = Array.isArray(req.body?.files) ? req.body.files : null;
  if (!raw) {
    res.status(400).json({ error: 'Send the folder listing as files: [{ path, size }].' });
    return;
  }
  if (raw.length > MAX_FOLDER_FILES) {
    res.status(400).json({ error: `A folder of more than ${MAX_FOLDER_FILES} files cannot be checked at once.` });
    return;
  }
  const local = raw
    .map((f: any) => ({ path: String(f?.path || f?.name || '').slice(0, 1000), size: Number(f?.size) || 0 }))
    .filter((f: any) => f.path);
  const evs: any[] = await SupportingEvidence.find({
    submissionId: submission._id,
    isDeleted: { $ne: true },
    isCurrentVersion: { $ne: false },
    evidenceType: { $ne: 'url' },
  })
    .select('file.originalName file.filename file.size file.s3Key standardCode specCode metadata.sourcePath createdAt evidenceType')
    .lean();
  const lites = evs.map(toLibraryFileLite).filter(Boolean) as LibraryFileLite[];
  // Files a later "upload a new version" replaced (hidden from the library).
  const old: any[] = await SupportingEvidence.find({
    submissionId: submission._id,
    isDeleted: { $ne: true },
    isCurrentVersion: false,
    evidenceType: { $ne: 'url' },
  })
    .select('file.originalName file.filename file.size file.s3Key standardCode specCode metadata.sourcePath createdAt evidenceType')
    .lean();
  const superseded = old.map(toLibraryFileLite).filter(Boolean) as LibraryFileLite[];
  const result = compareFolderWithLibrary(local, lites, superseded);
  res.json({
    ok: true,
    ...result,
    counts: {
      folder: local.length,
      present: result.present.length,
      missing: result.missing.length,
      changed: result.changed.length,
      folderDuplicates: result.folderDuplicates.length,
      libraryDuplicates: result.libraryDuplicates.length,
      replaced: result.replaced.length,
      replacedDifferent: result.replaced.filter((r) => !r.identical).length,
      notInFolder: result.notInFolder.length,
    },
  });
}

/**
 * PUT /api/submissions/:submissionId/evidence-library/:evidenceId/appendix-parent  { parentId | null }
 * Link a file to an APPENDIX FILE (Kennesaw, 2026-12-07): a rubric, a handout,
 * a recording that belongs to "APPENDIX XVI HS 3110 Course.docx". The appendix
 * then lists its linked files, and the AI reads them with the appendix.
 * parentId null unlinks. One level only: an appendix file is never itself linked.
 */
export async function setAppendixParent(req: AuthedRequest, res: Response): Promise<void> {
  const submission = await loadForWrite(req, res);
  if (!submission) return;
  const { evidenceId } = req.params;
  const parentId = req.body?.parentId == null || req.body?.parentId === '' ? null : String(req.body.parentId);
  if (!mongoose.Types.ObjectId.isValid(evidenceId) || (parentId && !mongoose.Types.ObjectId.isValid(parentId))) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  const live = { submissionId: submission._id, isDeleted: { $ne: true }, isCurrentVersion: { $ne: false } };
  const ev: any = await SupportingEvidence.findOne({ _id: evidenceId, ...live });
  if (!ev) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  const meta = ev.metadata?.toObject ? ev.metadata.toObject() : ev.metadata || {};
  if (!parentId) {
    delete meta.appendixParentId;
    ev.metadata = meta;
    ev.markModified('metadata');
    await ev.save();
    res.json({ ok: true, evidenceId: String(ev._id), parent: null });
    return;
  }
  if (parentId === String(ev._id)) {
    res.status(400).json({ error: 'A file cannot be linked to itself.' });
    return;
  }
  const parent: any = await SupportingEvidence.findOne({ _id: parentId, ...live }).lean();
  if (!parent) {
    res.status(404).json({ error: 'That appendix file is not in the library.' });
    return;
  }
  if (!evidenceAppendix(parent)) {
    res.status(400).json({ error: `“${evidenceFileName(parent)}” is not an appendix file. Choose a file whose name or folder starts with "APPENDIX …".` });
    return;
  }
  if (parent?.metadata?.appendixParentId) {
    res.status(400).json({ error: `“${evidenceFileName(parent)}” is itself linked to another appendix file. Link to that appendix file instead.` });
    return;
  }
  const hasChildren = await SupportingEvidence.exists({ ...live, 'metadata.appendixParentId': String(ev._id) });
  if (hasChildren) {
    res.status(400).json({ error: 'Other files are linked to this file. Unlink them first.' });
    return;
  }
  ev.metadata = { ...meta, appendixParentId: String(parent._id) };
  ev.markModified('metadata');
  // A file not filed anywhere yet goes where its appendix is filed — it no
  // longer counts as "unassigned" (which blocks submit).
  if (!ev.standardCode && parent.standardCode) {
    ev.standardCode = parent.standardCode;
    ev.specCode = parent.specCode || undefined;
    ev.tags = Array.from(new Set([...(ev.tags || []), 'appendix-linked']));
  }
  await ev.save();
  res.json({ ok: true, evidenceId: String(ev._id), parent: { id: String(parent._id), name: evidenceFileName(parent) } });
}

/**
 * GET /api/submissions/:submissionId/evidence-library/appendix-map.csv
 * The whole library as a spreadsheet, in appendix order: each file's appendix,
 * folder, where it is filed, status (filed / not filed / duplicate / not part
 * of the self-study) and the answers that cite its appendix — plus a row for
 * every cited appendix that has no file (Kennesaw, Monica 2026-12-08).
 */
export async function getAppendixMap(req: AuthedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req as any, res);
  if (!submission) return;
  const catalog = appendixCatalog(gatherNarrativeTuples(submission));
  const evs = await liveLibrary(submission._id);
  await backfillAppendixRoutes(submission, evs, catalog).catch((e) => console.warn('[FileLibrary] appendix link backfill failed:', e?.message));
  const dups = findDuplicates(evs.map(toLibraryFileLite).filter(Boolean) as LibraryFileLite[]);
  const rows = appendixMapRows(evs, catalog, dups, (ev) => isCurriculumMatrixDocument(ev));
  if (String(req.query?.format || '') === 'json') {
    res.json({ ok: true, rows });
    return;
  }
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="file-library-by-appendix.csv"');
  res.send(appendixMapCsv(rows));
}

/**
 * Copies "Delete duplicate copies" may remove without any answer losing the
 * file: an exact copy of a FILED file that is not filed, or is filed under the
 * SAME answer and shows nowhere its original doesn't.
 */
export function safeDuplicateCopies(evs: any[], dups: Map<string, { id: string; name: string; standardCode?: string }>): Array<{ id: string; name: string; duplicateOf: string }> {
  const parents = new Set(evs.map((e: any) => (e?.metadata?.appendixParentId ? String(e.metadata.appendixParentId) : '')).filter(Boolean));
  const byIdAll = new Map(evs.map((e: any) => [String(e._id), e]));
  const doomed: Array<{ id: string; name: string; duplicateOf: string }> = [];
  for (const ev of evs) {
    const id = String(ev._id);
    const d = dups.get(id);
    if (!d || !d.standardCode) continue;
    if (ev?.metadata?.appendixParentId || parents.has(id)) continue;
    if (ev.standardCode) {
      // A FILED copy goes only when its original is filed under the same answer
      // and the copy shows nowhere the original doesn't — nothing is lost.
      const orig = byIdAll.get(d.id);
      if (!orig || specKey(String(ev.standardCode), ev.specCode) !== specKey(String(orig.standardCode || ''), orig.specCode)) continue;
      const mine = filePlacements(ev).linkedTo;
      const theirs = new Set([...filePlacements(orig).linkedTo, specKey(String(orig.standardCode), orig.specCode)]);
      if (mine.some((k) => !theirs.has(k))) continue;
    }
    doomed.push({ id, name: evidenceFileName(ev), duplicateOf: d.name });
  }
  return doomed;
}

/**
 * POST /api/submissions/:submissionId/evidence-library/delete-duplicates
 * Soft-deletes every exact copy (same size + same name once "APPENDIX <n>" /
 * " - Copy" are stripped, or the same stored file) of a FILED file when the
 * copy is not filed, or is filed under the SAME answer and shows nowhere the
 * original doesn't. A copy under another answer, an appendix file with linked
 * files, or a copy whose original isn't filed is never touched. Deleted files
 * stay recoverable (isDeleted).
 */
export async function deleteDuplicateCopies(req: AuthedRequest, res: Response): Promise<void> {
  const submission = await loadForWrite(req, res);
  if (!submission) return;
  const evs = await liveLibrary(submission._id);
  const doomed = safeDuplicateCopies(evs, findDuplicates(evs.map(toLibraryFileLite).filter(Boolean) as LibraryFileLite[]));
  if (doomed.length) {
    const userId = req.user?.id && mongoose.Types.ObjectId.isValid(req.user.id) ? new mongoose.Types.ObjectId(req.user.id) : undefined;
    await SupportingEvidence.updateMany(
      { _id: { $in: doomed.map((d) => new mongoose.Types.ObjectId(d.id)) }, submissionId: submission._id },
      { $set: { isDeleted: true, deletedAt: new Date(), ...(userId ? { deletedBy: userId } : {}) } }
    );
  }
  res.json({ ok: true, deleted: doomed.length, files: doomed });
}

// ------------------------------------------------ links: where a file is used

/** Live catalog entry per appendix NUMBER, from the self-study's current text. */
function liveCitedInByNumber(submission: any): Map<number, AppendixCatalogEntry> {
  return new Map(appendixCatalog(gatherNarrativeTuples(submission)).map((c) => [c.appendix, c]));
}

/** The answers that cite THIS file now (its numbered item when answers name items). */
function liveCitedInFor(ev: any, live: Map<number, AppendixCatalogEntry>): string[] | undefined {
  const n = ev?.metadata?.appendixRoute?.appendix ? numeralToInt(String(ev.metadata.appendixRoute.appendix)) : null;
  return n ? fileCitedIn(live.get(n), evidenceFileName(ev)) : undefined;
}

export interface FileUsage extends FilePlacements {
  /** Files linked to this one as their appendix file. */
  linkedFiles: string[];
  /** The appendix file this one is linked to. */
  appendixFile: string | null;
}

/**
 * Where a library file is used — what deleting it would remove it from.
 * Shared with DELETE /evidence/:id, which refuses to delete a file that is
 * used anywhere besides where it is filed unless the caller confirms.
 */
export async function fileUsage(submission: any, ev: any): Promise<FileUsage> {
  const live = liveCitedInByNumber(submission);
  const base = { submissionId: submission._id, isDeleted: { $ne: true }, isCurrentVersion: { $ne: false } };
  const kids: any[] = await SupportingEvidence.find({ ...base, 'metadata.appendixParentId': String(ev._id) })
    .select('file.originalName url.title description').lean();
  const pid = ev?.metadata?.appendixParentId ? String(ev.metadata.appendixParentId) : '';
  const parent: any = pid && mongoose.Types.ObjectId.isValid(pid)
    ? await SupportingEvidence.findOne({ _id: pid, ...base }).select('file.originalName url.title description').lean()
    : null;
  return {
    ...filePlacements(ev, liveCitedInFor(ev, live)),
    linkedFiles: kids.map(evidenceFileName),
    appendixFile: parent ? evidenceFileName(parent) : null,
  };
}

/** True when a delete would take the file away from more than the place it is filed. */
export function usedElsewhere(u: FileUsage): boolean {
  return u.linkedTo.length > 0 || u.linkedFiles.length > 0;
}

/** GET /api/submissions/:submissionId/evidence-library/:evidenceId/usage */
export async function getEvidenceUsage(req: AuthedRequest, res: Response): Promise<void> {
  const submission = await _loadOwnedSubmission(req as any, res);
  if (!submission) return;
  const { evidenceId } = req.params;
  if (!mongoose.Types.ObjectId.isValid(evidenceId)) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  const ev: any = await SupportingEvidence.findOne({ _id: evidenceId, submissionId: submission._id, isDeleted: { $ne: true } })
    .select('-file.data -extractedText -metadata.description').lean();
  if (!ev) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  const usage = await fileUsage(submission, ev);
  res.json({ ok: true, name: evidenceFileName(ev), ...usage, usedElsewhere: usedElsewhere(usage) });
}

/**
 * POST /api/submissions/:submissionId/evidence-library/:evidenceId/unlink
 *   { spec: "10.b" }      → the file no longer shows under 10.b. The FILE stays.
 *   { spec: "*others" }   → it shows only where it is filed.
 * Removing the place it is FILED moves it to its next linked answer; when it is
 * filed nowhere else the request is refused (use Change Standard or Delete) —
 * a remove never turns a file into an unassigned one.
 * (Kennesaw, Monica 2026-12-09: Standard 11's appendix files listed under 10.)
 */
export async function unlinkEvidenceFromSpec(req: AuthedRequest, res: Response): Promise<void> {
  const submission = await loadForWrite(req, res);
  if (!submission) return;
  const { evidenceId } = req.params;
  const spec = String(req.body?.spec || '').trim().toLowerCase();
  if (!mongoose.Types.ObjectId.isValid(evidenceId)) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  if (spec !== '*others' && !/^(introduction|\d{1,2}(\.[a-z]{1,2})?)$/.test(spec)) {
    res.status(400).json({ error: 'Choose the answer to remove the file from (e.g. "10.b").' });
    return;
  }
  const ev: any = await SupportingEvidence.findOne({ _id: evidenceId, submissionId: submission._id, isDeleted: { $ne: true } })
    .select('-file.data -extractedText -metadata.description').lean();
  if (!ev) {
    res.status(404).json({ error: 'File not found.' });
    return;
  }
  const live = liveCitedInByNumber(submission);
  const before = filePlacements(ev, liveCitedInFor(ev, live));
  const storedCited: string[] = Array.isArray(ev?.metadata?.appendixRoute?.citedIn) ? ev.metadata.appendixRoute.citedIn.map(String) : [];
  const linked = linkedSpecsOf(ev);
  const $set: Record<string, any> = {};
  const $unset: Record<string, any> = {};
  let newFiled = before.filedUnder;
  if (spec === '*others') {
    $set['metadata.linkedSpecs'] = [];
    if (ev?.metadata?.appendixRoute) $set['metadata.appendixRoute.citedIn'] = storedCited.filter((k) => k === before.filedUnder);
  } else if (spec === before.filedUnder) {
    const next = before.linkedTo[0];
    if (!next) {
      res.status(409).json({
        code: 'ONLY_PLACE',
        error: `This is the only place “${evidenceFileName(ev)}” is filed. To move it, use Change Standard. To remove the file itself, use Delete.`,
      });
      return;
    }
    const [std, sp] = next.split('.');
    newFiled = next;
    $set.standardCode = std;
    if (sp) $set.specCode = sp; else $unset.specCode = '';
    $set['metadata.linkedSpecs'] = linked.filter((l) => specKey(l.standardCode, l.specCode) !== next);
    if (ev?.metadata?.appendixRoute) $set['metadata.appendixRoute.citedIn'] = storedCited.filter((k) => k !== spec);
  } else if (before.linkedTo.includes(spec) || storedCited.includes(spec)) {
    $set['metadata.linkedSpecs'] = linked.filter((l) => specKey(l.standardCode, l.specCode) !== spec);
    if (ev?.metadata?.appendixRoute) $set['metadata.appendixRoute.citedIn'] = storedCited.filter((k) => k !== spec);
  } else {
    res.status(400).json({ error: `“${evidenceFileName(ev)}” is not linked to ${spec}.` });
    return;
  }
  // Targeted $set — never a whole-metadata save (the edit/approve lost-update race).
  await SupportingEvidence.updateOne(
    { _id: ev._id, submissionId: submission._id },
    { $set, ...(Object.keys($unset).length ? { $unset } : {}) }
  );
  if (newFiled !== before.filedUnder && newFiled) {
    const [std, sp] = newFiled.split('.');
    await syncRailDoc(submission, String(ev._id), std, sp, `Removed from ${spec} by the coordinator`);
  }
  const after: any = await SupportingEvidence.findById(ev._id).select('-file.data -extractedText -metadata.description').lean();
  res.json({ ok: true, removedFrom: spec, ...filePlacements(after, liveCitedInFor(after, live)) });
}

/**
 * Store the appendix link of every FILED file whose name or folder names a cited
 * appendix but that has no link yet (see backfillAppendixRoute). Updates the
 * passed rows in memory too, so the caller's response reflects it. A file that
 * already has a link — including one a coordinator trimmed with "Remove from" —
 * is never touched. Returns the number of files linked.
 */
export async function backfillAppendixRoutes(submission: any, evs?: any[], catalog?: AppendixCatalogEntry[]): Promise<number> {
  const cat = catalog || appendixCatalog(gatherNarrativeTuples(submission));
  if (!cat.length) return 0;
  const byNumber = new Map(cat.map((c) => [c.appendix, c]));
  const files = evs || (await liveLibrary(submission._id));
  const ops: any[] = [];
  for (const ev of files) {
    if (isCurriculumMatrixDocument(ev)) continue;
    const route = backfillAppendixRoute(ev, byNumber);
    if (!route) continue;
    ops.push({
      updateOne: {
        // Only while it still has no link (a concurrent Assign to Appendix wins).
        filter: { _id: ev._id, submissionId: submission._id, 'metadata.appendixRoute.appendix': { $exists: false } },
        update: { $set: { 'metadata.appendixRoute': route } },
      },
    });
    ev.metadata = { ...(ev.metadata || {}), appendixRoute: route };
  }
  if (ops.length) await SupportingEvidence.bulkWrite(ops, { ordered: false });
  return ops.length;
}

/**
 * Drop answers that no longer cite a file's appendix from its stored link list
 * (metadata.appendixRoute.citedIn) — the AI review reads that list. Only
 * appendices the live text still cites are touched, so an unreadable or empty
 * self-study never wipes links. Returns the number of files corrected.
 */
export async function pruneStaleAppendixLinks(submission: any, evs?: any[]): Promise<number> {
  const live = liveCitedInByNumber(submission);
  if (!live.size) return 0;
  const files = evs || (await liveLibrary(submission._id));
  const ops: any[] = [];
  for (const ev of files) {
    const stored = ev?.metadata?.appendixRoute?.citedIn;
    if (!Array.isArray(stored) || !stored.length) continue;
    const liveList = liveCitedInFor(ev, live);
    if (!liveList) continue;
    const kept = effectiveAppendixLinks(stored, liveList);
    if (kept.length === stored.length) continue;
    ops.push({ updateOne: { filter: { _id: ev._id, submissionId: submission._id }, update: { $set: { 'metadata.appendixRoute.citedIn': kept } } } });
  }
  if (ops.length) await SupportingEvidence.bulkWrite(ops, { ordered: false });
  return ops.length;
}
