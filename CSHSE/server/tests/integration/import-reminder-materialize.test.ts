/**
 * Kennesaw 2026-12-07 — approving a spec whose bucket holds a parser
 * "Import reminder — appendix reference" note must NOT write that note into the
 * Self-Study editor (it read like instructions inside her document). Ordinary
 * supporting-evidence text is still written. The review item is kept.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../../src/index';
import { Institution } from '../../src/models/Institution';
import { Submission } from '../../src/models/Submission';
import { createUser, signTokenFor } from '../helpers/factories';

afterEach(() => { vi.restoreAllMocks(); });

async function seed() {
  const name = `APX-${Math.random().toString(36).slice(2)}`;
  const inst = await Institution.create({
    name, type: 'university',
    address: { street: '1 St', city: 'C', state: 'ST', zip: '00000', country: 'US' },
    primaryContact: { name: 'C', email: `${name}@example.com`, title: 'Dir', phone: '555-0100' },
  } as any);
  const pc = (await createUser({ role: 'program_coordinator', institutionId: inst._id.toString() })).user;
  const sub: any = await Submission.create({
    submissionId: `sub-${Math.random().toString(36).slice(2)}`,
    institutionId: inst._id, institutionName: inst.name,
    programName: 'Human Services', programLevel: 'bachelors',
    submitterId: pc._id, type: 'initial', status: 'draft',
  } as any);
  return { sub, token: signTokenFor(pc as any) };
}

describe('import reminders are never materialized into the editor', () => {
  it('POSITIVE: reminder skipped; NEGATIVE: ordinary evidence text (even saying "Reminder") is written; review item kept', async () => {
    const s = await seed();
    const buckets = {
      '3.a': {
        standardCode: '3', specCode: 'a',
        narratives: [{ sectionId: 'job:3.a:n1', heading: '3.a', snippet: 'Our mission statement guides the program.', htmlSnippet: '<p>Our mission statement guides the program.</p>' }],
        evidenceText: [
          { sectionId: 'job:apx:aa11bb22', heading: 'Import reminder — appendix reference', snippet: '\u{1F4CE} See Appendix IX\n(Reminder: import this appendix document as supporting evidence.)', htmlSnippet: null },
          { sectionId: 'job:3.a:ev1', heading: 'Policy', snippet: 'Reminder: advising holds are released after the advising session.', htmlSnippet: null },
        ],
        evidenceFiles: [],
      },
    };
    await mongoose.connection.collection('submissions').updateOne({ _id: s.sub._id }, {
      $set: { aiReviewState: { buckets, approvedIds: [], discardedIds: [] } },
    });
    const ids = ['job:3.a:n1', 'job:apx:aa11bb22', 'job:3.a:ev1'];
    const r = await request(app)
      .post(`/api/submissions/${s.sub._id}/review/set-approved`)
      .set({ Authorization: `Bearer ${s.token}` })
      .send({ approvedIds: ids });
    expect(r.status).toBe(200);

    const after: any = await mongoose.connection.collection('submissions').findOne({ _id: s.sub._id });
    const spec = after.narratives?.['3']?.['a'];
    expect(spec).toBeTruthy();
    expect(spec.content).toContain('Our mission statement');
    expect(spec.supportingEvidenceText).toContain('advising holds are released');
    expect(spec.supportingEvidenceText).not.toMatch(/Reminder: import this appendix|See Appendix IX/);
    // The review item itself is untouched (data not deleted).
    const evt = after.aiReviewState.buckets['3.a'].evidenceText;
    expect(evt.map((x: any) => x.sectionId)).toContain('job:apx:aa11bb22');
  });
});
