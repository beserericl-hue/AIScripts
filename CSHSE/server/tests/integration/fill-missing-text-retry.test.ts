/**
 * Kennesaw 2026-12-04 — files whose text could not be read before the reader
 * learned legacy .doc / RTF / picture-only .docx get ONE more read; files that
 * already have text, or were tried after the update, are left alone.
 */
import { describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { SupportingEvidence } from '../../src/models/SupportingEvidence';
import { missingTextFilter, TEXT_READER_UPDATED_AT } from '../../src/controllers/aiReviewController';

const before = new Date(TEXT_READER_UPDATED_AT.getTime() - 86_400_000);
const after = new Date(TEXT_READER_UPDATED_AT.getTime() + 3_600_000);

async function file(submissionId: any, name: string, metadata: any) {
  const id = new mongoose.Types.ObjectId();
  return SupportingEvidence.create({
    institutionId: id, submissionId, uploadedBy: id, evidenceType: 'document',
    file: { filename: name, originalName: name, mimeType: 'application/msword', size: 10, storageType: 's3', s3Key: `k/${name}`, uploadedBy: id },
    metadata,
  } as any);
}

describe('fill-missing-text picks the right files', () => {
  it('POSITIVE: a .doc tried before the reader update, and a "\\n\\n"-only description, are retried', async () => {
    const sid = new mongoose.Types.ObjectId();
    await file(sid, 'APPENDIX VI Hans.doc', { textAttemptedAt: before });
    await file(sid, 'APPENDIX II 10 chart.docx', { description: '\n\n' });
    await file(sid, 'never tried.pdf', {});
    const names = (await SupportingEvidence.find(missingTextFilter(sid)).lean()).map((d: any) => d.file.originalName).sort();
    expect(names).toEqual(['APPENDIX II 10 chart.docx', 'APPENDIX VI Hans.doc', 'never tried.pdf']);
  });

  it('NEGATIVE: files with text, files tried after the update, and the curriculum matrix are not re-read', async () => {
    const sid = new mongoose.Types.ObjectId();
    await file(sid, 'has text.doc', { description: 'CURRICULUM VITAE …', textAttemptedAt: before });
    await file(sid, 'tried after.doc', { textAttemptedAt: after });
    await file(sid, 'APPENDIX IX CSHSE Baccalaureate Matrix.xlsx', {});
    expect(await SupportingEvidence.countDocuments(missingTextFilter(sid))).toBe(0);
  });
});
