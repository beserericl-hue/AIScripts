/**
 * Kennesaw 2026-12-02 — a coverage batch the AI service failed on (timed out
 * while it was busy indexing an upload) was DROPPED silently, leaving specs
 * with no / stale verdicts. It is now retried (3 attempts), then dropped.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import mongoose from 'mongoose';

const assess = vi.fn();

import { Submission } from '../../src/models/Submission';
import { processCoverageQueueTick } from '../../src/services/coverageQueueWorker';

async function seed(queue: string[]) {
  return (await Submission.create({
    submissionId: `CQ-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    institutionName: 'U', programName: 'HS', programLevel: 'bachelors',
    submitterId: new mongoose.Types.ObjectId(), type: 'initial', status: 'in_progress',
    coverageQueue: queue, coverageQueueTotal: queue.length, coverageQueueStartedAt: new Date(),
  })) as any;
}

describe('coverage queue worker', () => {
  beforeEach(async () => { assess.mockReset(); await Submission.deleteMany({ coverageQueue: { $exists: true } }); });

  it('POSITIVE: a failed batch is retried (moved to the back), then succeeds and the queue completes', async () => {
    const sub = await seed(['20.d', '20.e']);
    assess.mockRejectedValueOnce(new Error('coverage reviewer failed: timeout'));
    await processCoverageQueueTick({ onlySubmissionId: String(sub._id), assess });
    let s: any = await Submission.findById(sub._id).lean();
    expect(s.coverageQueue).toEqual(['20.d', '20.e']);
    expect(s.coverageQueueAttempts).toEqual({ '20_d': 1, '20_e': 1 });
    expect(s.coverageQueueDoneAt).toBeUndefined();
    assess.mockResolvedValueOnce(2);
    await processCoverageQueueTick({ onlySubmissionId: String(sub._id), assess });
    s = await Submission.findById(sub._id).lean();
    expect(s.coverageQueue).toEqual([]);
    expect(s.coverageQueueAttempts).toEqual({});
    expect(s.coverageQueueDoneAt).toBeTruthy();
  });

  it('NEGATIVE: a batch that keeps failing is dropped after 3 attempts (the queue still drains)', async () => {
    const sub = await seed(['1.a']);
    assess.mockRejectedValue(new Error('down'));
    for (let i = 0; i < 3; i++) await processCoverageQueueTick({ onlySubmissionId: String(sub._id), assess });
    const s: any = await Submission.findById(sub._id).lean();
    expect(assess).toHaveBeenCalledTimes(3);
    expect(s.coverageQueue).toEqual([]);
    expect(s.coverageQueueDoneAt).toBeTruthy();
  });
});
