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
  compareFolderWithLibrary,
  evidenceAppendix,
  evidenceFileName,
  findDuplicates,
  normalizeSpecChoices,
  toLibraryFileLite,
  LibraryFileLite,
} from '../services/fileLibraryOrganizer';
import { _loadOwnedSubmission, gatherNarrativeTuples, persistEvidenceDocChanges } from './aiReviewController';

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
  const lites = evs.map(toLibraryFileLite).filter(Boolean) as LibraryFileLite[];
  const dups = findDuplicates(lites);
  const byId = new Map(evs.map((e: any) => [String(e._id), e]));
  const files = evs.map((ev: any) => {
    const id = String(ev._id);
    const ap = evidenceAppendix(ev);
    const cat = ap ? byNumber.get(ap.appendix) : undefined;
    const dup = dups.get(id);
    const dupEv = dup ? byId.get(dup.id) : undefined;
    const unassigned = !ev.standardCode && !isCurriculumMatrixDocument(ev);
    return {
      id,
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
  res.json({ ok: true, appendices: catalog, files });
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
