/**
 * Kennesaw 13.e (2026-12-07): the coordinator added "See Appendix XVII …" to the
 * answer by hand. The AI evaluation only read files filed under 13.e, so the
 * appendix she cited was invisible to it. It now reads the appendices the
 * CURRENT answer cites, wherever those files are filed.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import mongoose from 'mongoose';
import { ValidationService } from '../../src/services/validationService';
import { Submission } from '../../src/models/Submission';
import { SupportingEvidence } from '../../src/models/SupportingEvidence';
import * as cshseAiClient from '../../src/services/cshseAiClient';

afterEach(() => { vi.restoreAllMocks(); });

const POLICY = 'Week 4 lecture: national and global social policies and their influence on human service delivery. WELFARE-POLICY-PASSAGE';

async function seed(answerHtml: string) {
  const sub: any = await Submission.create({
    submissionId: `CITE-${Math.random().toString(36).slice(2, 8)}`,
    institutionName: 'Cite U', institutionId: new mongoose.Types.ObjectId(), programName: 'HS',
    programLevel: 'bachelors', submitterId: new mongoose.Types.ObjectId(), type: 'initial', status: 'draft',
    narratives: { 13: { e: { content: answerHtml } } },
  } as any);
  const file = (name: string, text: string, std: string, spec: string) => SupportingEvidence.create({
    institutionId: sub.institutionId, submissionId: sub._id, uploadedBy: sub.submitterId, evidenceType: 'document',
    standardCode: std, specCode: spec,
    file: { filename: name, originalName: name, mimeType: 'application/pdf', size: 10, storageType: 's3', uploadedBy: sub.submitterId },
    description: name, metadata: { description: text },
  } as any);
  // Filed under OTHER specs — 13.e has nothing filed under it.
  await file('APPENDIX XVII HS 3200 Policy Lecture 4.pdf', POLICY, '11', 'b');
  await file('APPENDIX XVIII HS 3300 Lecture 2.pdf', POLICY.replace('WELFARE-POLICY-PASSAGE', 'UNCITED-APPENDIX-PASSAGE'), '12', 'a');
  return sub;
}
async function evidenceSent(sub: any): Promise<string> {
  const spy = vi.spyOn(cshseAiClient, 'evaluateSection').mockResolvedValue({
    perSpec: [{ standardCode: '13', specCode: 'e', verdict: 'pass', rationale: 'ok', criteriaCoverage: [], improvementSuggestions: [] }], links: [],
  } as any);
  await new ValidationService().validateSection({ submissionId: String(sub._id), standardCode: '13', specCode: 'e' });
  return (spy.mock.calls[0][0].supportingEvidenceText as string[]).join('\n');
}

describe('AI evaluation reads the appendices an answer cites', () => {
  it('POSITIVE: an appendix cited in the answer (split across bold runs) is read, wherever it is filed', async () => {
    const sub = await seed('<p>Global policy is covered. <strong>See Appendix </strong><strong>XVII</strong> HS 3200 Policy &amp; Advocacy Course.</p>');
    const ev = await evidenceSent(sub);
    expect(ev).toContain('WELFARE-POLICY-PASSAGE');
    expect(ev).toContain('(cited in this answer)');
  });

  it('NEGATIVE: an appendix the answer does not cite is not read; an answer citing nothing adds nothing', async () => {
    const sub = await seed('<p>See Appendix XVII HS 3200 Policy &amp; Advocacy Course.</p>');
    expect(await evidenceSent(sub)).not.toContain('UNCITED-APPENDIX-PASSAGE');
    vi.restoreAllMocks();
    const sub2 = await seed('<p>Global policy is covered in HS 3200.</p>');
    const ev2 = await evidenceSent(sub2);
    expect(ev2).not.toContain('(cited in this answer)');
  });
});
