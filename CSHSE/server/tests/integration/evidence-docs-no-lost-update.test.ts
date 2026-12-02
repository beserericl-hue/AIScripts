/**
 * Kennesaw 2026-12-02 — the evidence endpoints (bulk upload, AI placement,
 * accept, appendix routing) wrote back the WHOLE review state they read at the
 * start; a coverage verdict written meanwhile (coverage worker) was reverted.
 * They now write only the changed evidence docs onto a fresh read.
 */
import { describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { Submission } from '../../src/models/Submission';
import { persistEvidenceDocChanges } from '../../src/controllers/aiReviewController';

async function seed() {
  return (await Submission.create({
    submissionId: `EVD-${Date.now().toString(36)}`,
    institutionName: 'U', programName: 'HS', programLevel: 'bachelors',
    submitterId: new mongoose.Types.ObjectId(), type: 'initial', status: 'in_progress',
    aiReviewState: {
      buckets: { '20.d': { standardCode: '20', specCode: 'd', narratives: [{ sectionId: 'n1', snippet: 'x' }], evidenceText: [], evidenceFiles: [], coverageScore: 0.35, coverageCovered: false, coverageGaps: ['No syllabus provided'] } },
      tags: [], cvs: [], introductions: {}, placeholderSections: [], approvedIds: [], discardedIds: [], itemSources: {}, mergeLog: [],
      evidenceDocs: [{ sectionId: 'bulk-1', fileId: 'f1', resolvedStd: '2' }, { sectionId: 'bulk-2', fileId: 'f2' }],
    },
  })) as any;
}

describe('evidence endpoints never revert other review-state changes', () => {
  it('POSITIVE: a coverage verdict written during the request survives; the changed doc is saved', async () => {
    const sub = await seed();
    const loaded: any = await Submission.findById(sub._id); // request start
    // …meanwhile the coverage worker writes a new verdict for 20.d
    const now: any = (await Submission.findById(sub._id).lean());
    now.aiReviewState.buckets['20.d'].coverageScore = 0.9;
    now.aiReviewState.buckets['20.d'].coverageCovered = true;
    now.aiReviewState.buckets['20.d'].coverageGaps = [];
    await Submission.updateOne({ _id: sub._id }, { $set: { aiReviewState: now.aiReviewState } });
    // the request changes one doc and adds one
    const d1 = loaded.aiReviewState.evidenceDocs.find((d: any) => d.sectionId === 'bulk-1');
    d1.resolvedStd = '20'; d1.resolvedSpec = 'd';
    await persistEvidenceDocChanges(loaded, [d1, { sectionId: 'bulk-3', fileId: 'f3', resolvedStd: '12' }]);
    const after: any = (await Submission.findById(sub._id).lean()).aiReviewState;
    expect(after.buckets['20.d'].coverageScore).toBe(0.9);
    expect(after.buckets['20.d'].coverageCovered).toBe(true);
    expect(after.evidenceDocs.map((d: any) => d.sectionId)).toEqual(['bulk-1', 'bulk-2', 'bulk-3']);
    expect(after.evidenceDocs[0].resolvedSpec).toBe('d');
  });

  it('NEGATIVE: docs the request did not touch are left exactly as they are now', async () => {
    const sub = await seed();
    const loaded: any = await Submission.findById(sub._id);
    const now: any = (await Submission.findById(sub._id).lean());
    now.aiReviewState.evidenceDocs[1].resolvedStd = '9'; // filed by another request meanwhile
    await Submission.updateOne({ _id: sub._id }, { $set: { aiReviewState: now.aiReviewState } });
    await persistEvidenceDocChanges(loaded, [loaded.aiReviewState.evidenceDocs[0]]);
    const after: any = (await Submission.findById(sub._id).lean()).aiReviewState;
    expect(after.evidenceDocs[1].resolvedStd).toBe('9');
    await persistEvidenceDocChanges(loaded, []); // nothing changed → no write
    expect(((await Submission.findById(sub._id).lean()) as any).aiReviewState.evidenceDocs).toHaveLength(2);
  });
});
