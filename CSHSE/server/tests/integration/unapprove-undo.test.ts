/**
 * Kennesaw 2026-12-03 — un-approving must UNDO the approve. Text Review put into
 * the editor comes back out when its last approved item is unchecked; text the
 * coordinator edited in the editor afterwards is never removed.
 */
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import app from '../../src/index';
import { Submission } from '../../src/models/Submission';
import { Institution } from '../../src/models/Institution';
import { createUser, signTokenFor } from '../helpers/factories';

let _c = 0;
async function seed(ownerId: any) {
  _c += 1;
  const inst = await Institution.create({
    name: `UU Inst ${Date.now().toString(36)}-${_c}`, type: 'university',
    address: { street: '1', city: 'X', state: 'CA', zip: '90000', country: 'USA' },
    primaryContact: { name: 'A', email: 'a@x.test', phone: '555-0000' },
  } as any);
  const item = (id: string, t: string) => ({ sectionId: id, heading: id, snippet: t, htmlSnippet: `<p>${t}</p>`, wordCount: 3 });
  return (await Submission.create({
    submissionId: `UU-${Date.now().toString(36)}-${_c}`,
    institutionName: inst.name, institutionId: inst._id, programName: 'HS', programLevel: 'bachelors',
    submitterId: ownerId, type: 'initial', status: 'in_progress',
    aiReviewState: {
      buckets: {
        '3.b': { standardCode: '3', specCode: 'b', narratives: [item('n3b', 'Advisory committee meets twice a year.')], evidenceText: [], evidenceFiles: [] },
      },
      tags: [], cvs: [], evidenceDocs: [],
      introductions: {
        document: { scope: 'document', items: [item('d1', 'Concentration pathways one two three.'), item('d2', 'Double Owl pathways.')] },
      },
      placeholderSections: [], approvedIds: [], discardedIds: [], itemSources: {}, mergeLog: [], lastUpdatedAt: new Date(),
    },
  })) as any;
}
const setApproved = (sub: any, pc: any, ids: string[]) =>
  request(app).post(`/api/submissions/${sub._id}/review/set-approved`).set('Authorization', `Bearer ${signTokenFor(pc as any)}`).send({ approvedIds: ids }).expect(200);

describe('Un-approve undoes the approve', () => {
  it('POSITIVE: un-approving every item takes the text back out of the editor', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const sub = await seed(pc._id);
    await setApproved(sub, pc, ['d1', 'd2', 'n3b']);
    let fresh: any = await Submission.findById(sub._id);
    expect(fresh.documentIntroduction).toContain('Concentration pathways');
    expect(fresh.narratives.get('3').get('b').content).toContain('Advisory committee');
    // un-approve ONE intro item → intro keeps only the other
    await setApproved(sub, pc, ['d2', 'n3b']);
    fresh = await Submission.findById(sub._id);
    expect(fresh.documentIntroduction).not.toContain('Concentration pathways');
    expect(fresh.documentIntroduction).toContain('Double Owl');
    // un-approve everything → both come back out
    await setApproved(sub, pc, []);
    fresh = await Submission.findById(sub._id);
    expect(fresh.documentIntroduction || '').toBe('');
    expect(fresh.narratives.get('3').get('b').content || '').toBe('');
  });

  it('NEGATIVE: text edited in the editor after approving is NOT removed by un-approving', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const sub = await seed(pc._id);
    await setApproved(sub, pc, ['d1', 'n3b']);
    // coordinator edits both in the editor
    await Submission.updateOne({ _id: sub._id }, { $set: {
      documentIntroduction: '<p>Concentration pathways one two three. Edited by hand.</p>',
      'narratives.3.b.content': '<p>Advisory committee meets twice a year. Edited.</p>',
    } });
    await setApproved(sub, pc, []);
    const fresh: any = await Submission.findById(sub._id);
    expect(fresh.documentIntroduction).toContain('Edited by hand.');
    expect(fresh.narratives.get('3').get('b').content).toContain('Edited.');
  });
});
