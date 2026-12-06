/**
 * Kennesaw 2026-12-06 — "In the Standard tab … not all items seem to have
 * transferred over." 10.b, 13.f and 21.j were each EDITED and then APPROVED, yet
 * ended up un-approved and empty in the Standards tab.
 *
 * Cause: a lost update between the two Review writes. The edit's autosave
 * (save-state) wrote the WHOLE aiReviewState — approvedIds included — from the
 * snapshot it loaded at the start of the request. When the Approve
 * (set-approved) landed while that autosave was still running, the autosave
 * finished last and put the old approved set back. The reverse race (Approve's
 * full-document save putting back pre-edit content) existed too.
 *
 * Each test holds one request's database write open, runs the other request to
 * completion in that window, then lets the first finish — the exact interleave.
 */
import { describe, expect, it, vi, afterEach } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../../src/index';
import { Submission } from '../../src/models/Submission';
import { createUser, signTokenFor } from '../helpers/factories';

afterEach(() => { vi.restoreAllMocks(); });

const item = (id: string, text: string) => ({ sectionId: id, heading: id, snippet: text, htmlSnippet: `<p>${text}</p>`, confidence: 0.9 });
const bucket = (std: string, spec: string, it: any) => ({ standardCode: std, specCode: spec, standardTitle: 'T', specPrompt: 'P', narratives: [it], evidenceText: [], evidenceFiles: [] });

async function seed(pcId: mongoose.Types.ObjectId) {
  return (await Submission.create({
    submissionId: `RACE-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    institutionName: 'Race U', programName: 'HS', programLevel: 'bachelors', submitterId: pcId,
    type: 'initial', status: 'in_progress',
    aiReviewState: {
      buckets: { '13.e': bucket('13', 'e', item('s13e', 'Thirteen e')), '13.f': bucket('13', 'f', item('s13f', 'Thirteen f original')) },
      tags: [], cvs: [], evidenceDocs: [], introductions: {}, placeholderSections: [],
      approvedIds: ['s13e'], discardedIds: [], itemSources: {}, mergeLog: [], lastUpdatedAt: new Date(),
    },
  })) as any;
}

async function state(id: any) {
  return ((await Submission.findById(id).lean()) as any).aiReviewState;
}

describe('Edit then Approve — neither write may undo the other', () => {
  it('POSITIVE: an Approve that lands while the edit autosave is running stays approved (and reaches the editor)', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const sub = await seed(pc._id);
    const auth = `Bearer ${signTokenFor(pc as any)}`;
    const edited = (await state(sub._id)).buckets;
    edited['13.f'].narratives[0] = { ...edited['13.f'].narratives[0], snippet: 'Thirteen f EDITED', htmlSnippet: '<p>Thirteen f EDITED</p>', editedAt: Date.now() };

    // Hold save-state's write; Approve 13.f completes in that window.
    const realUpdateOne = Submission.updateOne.bind(Submission);
    let held = false;
    vi.spyOn(Submission, 'updateOne').mockImplementation(((filter: any, update: any, ...rest: any[]) => {
      const set = update?.$set || {};
      const isSaveState = !held && ('aiReviewState' in set || 'aiReviewState.buckets' in set);
      if (isSaveState) {
        held = true;
        return (async () => {
          await request(app).post(`/api/submissions/${sub._id}/review/set-approved`).set('Authorization', auth)
            .send({ approvedIds: ['s13e', 's13f'] }).expect(200);
          return realUpdateOne(filter, update, ...rest);
        })();
      }
      return realUpdateOne(filter, update, ...rest);
    }) as any);

    await request(app).post(`/api/submissions/${sub._id}/review/save-state`).set('Authorization', auth)
      .send({ buckets: edited }).expect(200);
    expect(held).toBe(true);

    const st = await state(sub._id);
    expect(st.approvedIds.sort()).toEqual(['s13e', 's13f']);                      // approval survived
    expect(st.buckets['13.f'].narratives[0].snippet).toBe('Thirteen f EDITED');   // edit survived
    const fresh: any = await Submission.findById(sub._id).lean();
    expect(fresh.narratives['13'].f.content).toContain('Thirteen f');            // in the Standards tab
  });

  it('POSITIVE (reverse): an edit saved while Approve is running is not reverted by the Approve', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const sub = await seed(pc._id);
    const auth = `Bearer ${signTokenFor(pc as any)}`;
    const edited = (await state(sub._id)).buckets;
    edited['13.e'].narratives[0] = { ...edited['13.e'].narratives[0], snippet: 'Thirteen e EDITED', htmlSnippet: '<p>Thirteen e EDITED</p>', editedAt: Date.now() };

    // Hold Approve's document save; the edit autosave completes in that window.
    const realSave = (Submission.prototype as any).save;
    let held = false;
    vi.spyOn(Submission.prototype as any, 'save').mockImplementation(async function (this: any, ...args: any[]) {
      if (!held && String(this._id) === String(sub._id)) {
        held = true;
        await request(app).post(`/api/submissions/${sub._id}/review/save-state`).set('Authorization', auth)
          .send({ buckets: edited }).expect(200);
      }
      return realSave.apply(this, args);
    });

    await request(app).post(`/api/submissions/${sub._id}/review/set-approved`).set('Authorization', auth)
      .send({ approvedIds: ['s13e', 's13f'] }).expect(200);
    expect(held).toBe(true);

    const st = await state(sub._id);
    expect(st.buckets['13.e'].narratives[0].snippet).toBe('Thirteen e EDITED');
    expect(st.approvedIds.sort()).toEqual(['s13e', 's13f']);
  });

  it('NEGATIVE: an edit autosave on its own never changes approvals (un-approve stays un-approved)', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const sub = await seed(pc._id);
    const auth = `Bearer ${signTokenFor(pc as any)}`;
    const buckets = (await state(sub._id)).buckets;
    await request(app).post(`/api/submissions/${sub._id}/review/set-approved`).set('Authorization', auth)
      .send({ approvedIds: [] }).expect(200);
    await request(app).post(`/api/submissions/${sub._id}/review/save-state`).set('Authorization', auth)
      .send({ buckets, approvedIds: ['s13e', 's13f'] }).expect(200); // a stray field is ignored
    expect((await state(sub._id)).approvedIds).toEqual([]);
  });

  it('NEGATIVE: save-state on a submission with no review state yet still creates it', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const sub: any = await Submission.create({
      submissionId: `RACE-EMPTY-${Date.now().toString(36)}`, institutionName: 'Race U', programName: 'HS',
      programLevel: 'bachelors', submitterId: pc._id, type: 'initial', status: 'in_progress',
    });
    await request(app).post(`/api/submissions/${sub._id}/review/save-state`).set('Authorization', `Bearer ${signTokenFor(pc as any)}`)
      .send({ buckets: { '1.a': bucket('1', 'a', item('x1', 'One a')) } }).expect(200);
    const st = await state(sub._id);
    expect(st.buckets['1.a'].narratives[0].snippet).toBe('One a');
    expect(Array.isArray(st.approvedIds)).toBe(true);
  });
});
