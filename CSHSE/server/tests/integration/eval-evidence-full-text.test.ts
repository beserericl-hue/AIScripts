/**
 * Kennesaw 3.b (2026-12-07): "AI says there is no member list / no minutes when
 * the appendix clearly has them." The evaluator clipped every evidence file to
 * 1,200 chars, so the 2025/2026 meetings ~10-14k chars into the minutes appendix
 * were never seen. Files filed under the spec now reach the AI in full; other
 * library files stay short context; a failed AI call is logged with its reason.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { ValidationService, isStoredTextCapped } from '../../src/services/validationService';
import { Submission } from '../../src/models/Submission';
import { SupportingEvidence } from '../../src/models/SupportingEvidence';
import * as cshseAiClient from '../../src/services/cshseAiClient';
import * as s3 from '../../src/services/s3Service';

afterEach(() => { vi.restoreAllMocks(); });

const MINUTES = 'December 2, 2024 meeting. ' + 'a'.repeat(10_000) + ' March 25, 2026 meeting minutes. ' + 'b'.repeat(12_000) + ' END-OF-MINUTES';

async function seed() {
  const sub: any = await Submission.create({
    submissionId: `EVF-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    institutionName: 'Eval U', institutionId: new mongoose.Types.ObjectId(), programName: 'HS',
    programLevel: 'bachelors', submitterId: new mongoose.Types.ObjectId(), type: 'initial', status: 'draft',
    narratives: { 3: { b: { content: '<p>See Appendix III 2 for minutes.</p>' } } },
  } as any);
  const mk = (name: string, text: string, routed: boolean, extra: any = {}) => SupportingEvidence.create({
    institutionId: sub.institutionId, submissionId: sub._id, uploadedBy: sub.submitterId, evidenceType: 'document',
    ...(routed ? { standardCode: '3', specCode: 'b' } : {}),
    file: { filename: name, originalName: name, mimeType: 'application/pdf', size: 10, storageType: 's3', uploadedBy: sub.submitterId, ...(extra.s3Key ? { s3Key: extra.s3Key } : {}) },
    description: name, metadata: { description: text },
  } as any);
  return { sub, mk };
}
const passing = (req: any) => ({ perSpec: [{ standardCode: '3', specCode: 'b', verdict: 'pass', rationale: 'ok', criteriaCoverage: [], improvementSuggestions: [] }], links: [] });

describe('evaluator evidence', () => {
  it('POSITIVE: a long appendix filed under the spec reaches the AI in full', async () => {
    const { sub, mk } = await seed();
    await mk('APPENDIX III 2 Minutes.docx', MINUTES, true);
    const spy = vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementation(async (req: any) => passing(req) as any);
    await new ValidationService().validateSection({ submissionId: String(sub._id), standardCode: '3', specCode: 'b' });
    const ev: string[] = spy.mock.calls[0][0].supportingEvidenceText;
    const joined = ev.join('\n');
    expect(joined).toContain('March 25, 2026 meeting minutes');
    expect(joined).toContain('END-OF-MINUTES');
  });

  it('NEGATIVE: an unrelated (un-routed) library file stays short context', async () => {
    const { sub, mk } = await seed();
    await mk('Unrelated handbook.pdf', 'Handbook start. ' + 'c'.repeat(20_000) + ' HANDBOOK-END', false);
    const spy = vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementation(async (req: any) => passing(req) as any);
    await new ValidationService().validateSection({ submissionId: String(sub._id), standardCode: '3', specCode: 'b' });
    const joined = (spy.mock.calls[0][0].supportingEvidenceText as string[]).join('\n');
    expect(joined).toContain('Handbook start.');
    expect(joined).not.toContain('HANDBOOK-END');
    expect(joined.length).toBeLessThan(2_000);
  });

  it('POSITIVE: text stored at the old 20,000 cap is re-read in full for a routed file', async () => {
    const { sub, mk } = await seed();
    await mk('APPENDIX III 2 Minutes.docx', MINUTES.slice(0, 20_000), true, { s3Key: 'k/minutes.docx' });
    vi.spyOn(s3, 'isS3Configured').mockReturnValue(true);
    const ex = vi.spyOn(cshseAiClient, 'extractFileText').mockResolvedValue({ text: MINUTES } as any);
    const spy = vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementation(async (req: any) => passing(req) as any);
    await new ValidationService().validateSection({ submissionId: String(sub._id), standardCode: '3', specCode: 'b' });
    expect(ex).toHaveBeenCalledTimes(1);
    expect((spy.mock.calls[0][0].supportingEvidenceText as string[]).join('\n')).toContain('END-OF-MINUTES');
    expect(isStoredTextCapped('x'.repeat(20000))).toBe(true);
    expect(isStoredTextCapped('x'.repeat(19999))).toBe(false);
  });

  it('POSITIVE: a failed AI call is logged with its reason; NEGATIVE: a successful one logs no failure', async () => {
    const { sub } = await seed();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(cshseAiClient, 'evaluateSection').mockRejectedValueOnce(new Error('section/evaluate returned HTTP 401'));
    await new ValidationService().validateSection({ submissionId: String(sub._id), standardCode: '3', specCode: 'b' });
    expect(warn.mock.calls.some((c) => /AI evaluation failed .* 3\.b: section\/evaluate returned HTTP 401/.test(String(c[0])))).toBe(true);
    warn.mockClear();
    vi.spyOn(cshseAiClient, 'evaluateSection').mockImplementation(async (req: any) => passing(req) as any);
    await new ValidationService().validateSection({ submissionId: String(sub._id), standardCode: '3', specCode: 'b' });
    expect(warn.mock.calls.some((c) => /AI evaluation failed/.test(String(c[0])))).toBe(false);
  });
});
