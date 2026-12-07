import { SupportingEvidence } from '../models/SupportingEvidence';
import { extractEvidence, extractFileText } from './cshseAiClient';
import { isS3Configured } from './s3Service';
import { STORED_TEXT_CAP } from './validationService';
import {
  isCurriculumMatrixDocument,
  isCurriculumMatrixText,
  curriculumMatrixExclusionUpdate,
  notCurriculumMatrixFilter,
} from './curriculumMatrixExclusion';

/**
 * Index ONE evidence file's CONTENT into the per-institution Qdrant evidence
 * collection (cshse_evidence_{env}) via cshse-ai: chunk + embed + upsert, keyed
 * by institutionId + submissionId + documentId. Best-effort; returns chunks
 * upserted (0 on skip/failure). PDFs are extracted full-text ai-service-side;
 * other types use the cached/extracted text.
 */
/**
 * Process-wide cap on concurrent indexing calls to cshse-ai. Indexing is
 * background work and must never crowd out AI reviews: unbounded bursts queued
 * requests on cshse-ai past the 300s HMAC signature window (→ 401 on every
 * call, AI reviews included). Signing happens when the call is sent, so waiting
 * here is safe.
 */
export const MAX_CONCURRENT_INDEX = 3;
let _indexActive = 0;
const _indexWaiters: Array<() => void> = [];
async function withIndexSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (_indexActive >= MAX_CONCURRENT_INDEX) await new Promise<void>((r) => _indexWaiters.push(r));
  _indexActive += 1;
  try { return await fn(); } finally {
    _indexActive -= 1;
    const next = _indexWaiters.shift();
    if (next) next();
  }
}
/** Test hook: indexing calls currently running / waiting. */
export function indexingLoad(): { active: number; waiting: number } {
  return { active: _indexActive, waiting: _indexWaiters.length };
}

export async function indexEvidenceFile(institutionId: string, submissionId: string, ev: any): Promise<number> {
  return withIndexSlot(() => indexEvidenceFileNow(institutionId, submissionId, ev));
}

/** Index just these files (e.g. the ones an approval added). */
export async function indexEvidenceFiles(institutionId: string, submissionId: string, files: any[]): Promise<number> {
  const res = await Promise.all(files.map((f) => indexEvidenceFile(institutionId, submissionId, f)));
  return res.reduce((a, b) => a + (b || 0), 0);
}

async function indexEvidenceFileNow(institutionId: string, submissionId: string, ev: any): Promise<number> {
  const s3Key = ev?.file?.s3Key;
  const mime = ev?.file?.mimeType || '';
  const name = ev?.file?.originalName || ev?.title || 'file';
  const base = {
    institutionId: String(institutionId),
    submissionId: String(submissionId),
    documentId: String(ev._id),
    sourceFilename: name,
  };
  // A curriculum matrix is kept in the File Library but never indexed.
  if (isCurriculumMatrixDocument(ev)) return 0;
  try {
    if (s3Key && mime === 'application/pdf' && isS3Configured()) {
      const out = await extractEvidence({ ...base, documentS3Key: s3Key, documentMimeType: 'application/pdf' });
      return out?.ready ? out.data.chunksUpserted || 0 : 0;
    }
    let text: string = typeof ev.extractedText === 'string' ? ev.extractedText : '';
    if (!text && s3Key && isS3Configured()) {
      try {
        const ex = await extractFileText({ s3Key, s3Bucket: process.env.AWS_S3_BUCKET_NAME || '', mimeType: mime, filename: name });
        text = ex?.text || '';
        if (text) await SupportingEvidence.updateOne({ _id: ev._id }, { $set: { extractedText: text.slice(0, STORED_TEXT_CAP) } }).catch(() => undefined);
      } catch { /* best-effort */ }
    }
    if (!text.trim()) return 0;
    if (isCurriculumMatrixText(text)) {
      // Identified by its official form title only once the text was read.
      await SupportingEvidence.updateOne({ _id: ev._id }, curriculumMatrixExclusionUpdate()).catch(() => undefined);
      return 0;
    }
    const out = await extractEvidence({ ...base, markdown: text });
    return out?.ready ? out.data.chunksUpserted || 0 : 0;
  } catch (e) {
    console.warn('[evidenceIndexer] index failed for', name, ':', (e as any)?.message);
    return 0;
  }
}

/** Index ALL of a submission's non-deleted files (backfill), bounded concurrency. */
// One full pass per submission at a time: a second request while one runs
// joins it instead of starting another ~300-file pass.
const _fullPassInFlight = new Map<string, Promise<{ files: number; chunks: number }>>();
export function indexAllForSubmission(institutionId: string, submissionId: string): Promise<{ files: number; chunks: number }> {
  const key = String(submissionId);
  const running = _fullPassInFlight.get(key);
  if (running) return running;
  const p = indexAllForSubmissionNow(institutionId, submissionId).finally(() => _fullPassInFlight.delete(key));
  _fullPassInFlight.set(key, p);
  return p;
}

async function indexAllForSubmissionNow(institutionId: string, submissionId: string): Promise<{ files: number; chunks: number }> {
  const files: any[] = await SupportingEvidence.find({
    submissionId, isDeleted: { $ne: true }, 'file.s3Key': { $exists: true, $ne: null },
    ...notCurriculumMatrixFilter(),
  }).lean();
  let chunks = 0, done = 0;
  const CONC = 4;
  for (let i = 0; i < files.length; i += CONC) {
    const batch = files.slice(i, i + CONC);
    const res = await Promise.all(batch.map((f) => indexEvidenceFile(String(institutionId), String(submissionId), f)));
    chunks += res.reduce((a, b) => a + (b || 0), 0);
    done += batch.length;
  }
  console.log(`[evidenceIndexer] indexed submission ${submissionId}: ${done} files, ${chunks} chunks`);
  return { files: done, chunks };
}
