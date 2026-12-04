/**
 * Kennesaw 2026-12-04 — a file deleted from the File Library must not keep
 * showing as a card on the Review rail ("1 KENNESAW CAMPUS MAP").
 */
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../../src/index';
import { Submission } from '../../src/models/Submission';
import { Institution } from '../../src/models/Institution';
import { SupportingEvidence } from '../../src/models/SupportingEvidence';
import { createUser, signTokenFor } from '../helpers/factories';

async function file(sub: any, name: string, isDeleted: boolean) {
  return SupportingEvidence.create({
    institutionId: sub.institutionId, submissionId: sub._id, uploadedBy: sub.submitterId, evidenceType: 'document', isDeleted,
    file: { filename: name, originalName: name, mimeType: 'application/pdf', size: 1, storageType: 's3', s3Key: `k/${name}`, uploadedBy: sub.submitterId },
  } as any);
}

describe('Review rail hides deleted library files', () => {
  it('POSITIVE: the deleted file\'s card is gone; NEGATIVE: live files and cards without a file stay', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const inst = await Institution.create({
      name: `RDF ${Date.now().toString(36)}`, type: 'university',
      address: { street: '1', city: 'X', state: 'CA', zip: '90000', country: 'USA' },
      primaryContact: { name: 'A', email: 'a@x.test', phone: '555-0000' },
    } as any);
    const sub: any = await Submission.create({
      submissionId: `RDF-${Date.now().toString(36)}`, institutionName: inst.name, institutionId: inst._id, programName: 'HS',
      programLevel: 'bachelors', submitterId: pc._id, type: 'initial', status: 'in_progress',
      aiReviewState: { buckets: { '1.a': { standardCode: '1', specCode: 'a', narratives: [], evidenceText: [], evidenceFiles: [] } },
        tags: [], cvs: [], evidenceDocs: [], introductions: {}, placeholderSections: [], approvedIds: [], discardedIds: [], itemSources: {}, mergeLog: [], lastUpdatedAt: new Date() },
    } as any);
    const gone = await file(sub, '1 KENNESAW CAMPUS MAP.pdf', true);
    const live = await file(sub, '2 MARIETTA CAMPUS MAP.pdf', false);
    const card = (id: string, title: string, fileId?: any) => ({ sectionId: id, title, kind: 'document', ...(fileId ? { fileId: String(fileId) } : {}) });
    await Submission.updateOne({ _id: sub._id }, { $set: { 'aiReviewState.evidenceDocs': [
      card('e1', '1 KENNESAW CAMPUS MAP', gone._id), card('e2', '2 MARIETTA CAMPUS MAP', live._id), card('e3', 'Embedded appendix (no file)'),
      card('e4', 'Unknown id', new mongoose.Types.ObjectId()),
    ] } });
    const res = await request(app).get(`/api/submissions/${sub._id}/review`).set('Authorization', `Bearer ${signTokenFor(pc as any)}`).expect(200);
    const titles = (res.body.aiReviewState.evidenceDocs || []).map((d: any) => d.title);
    expect(titles).not.toContain('1 KENNESAW CAMPUS MAP');
    expect(titles).toEqual(['2 MARIETTA CAMPUS MAP', 'Embedded appendix (no file)', 'Unknown id']);
    // Nothing removed from storage.
    const stored: any = await Submission.findById(sub._id).lean();
    expect(stored.aiReviewState.evidenceDocs).toHaveLength(4);
  });
});
