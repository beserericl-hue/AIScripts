/**
 * Kennesaw 2026-12-07: "Approve all" left the background AI review stuck at
 * 21/117. Every approval re-indexed EVERY file in the self-study (~300) on
 * cshse-ai; stacked passes aged requests past the 300s HMAC window, so every
 * call (AI reviews included) came back 401 and the queue never drained.
 *
 * POSITIVE: approving appendix files indexes exactly the files it added.
 * NEGATIVE: re-approving (nothing new) indexes nothing; concurrent full passes
 * share one run; indexing never exceeds the concurrency cap.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../../src/index';
import { Submission } from '../../src/models/Submission';
import { SupportingEvidence } from '../../src/models/SupportingEvidence';
import * as ai from '../../src/services/cshseAiClient';
import * as s3 from '../../src/services/s3Service';
import { indexAllForSubmission, indexEvidenceFiles, indexingLoad, MAX_CONCURRENT_INDEX } from '../../src/services/evidenceIndexer';
import { createUser, signTokenFor } from '../helpers/factories';

afterEach(() => { vi.restoreAllMocks(); });

const doc = (n: number) => ({
  sectionId: `ev${n}`, docSubKind: 'paper', title: `APPENDIX XIV ${n}`, resolvedStd: '14', resolvedSpec: 'a',
  s3Key: `k/appendix-${n}.pdf`, s3Bucket: 'b', mimeType: 'application/pdf', fileName: `appendix-${n}.pdf`, fileSize: 10,
});

async function seed(nDocs: number) {
  const { user: pc } = await createUser({ role: 'program_coordinator' });
  const institutionId = new mongoose.Types.ObjectId();
  const sub: any = await Submission.create({
    submissionId: `FLOOD-${Math.random().toString(36).slice(2)}`,
    institutionName: 'Flood U', institutionId, programName: 'HS', programLevel: 'bachelors', submitterId: pc._id,
    type: 'initial', status: 'in_progress',
    aiReviewState: {
      buckets: {}, tags: [], cvs: [], introductions: {}, placeholderSections: [],
      evidenceDocs: Array.from({ length: nDocs }, (_, i) => doc(i + 1)),
      approvedIds: [], discardedIds: [], itemSources: {}, mergeLog: [], lastUpdatedAt: new Date(),
    },
  } as any);
  return { pc, sub, token: signTokenFor(pc as any) };
}
const approve = (s: any, ids: string[]) =>
  request(app).post(`/api/submissions/${s.sub._id}/review/set-approved`).set('Authorization', `Bearer ${s.token}`).send({ approvedIds: ids });
const settle = () => new Promise((r) => setTimeout(r, 150));

describe('approving appendices does not flood the AI service', () => {
  it('POSITIVE: an approval indexes only the files it added; NEGATIVE: re-approving indexes nothing', async () => {
    vi.spyOn(s3, 'isS3Configured').mockReturnValue(true);
    const spy = vi.spyOn(ai, 'extractEvidence').mockResolvedValue({ ready: true, data: { chunksUpserted: 1 } } as any);
    const s = await seed(5);
    // Plenty of OTHER files already in the library (the old code re-indexed all of them).
    for (let i = 0; i < 20; i++) {
      await SupportingEvidence.create({
        institutionId: s.sub.institutionId, submissionId: s.sub._id, uploadedBy: s.pc._id, evidenceType: 'document',
        file: { filename: `old-${i}.pdf`, originalName: `old-${i}.pdf`, mimeType: 'application/pdf', size: 1, s3Key: `k/old-${i}.pdf`, storageType: 's3', uploadedBy: s.pc._id },
      } as any);
    }
    await approve(s, ['ev1', 'ev2']).expect(200);
    await settle();
    const keys1 = spy.mock.calls.map((c: any) => c[0].documentS3Key).sort();
    expect(keys1).toEqual(['k/appendix-1.pdf', 'k/appendix-2.pdf']);

    spy.mockClear();
    await approve(s, ['ev1', 'ev2']).expect(200);
    await settle();
    expect(spy).not.toHaveBeenCalled();

    await approve(s, ['ev1', 'ev2', 'ev3']).expect(200);
    await settle();
    expect(spy.mock.calls.map((c: any) => c[0].documentS3Key)).toEqual(['k/appendix-3.pdf']);
  });

  it('NEGATIVE: concurrent full re-index requests share ONE pass', async () => {
    vi.spyOn(s3, 'isS3Configured').mockReturnValue(true);
    const spy = vi.spyOn(ai, 'extractEvidence').mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 20));
      return { ready: true, data: { chunksUpserted: 1 } } as any;
    });
    const s = await seed(0);
    for (let i = 0; i < 6; i++) {
      await SupportingEvidence.create({
        institutionId: s.sub.institutionId, submissionId: s.sub._id, uploadedBy: s.pc._id, evidenceType: 'document',
        file: { filename: `f-${i}.pdf`, originalName: `f-${i}.pdf`, mimeType: 'application/pdf', size: 1, s3Key: `k/f-${i}.pdf`, storageType: 's3', uploadedBy: s.pc._id },
      } as any);
    }
    const a = indexAllForSubmission(String(s.sub.institutionId), String(s.sub._id));
    const b = indexAllForSubmission(String(s.sub.institutionId), String(s.sub._id));
    const c = indexAllForSubmission(String(s.sub.institutionId), String(s.sub._id));
    expect(b).toBe(a);
    expect(c).toBe(a);
    await a;
    expect(spy).toHaveBeenCalledTimes(6);
  });

  it(`NEGATIVE: never more than ${MAX_CONCURRENT_INDEX} indexing calls run at once`, async () => {
    vi.spyOn(s3, 'isS3Configured').mockReturnValue(true);
    let peak = 0;
    vi.spyOn(ai, 'extractEvidence').mockImplementation(async () => {
      peak = Math.max(peak, indexingLoad().active);
      await new Promise((r) => setTimeout(r, 10));
      return { ready: true, data: { chunksUpserted: 1 } } as any;
    });
    const files = Array.from({ length: 20 }, (_, i) => ({
      _id: new mongoose.Types.ObjectId(), file: { s3Key: `k/x-${i}.pdf`, mimeType: 'application/pdf', originalName: `x-${i}.pdf` },
    }));
    const n = await indexEvidenceFiles('inst', 'sub', files);
    expect(n).toBe(20);
    expect(peak).toBeGreaterThan(0);
    expect(peak).toBeLessThanOrEqual(MAX_CONCURRENT_INDEX);
    expect(indexingLoad()).toEqual({ active: 0, waiting: 0 });
  });
});
