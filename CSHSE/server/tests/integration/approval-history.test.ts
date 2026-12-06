/**
 * Approval history (2026-12-06): every Review decision is logged per item under
 * the user who made it, and the log is indexed + queryable by user.
 */
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import mongoose from 'mongoose';
import app from '../../src/index';
import { Submission } from '../../src/models/Submission';
import { AuditLogEntry } from '../../src/models/AuditLogEntry';
import { createUser, signTokenFor } from '../helpers/factories';

const item = (id: string, heading: string) => ({ sectionId: id, heading, snippet: `${heading} text`, htmlSnippet: `<p>${heading}</p>`, confidence: 0.9 });
const bucket = (std: string, spec: string, it: any) => ({ standardCode: std, specCode: spec, standardTitle: 'T', specPrompt: 'P', narratives: [it], evidenceText: [], evidenceFiles: [] });

async function seed(pcId: mongoose.Types.ObjectId) {
  return (await Submission.create({
    submissionId: `HIST-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    institutionName: 'History U', institutionId: new mongoose.Types.ObjectId(), programName: 'HS', programLevel: 'bachelors', submitterId: pcId,
    type: 'initial', status: 'in_progress',
    aiReviewState: {
      buckets: { '10.b': bucket('10', 'b', item('n10b', '10b. Describe how students receive this information')), '13.f': bucket('13', 'f', item('n13f', '13f. Constituency building')) },
      tags: [], cvs: [], introductions: {}, placeholderSections: [],
      evidenceDocs: [{ sectionId: 'doc1', docSubKind: 'paper', title: 'APPENDIX III 3 Advisory Committee Members', resolvedStd: '3', resolvedSpec: 'b' }],
      approvedIds: [], discardedIds: [], itemSources: {}, mergeLog: [], lastUpdatedAt: new Date(),
    },
  })) as any;
}
const post = (sub: any, user: any, path: string, body: any) =>
  request(app).post(`/api/submissions/${sub._id}/review/${path}`).set('Authorization', `Bearer ${signTokenFor(user)}`).send(body);

describe('Approval history', () => {
  it('POSITIVE: approve / un-approve / Finish review are logged per item under the user, with what the item is', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const sub = await seed(pc._id);
    await post(sub, pc, 'set-approved', { approvedIds: ['n10b', 'doc1'] }).expect(200);
    await post(sub, pc, 'set-approved', { approvedIds: ['doc1'] }).expect(200);
    await post(sub, pc, 'finish', {}).expect(200);

    const rows: any[] = await AuditLogEntry.find({ submissionId: sub._id }).sort({ _id: 1 }).lean();
    const by = (a: string) => rows.filter((r) => r.action === a).map((r) => r.targetId).sort();
    expect(by('review.approved')).toEqual(['doc1', 'n10b']);
    expect(by('review.unapproved')).toEqual(['n10b']);
    expect(by('review.discarded')).toEqual(['n10b', 'n13f']);
    expect(rows.every((r) => String(r.actorId) === String(pc._id) && r.targetType === 'review_item')).toBe(true);
    const doc = rows.find((r) => r.action === 'review.approved' && r.targetId === 'doc1');
    expect(doc.payload).toMatchObject({ kind: 'paper', spec: '3.b', label: 'APPENDIX III 3 Advisory Committee Members', via: 'approve-many', batchSize: 2 });
    const n = rows.find((r) => r.action === 'review.unapproved');
    expect(n.payload).toMatchObject({ kind: 'narrative', spec: '10.b', via: 'approve' });
    expect(rows.find((r) => r.action === 'review.discarded').payload.via).toBe('finish-review');
  });

  it('NEGATIVE: re-sending the same approvals logs nothing new', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const sub = await seed(pc._id);
    await post(sub, pc, 'set-approved', { approvedIds: ['n10b'] }).expect(200);
    await post(sub, pc, 'set-approved', { approvedIds: ['n10b'] }).expect(200);
    expect(await AuditLogEntry.countDocuments({ submissionId: sub._id })).toBe(1);
  });

  it('POSITIVE: the self-study history can be filtered by user and summarised per user', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const { user: admin } = await createUser({ role: 'admin' });
    const sub = await seed(pc._id);
    await post(sub, pc, 'set-approved', { approvedIds: ['n10b', 'n13f'] }).expect(200);
    await post(sub, admin, 'set-approved', { approvedIds: ['n10b', 'n13f', 'doc1'] }).expect(200);

    const all = await request(app).get(`/api/submissions/${sub._id}/review/approval-history`).set('Authorization', `Bearer ${signTokenFor(pc as any)}`).expect(200);
    expect(all.body.total).toBe(3);
    const pcRow = all.body.users.find((u: any) => u.userId === String(pc._id));
    expect(pcRow.approved).toBe(2);
    expect(all.body.users.find((u: any) => u.userId === String(admin._id)).approved).toBe(1);

    const mine = await request(app).get(`/api/submissions/${sub._id}/review/approval-history`).query({ userId: String(pc._id) })
      .set('Authorization', `Bearer ${signTokenFor(pc as any)}`).expect(200);
    expect(mine.body.entries.map((e: any) => e.sectionId).sort()).toEqual(['n10b', 'n13f']);
    expect(mine.body.entries.every((e: any) => e.userId === String(pc._id))).toBe(true);

    const item = await request(app).get(`/api/submissions/${sub._id}/review/approval-history`).query({ sectionId: 'doc1' })
      .set('Authorization', `Bearer ${signTokenFor(pc as any)}`).expect(200);
    expect(item.body.entries).toHaveLength(1);
    expect(item.body.entries[0]).toMatchObject({ action: 'review.approved', userId: String(admin._id), spec: '3.b' });
  });

  it("NEGATIVE: another institution's coordinator cannot read the history", async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const { user: other } = await createUser({ role: 'program_coordinator' });
    const sub = await seed(pc._id);
    await post(sub, pc, 'set-approved', { approvedIds: ['n10b'] }).expect(200);
    const r = await request(app).get(`/api/submissions/${sub._id}/review/approval-history`).set('Authorization', `Bearer ${signTokenFor(other as any)}`);
    expect([403, 404]).toContain(r.status);
  });

  it('POSITIVE: admin audit trail lists the users in the log and filters by user', async () => {
    const { user: pc } = await createUser({ role: 'program_coordinator' });
    const { user: admin } = await createUser({ role: 'admin' });
    const sub = await seed(pc._id);
    await post(sub, pc, 'set-approved', { approvedIds: ['n10b', 'n13f'] }).expect(200);
    const auth = `Bearer ${signTokenFor(admin as any)}`;
    const actors = await request(app).get('/api/admin/audit-log/actors').query({ action: 'review.approved' }).set('Authorization', auth).expect(200);
    expect(actors.body.actors.find((a: any) => a.actorId === String(pc._id)).count).toBe(2);
    const list = await request(app).get('/api/admin/audit-log').query({ actorId: String(pc._id) }).set('Authorization', auth).expect(200);
    expect(list.body.total).toBe(2);
    // NEGATIVE: a reader / PC cannot use the admin log
    await request(app).get('/api/admin/audit-log/actors').set('Authorization', `Bearer ${signTokenFor(pc as any)}`).expect(403);
  });

  it('the log is indexed by user', async () => {
    await AuditLogEntry.createIndexes();
    const names = (await AuditLogEntry.collection.indexes()).map((i: any) => i.name);
    expect(names).toEqual(expect.arrayContaining(['actorId_1_timestamp_-1', 'actorId_1_submissionId_1_timestamp_-1', 'submissionId_1_targetId_1_timestamp_-1']));
  });
});
