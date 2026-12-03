/**
 * Background coverage-recompute queue worker (2026-08-05).
 *
 * "Check coverage" / "Recheck coverage" (Review surface) enqueues the filled
 * spec keys onto Submission.coverageQueue; this worker drains them in small
 * batches by calling the (evidence-aware) coverage reviewer — so a full re-check
 * of every spec never blocks one HTTP request past the edge timeout, and a
 * deploy/restart resumes from the persisted queue. Mirrors evalQueueWorker.
 */
import { Submission } from '../models/Submission';
import { assessCoverageForKeys } from '../controllers/aiReviewController';

const TICK_MS = 4000;
const BATCH = 5; // specs assessed per tick (one reviewCoverage call)
const MAX_ATTEMPTS = 3; // a batch the AI service fails on is retried, then dropped

let _ticking = false;
let _timer: ReturnType<typeof setInterval> | null = null;

/**
 * `opts` is for tests: the server suite shares one module graph across files
 * (isolate: false), so a module mock of the reviewer can't replace an import
 * another file already loaded — the test passes its own assessor instead.
 */
export async function processCoverageQueueTick(
  opts: { onlySubmissionId?: string; assess?: (submissionId: string, keys: string[]) => Promise<unknown> } = {}
): Promise<void> {
  const onlySubmissionId = opts.onlySubmissionId;
  const assess = opts.assess || assessCoverageForKeys;
  if (_ticking) return;
  _ticking = true;
  try {
    const sub: any = await Submission.findOne({
      ...(onlySubmissionId ? { _id: onlySubmissionId } : {}),
      coverageQueue: { $exists: true, $not: { $size: 0 } },
    }).select('_id coverageQueue coverageQueueAttempts');
    if (!sub) return;
    const queue: string[] = Array.isArray(sub.coverageQueue) ? sub.coverageQueue : [];
    if (queue.length === 0) return;
    const batch = queue.slice(0, BATCH);

    let failed = false;
    try {
      await assess(String(sub._id), batch);
    } catch (e: any) {
      failed = true;
      console.warn('[coverageQueueWorker] batch failed:', e?.message || e);
    }

    // Remove the processed batch. A FAILED batch (the AI service timed out —
    // e.g. busy indexing a large upload) goes to the back of the queue for up
    // to MAX_ATTEMPTS tries instead of being dropped: dropped specs stayed
    // "not assessed"/stale with no sign anything went wrong.
    const attempts = (sub.coverageQueueAttempts && typeof sub.coverageQueueAttempts === 'object') ? sub.coverageQueueAttempts : {};
    const ak = (k: string) => k.replace(/\./g, '_'); // spec keys ("20.d") can't be Mongo field names
    const retry = failed ? batch.filter((k) => (attempts[ak(k)] || 0) + 1 < MAX_ATTEMPTS) : [];
    const nextAttempts: Record<string, number> = { ...attempts };
    for (const k of batch) {
      if (failed && retry.includes(k)) nextAttempts[ak(k)] = (attempts[ak(k)] || 0) + 1;
      else delete nextAttempts[ak(k)];
    }
    await Submission.updateOne(
      { _id: sub._id },
      { $pull: { coverageQueue: { $in: batch } }, $set: { coverageQueueAttempts: nextAttempts } }
    );
    if (retry.length) {
      await Submission.updateOne({ _id: sub._id }, { $push: { coverageQueue: { $each: retry } } });
    } else if (failed) {
      console.warn('[coverageQueueWorker] giving up after', MAX_ATTEMPTS, 'attempts:', batch.join(', '));
    }
    const after: any = await Submission.findById(sub._id).select('coverageQueue');
    if (after && (after.coverageQueue || []).length === 0) {
      await Submission.updateOne(
        { _id: sub._id },
        { $set: { coverageQueueDoneAt: new Date() } }
      );
    }
  } catch (err) {
    console.warn('[coverageQueueWorker] tick failed (non-fatal):', err);
  } finally {
    _ticking = false;
  }
}

export function startCoverageQueueWorker(): void {
  if (_timer) return;
  _timer = setInterval(() => {
    void processCoverageQueueTick();
  }, TICK_MS);
  if (typeof _timer.unref === 'function') _timer.unref();
  console.log(`[coverageQueueWorker] started (${TICK_MS}ms tick, batch ${BATCH})`);
}
