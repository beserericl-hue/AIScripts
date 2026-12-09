/**
 * Kennesaw 2026-12-06 — "There is an AI error in reading some of the standards."
 *
 * 82 of 93 specs showed "AI evaluation unavailable (This operation was aborted)":
 * the eval-queue worker raced each evaluation against a 30s timer and moved on,
 * stacking abandoned calls on cshse-ai until every call ran past the client
 * timeout — and each timeout was saved as a "fail" over the spec's real verdict.
 *
 *  - an AI outage keeps the spec's last real verdict (no "fail" record on top);
 *  - the worker never runs more than one batch at a time, waits for it, and
 *    re-queues (bounded) a spec the AI could not evaluate, leaving its status alone.
 *
 * cshse-ai is spied (not vi.mock — vitest isolate=false).
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { ValidationService } from '../../src/services/validationService';
import { ValidationResult } from '../../src/models/ValidationResult';
import { Submission } from '../../src/models/Submission';
import * as cshseAiClient from '../../src/services/cshseAiClient';
import { processEvalQueueTick, MAX_AI_ATTEMPTS } from '../../src/services/evalQueueWorker';

afterEach(() => { vi.restoreAllMocks(); });

const verdict = (v: 'pass' | 'needs_improvement', req: any) => ({
  perSpec: [{ standardCode: req.specs[0].standardCode, specCode: req.specs[0].specCode, verdict: v,
    rationale: `real ${v}`, criteriaCoverage: [], improvementSuggestions: [], sourcesUsed: {} }],
  links: [],
});
const aborted = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });

async function makeSub(queue: string[] = []) {
  const narratives: any = {};
  for (const k of ['1.a', '1.b', '1.c', '2.a', '2.b']) {
    const [s, l] = k.split('.');
    narratives[s] = { ...(narratives[s] || {}), [l]: { content: `<p>Narrative for ${k}</p>` } };
  }
  return Submission.create({
    submissionId: `AIU-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    institutionName: 'Eval U', institutionId: new mongoose.Types.ObjectId(), programName: 'HS',
    programLevel: 'bachelors', submitterId: new mongoose.Types.ObjectId(), type: 'initial', status: 'draft',
    narratives, aiEvalQueue: queue, aiEvalQueueTotal: queue.length,
  } as any);
}

describe('validateSection — an AI outage is not a verdict', () => {
  it('POSITIVE: keeps the last real verdict and records no "unavailable" fail on top', async () => {
    const sub: any = await makeSub();
    const svc = new ValidationService();
    vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementationOnce(async (req: any) => verdict('pass', req) as any);
    await svc.validateSection({ submissionId: String(sub._id), standardCode: '1', specCode: 'a' });

    vi.spyOn(cshseAiClient, 'evaluateSection').mockRejectedValue(aborted());
    const out = await svc.validateSection({ submissionId: String(sub._id), standardCode: '1', specCode: 'a' });
    expect(out.aiUnavailable).toBe(true);
    expect(out.result.verdict).toBe('pass');
    expect(out.result.rationale).toBe('real pass');
    const rows = await ValidationResult.find({ submissionId: sub._id, standardCode: '1', specCode: 'a' }).lean();
    expect(rows).toHaveLength(1);
    expect(rows.some((r: any) => /unavailable/i.test(r.result.feedback))).toBe(false);
  });

  it('POSITIVE: an older "unavailable" record no longer hides the real verdict, and the status shows it again', async () => {
    const sub: any = await makeSub(['1.c']);
    const svc = new ValidationService();
    vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementationOnce(async (req: any) => verdict('needs_improvement', req) as any);
    await svc.validateSection({ submissionId: String(sub._id), standardCode: '1', specCode: 'c' });
    // the pre-fix behaviour left this on top (Kennesaw: 82 specs)
    await ValidationResult.create({ submissionId: sub._id, standardCode: '1', specCode: 'c', validationType: 'manual_save',
      validatedAt: new Date(Date.now() + 1000), attemptNumber: 2,
      result: { status: 'fail', verdict: 'fail', feedback: 'AI evaluation unavailable (This operation was aborted)', rationale: 'AI evaluation unavailable (This operation was aborted)', missingElements: [], suggestions: [] } } as any);
    await Submission.updateOne({ _id: sub._id }, { $set: { 'standardsStatus.1_c.validationStatus': 'fail', 'standardsStatus.1_c.verdict': 'fail' } });
    vi.spyOn(cshseAiClient, 'evaluateSection').mockRejectedValue(aborted());
    await processEvalQueueTick();
    const latest: any = await ValidationResult.findOne({ submissionId: sub._id, standardCode: '1', specCode: 'c' }).sort({ validatedAt: -1 }).lean();
    expect(latest.result.feedback).toBe('real needs_improvement');
    const after: any = await Submission.findById(sub._id).lean();
    expect(after.standardsStatus['1_c'].verdict).toBe('needs_improvement');
    expect(after.aiEvalQueue).toEqual(['1.c']); // still retried for a fresh verdict
  });

  it('NEGATIVE: with no earlier verdict it still fail-softs (submit stays usable) and says so', async () => {
    const sub: any = await makeSub();
    vi.spyOn(cshseAiClient, 'evaluateSection').mockRejectedValue(aborted());
    const out = await new ValidationService().validateSection({ submissionId: String(sub._id), standardCode: '1', specCode: 'b' });
    expect(out.aiUnavailable).toBe(true);
    expect(out.result.status).toBe('fail');
    expect(out.result.rationale).toMatch(/AI evaluation unavailable \(This operation was aborted\)/);
  });

  it('NEGATIVE: a real result is never flagged unavailable', async () => {
    const sub: any = await makeSub();
    vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementation(async (req: any) => verdict('needs_improvement', req) as any);
    const out = await new ValidationService().validateSection({ submissionId: String(sub._id), standardCode: '1', specCode: 'c' });
    expect(out.aiUnavailable).toBeUndefined();
    expect(out.result.verdict).toBe('needs_improvement');
  });

  it('the AI evaluation call gets more than the 60s default', () => {
    expect(cshseAiClient.SECTION_EVALUATE_TIMEOUT_MS).toBeGreaterThanOrEqual(150_000);
  });
});

describe('eval-queue worker', () => {
  it('runs one batch of 3 at a time and waits for it (never stacks calls on cshse-ai)', async () => {
    const sub: any = await makeSub(['1.a', '1.b', '1.c', '2.a', '2.b']);
    let inFlight = 0; let maxInFlight = 0;
    const gates: Array<() => void> = [];
    vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementation(async (req: any) => {
      inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise<void>((r) => gates.push(r));
      inFlight--;
      return verdict('pass', req) as any;
    });
    const first = processEvalQueueTick();
    await vi.waitFor(() => expect(gates.length).toBe(3));
    // Further ticks while the batch is still running start nothing new.
    await Promise.all([processEvalQueueTick(), processEvalQueueTick(), processEvalQueueTick()]);
    expect(maxInFlight).toBe(3);
    gates.splice(0).forEach((g) => g());
    await first;
    const after: any = await Submission.findById(sub._id).lean();
    expect(after.aiEvalQueue).toEqual(['2.a', '2.b']);
    expect(after.standardsStatus?.['1_a']?.verdict).toBe('pass');
  });

  it('POSITIVE: a spec the AI could not evaluate goes back on the queue with its status untouched', async () => {
    const sub: any = await makeSub(['2.a']);
    vi.spyOn(cshseAiClient, 'evaluateSection').mockRejectedValue(aborted());
    await processEvalQueueTick();
    const after: any = await Submission.findById(sub._id).lean();
    expect(after.aiEvalQueue).toEqual(['2.a']);
    expect(after.standardsStatus?.['2_a']?.validationStatus).toBeUndefined();
  });

  it('NEGATIVE: retries are bounded — after MAX_AI_ATTEMPTS the spec leaves the queue', async () => {
    const sub: any = await makeSub(['2.b']);
    vi.spyOn(cshseAiClient, 'evaluateSection').mockRejectedValue(aborted());
    for (let i = 0; i < MAX_AI_ATTEMPTS; i++) await processEvalQueueTick();
    const after: any = await Submission.findById(sub._id).lean();
    expect(after.aiEvalQueue).toEqual([]);
    expect(after.aiEvalQueueDoneAt).toBeTruthy();
  });

  it('then a recovered AI gives the spec its real verdict', async () => {
    const sub: any = await makeSub(['1.a']);
    vi.spyOn(cshseAiClient, 'evaluateSection').mockRejectedValueOnce(aborted())
      .mockImplementation(async (req: any) => verdict('pass', req) as any);
    await processEvalQueueTick();
    await processEvalQueueTick();
    const after: any = await Submission.findById(sub._id).lean();
    expect(after.aiEvalQueue).toEqual([]);
    expect(after.standardsStatus?.['1_a']?.verdict).toBe('pass');
  });
});

describe('Kennesaw 2026-12-08: an unreadable AI reply is not "needs improvement"', () => {
  const unparsable = (req: any) => ({
    perSpec: [{ standardCode: req.specs[0].standardCode, specCode: req.specs[0].specCode, verdict: 'needs_improvement',
      rationale: 'could not parse model response', criteriaCoverage: [], improvementSuggestions: [], sourcesUsed: {} }],
    links: [],
  });

  it('POSITIVE: 20.a passed yesterday; today the reply is unreadable → it stays green (pass), the yellow record from before is cleared, and it is retried', async () => {
    const sub: any = await makeSub(['1.a']);
    const svc = new ValidationService();
    vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementationOnce(async (req: any) => verdict('pass', req) as any);
    await svc.validateSection({ submissionId: String(sub._id), standardCode: '1', specCode: 'a' });
    // The record the Dec 8 run left on top.
    await ValidationResult.create({ submissionId: sub._id, standardCode: '1', specCode: 'a', validationType: 'manual_save',
      validatedAt: new Date(Date.now() + 1000), attemptNumber: 2,
      result: { status: 'fail', verdict: 'needs_improvement', feedback: 'could not parse model response', rationale: 'could not parse model response', missingElements: [], suggestions: [] } } as any);
    vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementation(async (req: any) => unparsable(req) as any);
    // Shared test DB: make sure the worker's next tick picks THIS submission.
    await Submission.updateMany({ _id: { $ne: sub._id }, aiEvalQueue: { $exists: true } }, { $unset: { aiEvalQueue: 1 } });
    await processEvalQueueTick();
    const latest: any = await ValidationResult.findOne({ submissionId: sub._id, standardCode: '1', specCode: 'a' }).sort({ validatedAt: -1 }).lean();
    expect(latest.result.verdict).toBe('pass');
    const after: any = await Submission.findById(sub._id).lean();
    expect(after.standardsStatus['1_a'].verdict).toBe('pass');
    expect(after.aiEvalQueue).toEqual(['1.a']);
  });

  it('NEGATIVE: a real "needs improvement" whose text merely mentions parsing is kept as a verdict', async () => {
    const sub: any = await makeSub();
    vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementation(async (req: any) => ({
      perSpec: [{ standardCode: '1', specCode: 'b', verdict: 'needs_improvement', rationale: 'The narrative does not describe how students parse data; could not parse model response is not relevant.', criteriaCoverage: [], improvementSuggestions: [], sourcesUsed: {} }],
      links: [],
    }) as any);
    const out = await new ValidationService().validateSection({ submissionId: String(sub._id), standardCode: '1', specCode: 'b' });
    expect(out.aiUnavailable).toBeUndefined();
    expect(out.result.verdict).toBe('needs_improvement');
  });
});
