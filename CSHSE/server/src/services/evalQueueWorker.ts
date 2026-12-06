/**
 * Background AI-evaluation queue worker (2026-06-09).
 *
 * "Validate all" (Self-Study editor) and "Approve all" (review/draft) enqueue
 * every spec-with-content onto Submission.aiEvalQueue (an array of "std.spec"
 * keys). This worker drains the queue in small batches by calling the cshse-ai
 * evaluator (ValidationService.validateSection) — so the UI never blocks on a
 * long synchronous run, and a deploy/restart simply resumes from the persisted
 * queue.
 *
 * State is mutated atomically ($pull / $set) so it never clobbers the
 * submission writes validateSection itself makes (standardsStatus).
 */
import { Submission } from '../models/Submission';
import { ValidationService } from './validationService';
import { generateAndStoreReaderReport } from './readerReportGenerator';
import { INTRO_STANDARD_CODE } from '../data/introRubric';

const TICK_MS = 4000;
const BATCH = 3;            // specs evaluated per tick (matches the old CONCURRENCY)
// Each tick WAITS for its evaluations to really finish (the AI client has its
// own per-call timeout). It used to race them against a 30s timer and move on,
// leaving the abandoned calls running: a large Approve-all then stacked dozens
// of concurrent evaluations on cshse-ai, each slowed past the client timeout,
// and every spec ended up "AI evaluation unavailable (This operation was
// aborted)" (Kennesaw 2026-12-06, 82 of 93 specs).
/** An AI outage/timeout is retried this many times before the spec is dropped. */
export const MAX_AI_ATTEMPTS = 3;
const aiAttempts = new Map<string, number>();

let _ticking = false;
let _timer: ReturnType<typeof setInterval> | null = null;

export async function processEvalQueueTick(): Promise<void> {
  if (_ticking) return;
  _ticking = true;
  try {
    // One submission with a non-empty queue per tick (fair across submissions).
    const sub: any = await Submission.findOne({
      aiEvalQueue: { $exists: true, $not: { $size: 0 } },
    }).select('_id aiEvalQueue narratives documentIntroduction');
    if (!sub) return;

    const queue: string[] = Array.isArray(sub.aiEvalQueue) ? sub.aiEvalQueue : [];
    if (queue.length === 0) return;
    const batch = queue.slice(0, BATCH);

    const svc = new ValidationService();
    const getContent = (std: string, spec: string): string => {
      // Introduction rows evaluate the whole self-study introduction against
      // each row's Reader Form rubric (so conditional rows — multiple sites /
      // hybrid-online / reaccreditation — can be judged "not applicable →
      // compliant" rather than skipped for empty content).
      if (std === INTRO_STANDARD_CODE) return (sub.documentIntroduction as string) || '';
      const stdMap = sub.narratives?.get?.(std);
      const entry = stdMap?.get?.(spec);
      return entry?.content || '';
    };
    const parse = (key: string) => {
      const dot = key.indexOf('.');
      return { std: key.slice(0, dot), spec: key.slice(dot + 1) };
    };

    // Only evaluate specs that actually have narrative content. An empty spec is
    // "not started", NOT a validation failure — validating it wastes an AI call
    // and produces a misleading "Failed" verdict (user-reported: "AI failing
    // obviously from no data in the spec"). This happens when a spec is still
    // queued but its narrative was cleared/lost. Empty specs are dropped from the
    // queue below WITHOUT validation; a later Approve re-enqueues them with text.
    const withContent = batch.filter((key) => {
      const { std, spec } = parse(key);
      return getContent(std, spec).trim().length > 0;
    });

    const retry: string[] = [];
    await Promise.allSettled(
      withContent.map(async (key) => {
        const { std, spec } = parse(key);
        const out: any = await svc.validateSection({
          submissionId: String(sub._id),
          standardCode: std,
          specCode: spec,
          narrativeText: getContent(std, spec),
          validationType: 'manual_save',
        });
        // The AI could not be reached: not a verdict. Leave the spec's status
        // alone and put it back on the queue (bounded), so it gets a real one.
        if (out?.aiUnavailable) {
          // Show the spec's last real verdict meanwhile (not a "fail").
          if (out.fromPrior && out.result) {
            await svc
              .updateSubmissionValidationStatus(String(sub._id), std, spec, out.result.status, out.result.verdict)
              .catch(() => undefined);
          }
          const id = `${sub._id}:${key}`;
          const n = (aiAttempts.get(id) || 0) + 1;
          if (n < MAX_AI_ATTEMPTS) { aiAttempts.set(id, n); retry.push(key); } else aiAttempts.delete(id);
          return;
        }
        aiAttempts.delete(`${sub._id}:${key}`);
        // Reflect the verdict onto standardsStatus so the editor's validated
        // counter + submit gate update from the QUEUE too (not only the per-spec
        // Validate button) — otherwise a full "Validate All" left the gate stale.
        if (out?.result) {
          await svc
            .updateSubmissionValidationStatus(String(sub._id), std, spec, out.result.status, out.result.verdict)
            .catch(() => undefined);
        }
      })
    );

    // Atomically remove the WHOLE processed batch — including the empty specs we
    // deliberately skipped — so the queue drains instead of spinning on them.
    // (Won't clobber validateSection's own standardsStatus writes.)
    await Submission.updateOne(
      { _id: sub._id },
      { $pull: { aiEvalQueue: { $in: batch } } }
    );
    if (retry.length) {
      await Submission.updateOne({ _id: sub._id }, { $addToSet: { aiEvalQueue: { $each: retry } } });
    }
    // If that drained the queue, stamp completion.
    const after: any = await Submission.findById(sub._id).select('aiEvalQueue status');
    if (after && (after.aiEvalQueue || []).length === 0) {
      await Submission.updateOne(
        { _id: sub._id },
        { $set: { aiEvalQueueDoneAt: new Date() } }
      );
      // Once a SUBMITTED submission's full validate-all finishes, every spec has
      // a verdict — compile the Reader Report (full self-study + AI verdicts, PDF
      // + DOCX) into the library so assigned readers can download it. Idempotent.
      if (!['in_progress', 'draft'].includes(String(after.status))) {
        try {
          const r = await generateAndStoreReaderReport(String(sub._id));
          console.log(`[evalQueueWorker] reader report generated for ${sub._id} (pdf=${r.pdf} docx=${r.docx})`);
        } catch (repErr) {
          console.error('[evalQueueWorker] reader report generation failed (non-fatal):', repErr);
        }
      }
    }
  } catch (err) {
    console.warn('[evalQueueWorker] tick failed (non-fatal):', err);
  } finally {
    _ticking = false;
  }
}

export function startEvalQueueWorker(): void {
  if (_timer) return;
  _timer = setInterval(() => {
    void processEvalQueueTick();
  }, TICK_MS);
  // Don't keep the process alive solely for this timer.
  if (typeof _timer.unref === 'function') _timer.unref();
  console.log(`[evalQueueWorker] started (${TICK_MS}ms tick, batch ${BATCH})`);
}
