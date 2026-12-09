/**
 * File Library organisation (Kennesaw, Monica — 2026-12-07). Positive + negative
 * per item:
 *   1. Appendix from the delivered folder ("APPENDIX XVI …/x.docx") → filed with
 *      every spec citing Appendix XVI (at upload, and for existing files via
 *      route-appendix-files); a folder naming no appendix stays unassigned.
 *   2. Assign to Appendix → linked to every citing spec; an appendix nobody
 *      cites is refused.
 *   3. Assign to Standard with SEVERAL specs persists all of them.
 *   4. Duplicate detection: prefixed copy flagged; same name, other size not.
 *   6. Folder check: present / missing / not-in-folder.
 * Storage, text extraction and the AI placement client are spied (the suite
 * shares one module graph — vi.mock would be ignored).
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import app from '../../src/index';
import { Institution } from '../../src/models/Institution';
import { Submission } from '../../src/models/Submission';
import { SupportingEvidence } from '../../src/models/SupportingEvidence';
import { createUser, signTokenFor } from '../helpers/factories';
import * as s3 from '../../src/services/s3Service';
import * as ai from '../../src/services/cshseAiClient';
import * as indexer from '../../src/services/evidenceIndexer';

beforeAll(() => {
  vi.spyOn(s3, 'isS3Configured').mockReturnValue(true);
  vi.spyOn(s3, 'uploadFile').mockImplementation((async () => ({ bucket: 'test-bucket', key: 'k' })) as any);
  vi.spyOn(s3, 'generateS3Key').mockImplementation(((a: string, b: string, c: string) => `${a}/${b}/${c}-${Math.random().toString(36).slice(2)}`) as any);
  vi.spyOn(ai, 'extractFileText').mockImplementation((async () => ({ text: '' })) as any);
  vi.spyOn(ai, 'recommendPlacement').mockImplementation((async () => ({ std: '9', spec: 'a', confidence: 0.3 })) as any);
  vi.spyOn(indexer, 'indexEvidenceFile').mockImplementation((async () => undefined) as any);
});
afterAll(() => { vi.restoreAllMocks(); });

const CITE_XVI = 'Students practise case scenarios. See Appendix XVI HS 3110 Human Services Delivery Course: PowerPoint lectures, quizzes, rubrics.';

async function setup() {
  const inst = await Institution.create({
    name: `KSU-FL-${Date.now().toString(36)}`, type: 'university',
    address: { street: '1 Main', city: 'Kennesaw', state: 'GA', zip: '30144', country: 'USA' },
    primaryContact: { name: 'PC', email: 'pc@test.local', phone: '555' },
  });
  const { user } = await createUser({ role: 'program_coordinator', institutionId: String(inst._id) });
  (user as any).roleAssignments = [{ role: 'program_coordinator', institutionId: inst._id }];
  await user.save();
  const bucket = (std: string, spec: string, text: string) => ({ standardCode: std, specCode: spec, narratives: [{ sectionId: `s-${std}${spec}`, snippet: text, confidence: 0.9 }], evidenceText: [], evidenceFiles: [] });
  const sub = await Submission.create({
    submissionId: `KSU-FL-${Date.now().toString(36)}`, institutionName: inst.name, institutionId: inst._id,
    programName: 'Human Services', programLevel: 'bachelors', submitterId: user._id, type: 'initial', status: 'draft',
    aiReviewState: { buckets: {
      '11.a': bucket('11', 'a', `History of the profession. ${CITE_XVI}`),
      '13.a': bucket('13', 'a', `Interaction of human systems. ${CITE_XVI}`),
      '16.c': bucket('16', 'c', `Intervention skills. ${CITE_XVI}`),
      '4.a': bucket('4', 'a', 'Program evaluation is described in the narrative; see Appendix IV Standard IV Program Evaluation.'),
      '21.e': bucket('21', 'e', 'Agencies follow the CORE Manual for internships.'),
    }, evidenceDocs: [] },
  });
  const mk = (name: string, extra: any = {}) => SupportingEvidence.create({
    institutionId: inst._id, submissionId: sub._id, uploadedBy: user._id, evidenceType: 'document',
    file: { filename: name, originalName: name, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: extra.size ?? 100, s3Key: extra.s3Key ?? `key/${name}/${Math.random()}`, storageType: 's3', uploadedBy: user._id },
    ...(extra.standardCode ? { standardCode: extra.standardCode, specCode: extra.specCode } : {}),
    metadata: extra.metadata || {},
    isCurrentVersion: extra.isCurrentVersion ?? true, isDeleted: false,
  });
  return { inst, sub, user, token: signTokenFor(user), mk };
}

const docx = Buffer.from('PK\u0003\u0004 fake docx');
const get = async (id: any) => (await SupportingEvidence.findById(id).lean()) as any;

describe('1. appendix from the delivered folder', () => {
  it('a file in "APPENDIX XVI …/" is filed with EVERY spec citing Appendix XVI at upload (positive)', async () => {
    const { sub, token } = await setup();
    const res = await request(app).post(`/api/submissions/${sub._id}/review/bulk-evidence`)
      .set('Authorization', `Bearer ${token}`)
      .field('paths', JSON.stringify(['APPENDIX XVI HS 3110 SAMPLE FILES OF PP LECTURES QUIZ RUBRIC STUDENT PAPERS/APPENDIX XVI Unit 2 Culture and Poverty/week 6 scnarios.docx']))
      .attach('files', docx, { filename: 'week 6 scnarios.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    expect(res.status).toBe(200);
    const row = res.body.added[0];
    expect(['11', '13', '16']).toContain(row.placedStd);
    const ev = await SupportingEvidence.findOne({ submissionId: sub._id, 'file.originalName': 'week 6 scnarios.docx' }).lean() as any;
    expect(['11', '13', '16']).toContain(ev.standardCode);
    expect(ev.metadata.appendixRoute).toMatchObject({ appendix: 'XVI', source: 'folder' });
    expect([...ev.metadata.appendixRoute.citedIn].sort()).toEqual(['11.a', '13.a', '16.c']);
  });

  it('a folder that names no appendix leaves the file unassigned (negative)', async () => {
    const { sub, token } = await setup();
    const res = await request(app).post(`/api/submissions/${sub._id}/review/bulk-evidence`)
      .set('Authorization', `Bearer ${token}`)
      .field('paths', JSON.stringify(['EXTRA FILES/Misc/notes from meeting.docx']))
      .attach('files', docx, { filename: 'notes from meeting.docx', contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    expect(res.status).toBe(200);
    expect(res.body.added[0].placedStd).toBeNull();
    const ev = await SupportingEvidence.findOne({ submissionId: sub._id, 'file.originalName': 'notes from meeting.docx' }).lean() as any;
    expect(ev.standardCode).toBeUndefined();
    expect(ev.metadata?.appendixRoute).toBeUndefined();
  });

  it('existing unassigned files: insights suggest "Appendix XVI → 11.a, 13.a, 16.c" and route-appendix-files files them (positive)', async () => {
    const { sub, token, mk } = await setup();
    const inFolder = await mk('week 6 scnarios.docx', { metadata: { sourcePath: 'APPENDIX XVI HS 3110/Unit 2/week 6 scnarios.docx' } });
    const arabic = await mk('2026 TRANSFER DATA.xlsx', { metadata: { sourcePath: 'APPENDIX 16/EXTRA FILES/2026 TRANSFER DATA.xlsx' } });
    const loose = await mk('random.docx', { metadata: { sourcePath: 'Misc/random.docx' } });
    const ins = await request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`).set('Authorization', `Bearer ${token}`);
    expect(ins.status).toBe(200);
    const xvi = ins.body.appendices.find((a: any) => a.appendix === 16);
    expect(xvi).toMatchObject({ label: 'XVI', citedIn: ['11.a', '13.a', '16.c'] });
    expect(xvi.title).toMatch(/^Appendix XVI — HS 3110 Human Services Delivery/);
    const f = (id: any) => ins.body.files.find((x: any) => x.id === String(id));
    expect(f(inFolder._id).appendixSuggestion).toMatchObject({ appendix: 16, citedIn: ['11.a', '13.a', '16.c'], source: 'folder' });
    expect(f(arabic._id).appendixSuggestion).toMatchObject({ appendix: 16 });
    expect(f(loose._id).appendixSuggestion).toBeNull();

    const r = await request(app).post(`/api/submissions/${sub._id}/evidence/route-appendix-files`).set('Authorization', `Bearer ${token}`).send({});
    expect(r.status).toBe(200);
    expect(r.body.routed).toBe(2);
    expect(['11', '13', '16']).toContain((await get(inFolder._id)).standardCode);
    expect((await get(arabic._id)).metadata.appendixRoute.citedIn).toEqual(['11.a', '13.a', '16.c']);
    expect((await get(loose._id)).standardCode).toBeUndefined();
  });
});

describe('2. Assign to Appendix', () => {
  it('links the file to every spec citing the appendix (positive)', async () => {
    const { sub, token, mk } = await setup();
    const ev = await mk('Podcast assignment.docx');
    const r = await request(app).post(`/api/submissions/${sub._id}/evidence-library/${ev._id}/assign-appendix`)
      .set('Authorization', `Bearer ${token}`).send({ appendix: 'XVI' });
    expect(r.status).toBe(200);
    const saved = await get(ev._id);
    expect(['11', '13', '16']).toContain(saved.standardCode);
    expect(saved.metadata.appendixRoute).toMatchObject({ appendix: 'XVI', source: 'assigned', citedIn: ['11.a', '13.a', '16.c'] });
    expect(saved.tags).toContain('appendix-routed');
  });

  it('an appendix no answer cites is refused and the file is unchanged (negative)', async () => {
    const { sub, token, mk } = await setup();
    const ev = await mk('Podcast assignment.docx');
    const r = await request(app).post(`/api/submissions/${sub._id}/evidence-library/${ev._id}/assign-appendix`)
      .set('Authorization', `Bearer ${token}`).send({ appendix: 'XXII' });
    expect(r.status).toBe(400);
    expect(r.body.error).toMatch(/No answer .* cites Appendix XXII/);
    const saved = await get(ev._id);
    expect(saved.standardCode).toBeUndefined();
    expect(saved.metadata?.appendixRoute).toBeUndefined();
  });

  it('a reader cannot assign (negative)', async () => {
    const { sub, mk } = await setup();
    const ev = await mk('x.docx');
    const { user: reader } = await createUser({ role: 'reader' });
    const r = await request(app).post(`/api/submissions/${sub._id}/evidence-library/${ev._id}/assign-appendix`)
      .set('Authorization', `Bearer ${signTokenFor(reader)}`).send({ appendix: 'XVI' });
    expect(r.status).toBe(403);
  });
});

describe('3. Assign to Standard — several specs', () => {
  it('persists every chosen spec: the first as the standard, the rest as links (positive)', async () => {
    const { sub, token, mk } = await setup();
    const ev = await mk('Advisory board minutes.pdf');
    const r = await request(app).put(`/api/submissions/${sub._id}/evidence-library/${ev._id}/specs`)
      .set('Authorization', `Bearer ${token}`)
      .send({ specs: [{ standardCode: '4', specCode: 'a' }, { standardCode: '13', specCode: 'b' }, { standardCode: '4', specCode: 'a' }] });
    expect(r.status).toBe(200);
    const saved = await get(ev._id);
    expect(saved).toMatchObject({ standardCode: '4', specCode: 'a' });
    expect(saved.metadata.linkedSpecs).toEqual([{ standardCode: '13', specCode: 'b' }]);
    // Reducing to one spec drops the old link.
    await request(app).put(`/api/submissions/${sub._id}/evidence-library/${ev._id}/specs`)
      .set('Authorization', `Bearer ${token}`).send({ specs: [{ standardCode: '7', specCode: 'b' }] });
    const again = await get(ev._id);
    expect(again).toMatchObject({ standardCode: '7', specCode: 'b' });
    expect(again.metadata.linkedSpecs).toEqual([]);
  });

  it('no valid spec is refused and nothing changes (negative)', async () => {
    const { sub, token, mk } = await setup();
    const ev = await mk('Advisory board minutes.pdf', { standardCode: '5', specCode: 'a' });
    const r = await request(app).put(`/api/submissions/${sub._id}/evidence-library/${ev._id}/specs`)
      .set('Authorization', `Bearer ${token}`).send({ specs: [{ standardCode: '99', specCode: 'a' }, { standardCode: 'x' }] });
    expect(r.status).toBe(400);
    expect(await get(ev._id)).toMatchObject({ standardCode: '5', specCode: 'a' });
  });
});

describe('4. duplicate detection', () => {
  it('flags an unassigned file that duplicates a filed, appendix-prefixed copy (positive)', async () => {
    const { sub, token, mk } = await setup();
    const filed = await mk('APPENDIX XVI Podcast_Final_Rubric.docx', { size: 2048, standardCode: '16', specCode: 'c', metadata: { appendixRoute: { appendix: 'XVI', citedIn: ['11.a', '13.a', '16.c'] } } });
    const copy = await mk('Podcast_Final_Rubric.docx', { size: 2048 });
    const copy2 = await mk('Podcast Final Rubric (1).docx', { size: 2048 });
    const ins = await request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`).set('Authorization', `Bearer ${token}`);
    const f = (id: any) => ins.body.files.find((x: any) => x.id === String(id));
    expect(f(copy._id).duplicateOf).toMatchObject({ id: String(filed._id), name: 'APPENDIX XVI Podcast_Final_Rubric.docx', standardCode: '16', specCode: 'c', appendix: 'XVI' });
    expect(f(copy2._id).duplicateOf).toMatchObject({ id: String(filed._id) });
    expect(f(filed._id).duplicateOf).toBeNull();
    // Never auto-deleted.
    expect((await get(copy._id)).isDeleted).toBe(false);
  });

  it('same name but a different size, or the same stored object, is NOT a duplicate (negative)', async () => {
    const { sub, token, mk } = await setup();
    await mk('APPENDIX XVI Podcast_Final_Rubric.docx', { size: 2048, standardCode: '16', specCode: 'c' });
    const other = await mk('Podcast_Final_Rubric.docx', { size: 4096 });
    const a = await mk('Syllabus HS 3110.pdf', { size: 500, s3Key: 'same/object', standardCode: '11', specCode: 'a' });
    const b = await mk('Syllabus HS 3110.pdf', { size: 500, s3Key: 'same/object', standardCode: '13', specCode: 'a' });
    const ins = await request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`).set('Authorization', `Bearer ${token}`);
    const f = (id: any) => ins.body.files.find((x: any) => x.id === String(id));
    expect(f(other._id).duplicateOf).toBeNull();
    expect(f(a._id).duplicateOf).toBeNull();
    expect(f(b._id).duplicateOf).toBeNull();
  });
});

describe('6. check a folder against the library', () => {
  it('classifies present / missing / library-only (positive)', async () => {
    const { sub, token, mk } = await setup();
    const filed = await mk('APPENDIX XVI Podcast_Final_Rubric.docx', { size: 2048, standardCode: '16', specCode: 'c' });
    const libOnly = await mk('Old brochure.pdf', { size: 77, standardCode: '1', specCode: 'a' });
    const r = await request(app).post(`/api/submissions/${sub._id}/evidence-library/compare-folder`)
      .set('Authorization', `Bearer ${token}`)
      .send({ files: [
        { path: 'KSU/APPENDIX XVI/Podcast_Final_Rubric.docx', size: 2048 },
        { path: 'KSU/APPENDIX XVI/New lecture.pptx', size: 999 },
        { path: 'KSU/APPENDIX XVI/APPENDIX XVI Podcast_Final_Rubric - Copy.docx', size: 1 },
      ] });
    expect(r.status).toBe(200);
    expect(r.body.counts).toMatchObject({ folder: 3, present: 1, missing: 1, changed: 1, notInFolder: 1 });
    expect(r.body.allGood).toBe(false);
    expect(r.body.present[0]).toMatchObject({ path: 'KSU/APPENDIX XVI/Podcast_Final_Rubric.docx', match: { id: String(filed._id), standardCode: '16' } });
    expect(r.body.missing.map((m: any) => m.path)).toContain('KSU/APPENDIX XVI/New lecture.pptx');
    // Same name, different size → a DIFFERENT VERSION, never offered for upload.
    expect(r.body.missing.map((m: any) => m.path)).not.toContain('KSU/APPENDIX XVI/APPENDIX XVI Podcast_Final_Rubric - Copy.docx');
    expect(r.body.changed[0]).toMatchObject({ path: 'KSU/APPENDIX XVI/APPENDIX XVI Podcast_Final_Rubric - Copy.docx', library: { id: String(filed._id), size: 2048 } });
    expect(r.body.notInFolder[0]).toMatchObject({ id: String(libOnly._id), name: 'Old brochure.pdf' });
  });

  it('POSITIVE: a complete folder with no duplicates or replacements is "all good"', async () => {
    const { sub, token, mk } = await setup();
    await mk('APPENDIX XVI Podcast_Final_Rubric.docx', { size: 2048, standardCode: '16', specCode: 'c' });
    await mk('Learning Contract.pdf', { size: 300, standardCode: '21', specCode: 'a' });
    // An identical re-upload that replaced an older copy: nothing was lost.
    await mk('Learning Contract.pdf', { size: 300, standardCode: '21', specCode: 'a', isCurrentVersion: false });
    const r = await request(app).post(`/api/submissions/${sub._id}/evidence-library/compare-folder`)
      .set('Authorization', `Bearer ${token}`)
      .send({ files: [
        { path: 'KSU/APPENDIX XVI/Podcast_Final_Rubric.docx', size: 2048 },
        { path: 'KSU/APPENDIX XXI/Learning Contract.pdf', size: 300 },
      ] });
    expect(r.body.counts).toMatchObject({ folder: 2, present: 2, missing: 0, changed: 0, folderDuplicates: 0, libraryDuplicates: 0, replaced: 1, replacedDifferent: 0 });
    expect(r.body.allGood).toBe(true);
  });

  it('NEGATIVE: duplicates in the folder or library and a replacement that lost a different file are all reported', async () => {
    const { sub, token, mk } = await setup();
    await mk('Syllabus.pdf', { size: 500, standardCode: '11', specCode: 'a' });
    await mk('APPENDIX XVI Syllabus.pdf', { size: 500 }); // library duplicate (same name once the prefix is ignored, same size)
    const lost = await mk('Minutes.docx', { size: 111, standardCode: '3', specCode: 'b', isCurrentVersion: false });
    await mk('Minutes.docx', { size: 999, standardCode: '3', specCode: 'b' });
    const r = await request(app).post(`/api/submissions/${sub._id}/evidence-library/compare-folder`)
      .set('Authorization', `Bearer ${token}`)
      .send({ files: [
        { path: 'KSU/APPENDIX 4/Syllabus.pdf', size: 500 },
        { path: 'KSU/APPENDIX 10/Syllabus.pdf', size: 500 },
        { path: 'KSU/APPENDIX III/Minutes.docx', size: 999 },
      ] });
    expect(r.body.allGood).toBe(false);
    expect(r.body.folderDuplicates).toEqual([{ name: 'Syllabus.pdf', size: 500, paths: ['KSU/APPENDIX 4/Syllabus.pdf', 'KSU/APPENDIX 10/Syllabus.pdf'] }]);
    expect(r.body.libraryDuplicates).toHaveLength(1);
    expect(r.body.replaced).toEqual([expect.objectContaining({ id: String(lost._id), size: 111, identical: false, current: expect.objectContaining({ size: 999 }) })]);
  });

  it('a request without a listing is refused (negative)', async () => {
    const { sub, token } = await setup();
    const r = await request(app).post(`/api/submissions/${sub._id}/evidence-library/compare-folder`)
      .set('Authorization', `Bearer ${token}`).send({});
    expect(r.status).toBe(400);
  });
});

// Kennesaw (2026-12-07): "link a file to an appendix file — when the appendix
// is shown, the list of linked files appears along with the appendix file."
describe('7. link a file to an appendix file', () => {
  const link = (sub: any, token: string, id: any, parentId: any) =>
    request(app).put(`/api/submissions/${sub._id}/evidence-library/${id}/appendix-parent`)
      .set('Authorization', `Bearer ${token}`).send({ parentId });
  const insight = async (sub: any, token: string, id: any) => {
    const r = await request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`).set('Authorization', `Bearer ${token}`);
    return r.body.files.find((x: any) => x.id === String(id));
  };

  it('POSITIVE: the appendix lists its linked files; the file shows its appendix; unlink removes it', async () => {
    const { sub, token, mk } = await setup();
    const appx = await mk('APPENDIX XVI HS 3110 Human Services Delivery Course.docx', { standardCode: '11', specCode: 'a' });
    const rubric = await mk('Podcast_Final_Rubric.docx');
    const video = await mk('Week 3 lecture.mp4');
    expect((await link(sub, token, rubric._id, appx._id)).status).toBe(200);
    expect((await link(sub, token, video._id, appx._id)).status).toBe(200);
    const a = await insight(sub, token, appx._id);
    expect(a.linkedFiles.map((f: any) => f.name)).toEqual(['Podcast_Final_Rubric.docx', 'Week 3 lecture.mp4']);
    const r = await insight(sub, token, rubric._id);
    expect(r.appendixParent).toMatchObject({ id: String(appx._id), name: 'APPENDIX XVI HS 3110 Human Services Delivery Course.docx', appendix: 'XVI' });
    expect((await link(sub, token, rubric._id, null)).status).toBe(200);
    expect((await insight(sub, token, appx._id)).linkedFiles.map((f: any) => f.name)).toEqual(['Week 3 lecture.mp4']);
    expect((await insight(sub, token, rubric._id)).appendixParent).toBeNull();
  });

  it('NEGATIVE: not to a non-appendix file, not to itself, no chains, not by a reader, not across submissions', async () => {
    const { sub, token, mk } = await setup();
    const appx = await mk('APPENDIX XVI HS 3110 Course.docx', { standardCode: '11', specCode: 'a' });
    const plain = await mk('Brochure.pdf');
    const child = await mk('Rubric.docx');
    const other = await mk('Handout.docx');
    expect((await link(sub, token, child._id, plain._id)).status).toBe(400);
    expect((await link(sub, token, appx._id, appx._id)).status).toBe(400);
    expect((await link(sub, token, child._id, appx._id)).status).toBe(200);
    // child is linked → cannot be a parent; appx has children → cannot be linked itself
    const appx2 = await mk('APPENDIX XVII Policy Course.docx');
    expect((await link(sub, token, other._id, child._id)).status).toBe(400);
    expect((await link(sub, token, appx._id, appx2._id)).status).toBe(400);
    const { user: reader } = await createUser({ role: 'reader' });
    const rr = await request(app).put(`/api/submissions/${sub._id}/evidence-library/${other._id}/appendix-parent`)
      .set('Authorization', `Bearer ${signTokenFor(reader)}`).send({ parentId: String(appx._id) });
    expect(rr.status).toBe(403);
    const s2 = await setup();
    const foreign = await s2.mk('APPENDIX XVI Other school.docx');
    expect((await link(sub, token, other._id, foreign._id)).status).toBe(404);
    expect((await insight(sub, token, appx._id)).linkedFiles.map((f: any) => f.name)).toEqual(['Rubric.docx']);
  });
});

describe('7b. a linked file is filed with its appendix', () => {
  it('POSITIVE: an unassigned file linked to an appendix file is filed where the appendix is; NEGATIVE: an already-filed file keeps its own filing', async () => {
    const { sub, token, mk } = await setup();
    const appx = await mk('APPENDIX XVI HS 3110 Course.docx', { standardCode: '11', specCode: 'a' });
    const loose = await mk('Rubric.docx');
    const filed = await mk('Handout.docx', { standardCode: '16', specCode: 'c' });
    for (const id of [loose._id, filed._id]) {
      const r = await request(app).put(`/api/submissions/${sub._id}/evidence-library/${id}/appendix-parent`)
        .set('Authorization', `Bearer ${token}`).send({ parentId: String(appx._id) });
      expect(r.status).toBe(200);
    }
    expect(await get(loose._id)).toMatchObject({ standardCode: '11', specCode: 'a' });
    expect(await get(filed._id)).toMatchObject({ standardCode: '16', specCode: 'c' });
  });
});

describe('8. Kennesaw Dec 8: duplicates, file list, faculty matrix', () => {
  it('POSITIVE: "File by appendix folder" leaves an exact copy of a FILED file alone (no second filing); a new folder file is filed', async () => {
    const { sub, token, mk } = await setup();
    await mk('APPENDIX XVI Podcast_Final_Rubric.docx', { size: 33208, standardCode: '13', specCode: 'a' });
    const copy = await mk('Podcast_Final_Rubric.docx', { size: 33208, metadata: { sourcePath: 'APPENDIX XVI HS 3110/APPENDIX XVI Unit III/Podcast_Final_Rubric.docx' } });
    const fresh = await mk('Sample Paper Poverty Sim Reflection.docx', { size: 999, metadata: { sourcePath: 'APPENDIX XVI HS 3110/APPENDIX XVI Unit 2/Sample Paper Poverty Sim Reflection.docx' } });
    const r = await request(app).post(`/api/submissions/${sub._id}/evidence/route-appendix-files`).set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect((await get(copy._id)).standardCode).toBeFalsy();
    expect(['11', '13', '16']).toContain((await get(fresh._id)).standardCode);
  });

  it('POSITIVE: delete-duplicates soft-deletes only unfiled copies of filed files; NEGATIVE: filed files, copies of unfiled files and other sizes stay', async () => {
    const { sub, token, mk } = await setup();
    const orig = await mk('APPENDIX XVI Videos.docx', { size: 64239, standardCode: '13', specCode: 'a' });
    const copy = await mk('Videos.docx', { size: 64239 });
    const filedCopy = await mk('APPENDIX XVI Movie_Critique_Rubric.docx', { size: 500, standardCode: '12', specCode: 'd' });
    const filedCopy2 = await mk('Movie_Critique_Rubric.docx', { size: 500, standardCode: '20', specCode: 'c' });
    const a = await mk('Notes.docx', { size: 70 });
    const b = await mk('APPENDIX XVI Notes.docx', { size: 70 }); // neither filed
    const other = await mk('Videos (1).docx', { size: 1 });
    const r = await request(app).post(`/api/submissions/${sub._id}/evidence-library/delete-duplicates`).set('Authorization', `Bearer ${token}`);
    expect(r.status).toBe(200);
    expect(r.body.deleted).toBe(1);
    expect((await get(copy._id)).isDeleted).toBe(true);
    for (const keep of [orig, filedCopy, filedCopy2, a, b, other]) expect((await get(keep._id)).isDeleted).toBe(false);
  });

  it('NEGATIVE: a reader cannot delete duplicates', async () => {
    const { sub, inst, mk } = await setup();
    await mk('APPENDIX XVI Videos.docx', { size: 64239, standardCode: '13', specCode: 'a' });
    const copy = await mk('Videos.docx', { size: 64239 });
    const { user: reader } = await createUser({ role: 'reader', institutionId: String(inst._id) });
    const r = await request(app).post(`/api/submissions/${sub._id}/evidence-library/delete-duplicates`).set('Authorization', `Bearer ${signTokenFor(reader)}`);
    expect(r.status).toBeGreaterThanOrEqual(403);
    expect((await get(copy._id)).isDeleted).toBe(false);
  });

  it('POSITIVE: the file list (CSV) lists every file by appendix with status and citing answers, plus cited appendices with no file', async () => {
    const { sub, token, mk } = await setup();
    await mk('APPENDIX XVI Videos.docx', { size: 64239, standardCode: '13', specCode: 'a' });
    await mk('Videos.docx', { size: 64239 });
    await mk('week 6 scnarios.docx', { size: 5, metadata: { sourcePath: 'APPENDIX XVI HS 3110/Unit 2/week 6 scnarios.docx' } });
    await mk('CSHSE Baccalaureate Matrix.xlsx', { size: 9 });
    await mk('Budget 2026.pdf', { size: 8, standardCode: '9', specCode: 'a' });
    const j = await request(app).get(`/api/submissions/${sub._id}/evidence-library/appendix-map.csv?format=json`).set('Authorization', `Bearer ${token}`);
    expect(j.status).toBe(200);
    const rows = j.body.rows as any[];
    const by = (f: string) => rows.find((r) => r.file === f);
    expect(by('APPENDIX XVI Videos.docx')).toMatchObject({ appendix: 'Appendix XVI', filedUnder: '13.a', status: 'Filed', appendixCitedIn: '11.a, 13.a, 16.c' });
    expect(by('Videos.docx').status).toBe('Duplicate copy');
    expect(by('week 6 scnarios.docx')).toMatchObject({ appendix: 'Appendix XVI', status: 'Not filed yet', folder: 'APPENDIX XVI HS 3110/Unit 2' });
    expect(by('CSHSE Baccalaureate Matrix.xlsx').status).toMatch(/Not part of the self-study/);
    expect(by('Budget 2026.pdf')).toMatchObject({ appendix: '', filedUnder: '9.a', status: 'Filed' });
    // Appendix IV is cited (4.a) but has no file → its own row.
    expect(rows.find((r) => r.appendix === 'Appendix IV')).toMatchObject({ file: '', status: 'No file in the library' });
    // Appendix order, files without an appendix last.
    expect(rows.findIndex((r) => r.appendix === 'Appendix IV')).toBeLessThan(rows.findIndex((r) => r.appendix === 'Appendix XVI'));
    expect(rows[rows.length - 1].appendix).toBe('');
    const csv = await request(app).get(`/api/submissions/${sub._id}/evidence-library/appendix-map.csv`).set('Authorization', `Bearer ${token}`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toMatch(/text\/csv/);
    expect(csv.text.split('\r\n')[0]).toBe('﻿Appendix,Appendix title,File,Folder,Filed under,Status,Answers that cite this appendix,Note');
  });

  it('NEGATIVE: the file list is not available for another institution\'s self-study', async () => {
    const { sub } = await setup();
    const other = await setup();
    const r = await request(app).get(`/api/submissions/${sub._id}/evidence-library/appendix-map.csv`).set('Authorization', `Bearer ${other.token}`);
    expect([403, 404]).toContain(r.status);
  });

  it('POSITIVE: an "Appendix X Faculty Matrix" upload is NOT excluded as a curriculum matrix (the CSHSE matrix still is)', async () => {
    const { mk } = await setup();
    const f = await mk('Appendix X Faculty Matrix for Human Services Core Classes.docx', { size: 3 });
    expect((await get(f._id)).tags || []).not.toContain('excluded:curriculum-matrix');
    const m = await mk('APPENDIX IX CSHSE Baccalaureate Matrix.xlsx', { size: 4 });
    expect((await get(m._id)).tags).toContain('excluded:curriculum-matrix');
  });
});

describe('9. Kennesaw Dec 9: remove a link (not the file); warn before deleting a file used elsewhere', () => {
  const route = (citedIn: string[]) => ({ appendixRoute: { appendix: 'XVI', standardCode: '13', specCode: 'a', citedIn, source: 'name', at: new Date() } });
  const pc = (r: any, token: string) => r.set('Authorization', `Bearer ${token}`);

  it('POSITIVE: links to an answer that no longer cites the appendix are dropped (insights + stored list)', async () => {
    const { sub, token, mk } = await setup();
    const f = await mk('APPENDIX XVI Videos.docx', { standardCode: '13', specCode: 'a', metadata: route(['10.b', '11.a', '13.a', '16.c']) });
    const ins = await pc(request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`), token);
    expect(ins.status).toBe(200);
    expect(ins.body.files.find((x: any) => x.id === String(f._id)).placements).toEqual({ filedUnder: '13.a', linkedTo: ['11.a', '16.c'] });
    expect((await get(f._id)).metadata.appendixRoute.citedIn).toEqual(['11.a', '13.a', '16.c']);
  });

  it('NEGATIVE: an appendix the text no longer cites at all keeps its stored links (never wiped)', async () => {
    const { sub, token, mk } = await setup();
    const f = await mk('APPENDIX XXII Exams.docx', { standardCode: '12', specCode: 'a', metadata: { appendixRoute: { appendix: 'XXII', standardCode: '12', specCode: 'a', citedIn: ['12.a', '12.b'], source: 'name', at: new Date() } } });
    await pc(request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`), token);
    expect((await get(f._id)).metadata.appendixRoute.citedIn).toEqual(['12.a', '12.b']);
  });

  it('POSITIVE: "Remove from 11.a" removes only that link — the file stays, filed where it was, still linked elsewhere', async () => {
    const { sub, token, mk } = await setup();
    const f = await mk('APPENDIX XVI Videos.docx', { standardCode: '13', specCode: 'a', metadata: { ...route(['11.a', '13.a', '16.c']), linkedSpecs: [{ standardCode: '4', specCode: 'a' }] } });
    const r = await pc(request(app).post(`/api/submissions/${sub._id}/evidence-library/${f._id}/unlink`), token).send({ spec: '11.a' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ filedUnder: '13.a', linkedTo: ['4.a', '16.c'] });
    const s = await get(f._id);
    expect(s.isDeleted).toBe(false);
    expect(s).toMatchObject({ standardCode: '13', specCode: 'a' });
    expect(s.metadata.appendixRoute.citedIn).toEqual(['13.a', '16.c']);
    // An extra Standard is removed the same way.
    const r2 = await pc(request(app).post(`/api/submissions/${sub._id}/evidence-library/${f._id}/unlink`), token).send({ spec: '4.a' });
    expect(r2.body.linkedTo).toEqual(['16.c']);
    expect((await get(f._id)).metadata.linkedSpecs).toEqual([]);
  });

  it('POSITIVE: "Remove from all other answers" keeps the file filed where it is; removing where it is FILED moves it to its next link', async () => {
    const { sub, token, mk } = await setup();
    const f = await mk('2026 TRANSFER DATA.xlsx', { standardCode: '13', specCode: 'a', metadata: route(['11.a', '13.a', '16.c']) });
    const r = await pc(request(app).post(`/api/submissions/${sub._id}/evidence-library/${f._id}/unlink`), token).send({ spec: '*others' });
    expect(r.body).toMatchObject({ filedUnder: '13.a', linkedTo: [] });
    const g = await mk('APPENDIX XVI Rubric.docx', { standardCode: '11', specCode: 'a', metadata: route(['11.a', '13.a', '16.c']) });
    const m = await pc(request(app).post(`/api/submissions/${sub._id}/evidence-library/${g._id}/unlink`), token).send({ spec: '11.a' });
    expect(m.status).toBe(200);
    expect(m.body).toMatchObject({ filedUnder: '13.a', linkedTo: ['16.c'] });
    expect(await get(g._id)).toMatchObject({ standardCode: '13', specCode: 'a', isDeleted: false });
  });

  it('NEGATIVE: removing the ONLY place a file is filed is refused (it never becomes unassigned); a reader cannot remove links', async () => {
    const { sub, inst, token, mk } = await setup();
    const f = await mk('Budget 2026.pdf', { standardCode: '9', specCode: 'a' });
    const r = await pc(request(app).post(`/api/submissions/${sub._id}/evidence-library/${f._id}/unlink`), token).send({ spec: '9.a' });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatch(/only place .* Change Standard.* Delete/);
    expect(await get(f._id)).toMatchObject({ standardCode: '9', specCode: 'a' });
    const g = await mk('APPENDIX XVI Videos.docx', { standardCode: '13', specCode: 'a', metadata: route(['11.a', '13.a', '16.c']) });
    const { user: reader } = await createUser({ role: 'reader', institutionId: String(inst._id) });
    const rr = await request(app).post(`/api/submissions/${sub._id}/evidence-library/${g._id}/unlink`).set('Authorization', `Bearer ${signTokenFor(reader)}`).send({ spec: '11.a' });
    expect(rr.status).toBe(403);
    expect((await get(g._id)).metadata.appendixRoute.citedIn).toEqual(['11.a', '13.a', '16.c']);
  });

  it('NEGATIVE: deleting a file linked to other answers is refused with where it is used; POSITIVE: with ?confirm=in-use it is deleted', async () => {
    const { sub, token, mk } = await setup();
    const f = await mk('APPENDIX XVI Videos.docx', { standardCode: '13', specCode: 'a', metadata: route(['11.a', '13.a', '16.c']) });
    const r = await pc(request(app).delete(`/api/submissions/${sub._id}/evidence/${f._id}`), token);
    expect(r.status).toBe(409);
    expect(r.body).toMatchObject({ code: 'FILE_IN_USE', usage: { filedUnder: '13.a', linkedTo: ['11.a', '16.c'] } });
    expect((await get(f._id)).isDeleted).toBe(false);
    const u = await pc(request(app).get(`/api/submissions/${sub._id}/evidence-library/${f._id}/usage`), token);
    expect(u.body).toMatchObject({ usedElsewhere: true, filedUnder: '13.a', linkedTo: ['11.a', '16.c'] });
    const ok = await pc(request(app).delete(`/api/submissions/${sub._id}/evidence/${f._id}?confirm=in-use`), token);
    expect(ok.status).toBe(200);
    expect((await get(f._id)).isDeleted).toBe(true);
  });

  it('NEGATIVE: an appendix file with linked files is guarded too; POSITIVE: a file filed in one place only deletes without the guard', async () => {
    const { sub, token, mk } = await setup();
    const parent = await mk('APPENDIX XVI Course.docx', { standardCode: '13', specCode: 'a' });
    await mk('Rubric.docx', { standardCode: '13', specCode: 'a', metadata: { appendixParentId: String(parent._id) } });
    const r = await pc(request(app).delete(`/api/submissions/${sub._id}/evidence/${parent._id}`), token);
    expect(r.status).toBe(409);
    expect(r.body.usage.linkedFiles).toEqual(['Rubric.docx']);
    const solo = await mk('Budget 2026.pdf', { standardCode: '9', specCode: 'a' });
    const d = await pc(request(app).delete(`/api/submissions/${sub._id}/evidence/${solo._id}`), token);
    expect(d.status).toBe(200);
    expect((await get(solo._id)).isDeleted).toBe(true);
  });
});

describe('10. Kennesaw Dec 9: "APPENDIX XII …" in the APPENDIX XVII folder', () => {
  it('POSITIVE: the mislabelled copy is the duplicate (even when older); its correctly named twin is kept; insights flag it', async () => {
    const { findDuplicates, nameFolderMismatch, toLibraryFileLite } = await import('../../src/services/fileLibraryOrganizer');
    const { sub, token, mk } = await setup();
    const wrong = await mk('APPENDIX XII POLICY debate activity.docx', { size: 25093, standardCode: '14', specCode: 'd', metadata: { sourcePath: 'APPENDIX XVII HS 3200 Assignments/APPENDIX XII POLICY debate activity.docx' } });
    const right = await mk('APPENDIX XVII POLICY debate activity.docx', { size: 25093, standardCode: '12', specCode: 'h', metadata: { sourcePath: 'APPENDIX XVII HS 3200 Assignments/APPENDIX XVII POLICY debate activity.docx' } });
    const lib = [await get(wrong._id), await get(right._id)].map(toLibraryFileLite) as any[];
    const d = findDuplicates(lib);
    expect(d.get(String(wrong._id))?.name).toBe('APPENDIX XVII POLICY debate activity.docx');
    expect(d.has(String(right._id))).toBe(false);
    expect(nameFolderMismatch('APPENDIX XII POLICY debate activity.docx', 'APPENDIX XVII HS 3200 Assignments/x.docx')).toMatchObject({ name: { label: 'XII' }, folder: { label: 'XVII' } });
    const ins = await request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`).set('Authorization', `Bearer ${token}`);
    const f = (id: any) => ins.body.files.find((x: any) => x.id === String(id));
    expect(f(wrong._id).nameFolderMismatch).toEqual({ name: 'XII', folder: 'XVII', folderName: 'APPENDIX XVII HS 3200 Assignments' });
    expect(f(right._id).nameFolderMismatch).toBeNull();
  });

  it('NEGATIVE: name and folder agree, or no folder → no mismatch', async () => {
    const { nameFolderMismatch } = await import('../../src/services/fileLibraryOrganizer');
    expect(nameFolderMismatch('APPENDIX XVII Week 5.pptx', 'APPENDIX XVII HS 3200/APPENDIX XVII Week 5.pptx')).toBeNull();
    expect(nameFolderMismatch('APPENDIX XII Week 5.pptx', null)).toBeNull();
    expect(nameFolderMismatch('Week 5.pptx', 'APPENDIX XVII HS 3200/Week 5.pptx')).toBeNull();
  });
});

describe('11. Kennesaw Dec 9: an appendix item (Appendix IV, 11 Transfer Data) shows only under answers that name that item', () => {
  const b = (std: string, spec: string, text: string) => ({ standardCode: std, specCode: spec, narratives: [{ sectionId: `s-${std}${spec}`, snippet: text, confidence: 0.9 }], evidenceText: [], evidenceFiles: [] });
  const SYL = 'See Appendix IV Standard 4 Program Evaluation 1 Syllabi Links See Appendix XI HS 2100 Overview of Human Services Course: PowerPoints';
  async function ksu() {
    const s = await setup();
    await Submission.updateOne({ _id: s.sub._id }, { $set: { aiReviewState: { evidenceDocs: [], buckets: {
      '4.c': b('4', 'c', 'For retention of transfer students, please see Appendix IV Program Evaluation , 11 2026 Transfer Data Transfer RetGrad For agency feedback, please see Appendix IV Program Evaluation 12 Student Evaluation of Agency.'),
      '4.a': b('4', 'a', 'See Appendix IV Standard 4 Program Evaluation 2 AOL Plan 3 2024 Assessment of Learning (AOL) Results 4 2025 Assessment of Learning (AOL) Results 4.a.2 Assessment plan'),
      '11.a': b('11', 'a', `History. ${SYL}`),
      // The importer's reminder line repeats the citation without items — must not count as "whole appendix".
      '12.b': b('12', 'b', `Groups. ${SYL} \n 📎 See Appendix IV Standard 4 Program Evaluation\n(Reminder: import this appendix document as supporting evidence.) \n 📎 See Appendix XI HS 2100`),
      '21.j': b('21', 'j', 'Field program. See Appendix IV Standard 4 Program Evaluation 1 Syllabi Links (HS 3000 & HS 4950) 5 HS Site Supervisor Evaluation Form 13 Learning Contract'),
      '9.a': b('9', 'a', 'Budget. See Appendix IV.'),
    } } } });
    return s;
  }
  const route = (citedIn: string[]) => ({ appendixRoute: { appendix: 'IV', standardCode: '10', specCode: 'b', citedIn, source: 'assigned', at: new Date() } });
  const ALL = ['4.a', '4.c', '9.a', '11.a', '12.b', '21.j'];

  it('POSITIVE: "2026 TRANSFER DATA.xlsx" (item 11) shows only under 4.c (+ 9.a, which cites the whole appendix) — insights, stored list and the file-list column', async () => {
    const { sub, token, mk } = await ksu();
    const f = await mk('2026 TRANSFER DATA.xlsx', { standardCode: '10', specCode: 'b', metadata: route(ALL) });
    const ins = await request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`).set('Authorization', `Bearer ${token}`);
    expect(ins.status).toBe(200);
    expect(ins.body.files.find((x: any) => x.id === String(f._id)).placements).toEqual({ filedUnder: '10.b', linkedTo: ['4.c', '9.a'] });
    expect((await get(f._id)).metadata.appendixRoute.citedIn).toEqual(['4.c', '9.a']);
    const j = await request(app).get(`/api/submissions/${sub._id}/evidence-library/appendix-map.csv?format=json`).set('Authorization', `Bearer ${token}`);
    expect(j.body.rows.find((r: any) => r.file === '2026 TRANSFER DATA.xlsx').appendixCitedIn).toBe('4.c, 9.a');
    // A file numbered "APPENDIX IV 1 …" is item 1 → the Syllabi-Links answers, not 4.a/4.c.
    const syl = await mk('APPENDIX IV 1 Syllabi Links.docx', { standardCode: '11', specCode: 'a', metadata: route(ALL) });
    const ins2 = await request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`).set('Authorization', `Bearer ${token}`);
    expect(ins2.body.files.find((x: any) => x.id === String(syl._id)).placements.linkedTo).toEqual(['9.a', '12.b', '21.j']);
  });

  it('NEGATIVE: a file that is no numbered item keeps every answer citing the appendix; "Standard 4" is not item 4', async () => {
    const { citedAppendixItems, fileAppendixItem } = await import('../../src/services/fileLibraryOrganizer');
    const { sub, token, mk } = await ksu();
    const f = await mk('APPENDIX IV program overview.docx', { standardCode: '10', specCode: 'b', metadata: route(ALL) });
    await request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`).set('Authorization', `Bearer ${token}`);
    expect((await get(f._id)).metadata.appendixRoute.citedIn).toEqual(ALL);
    expect(citedAppendixItems(' Standard 4 Program Evaluation 1 Syllabi Links See Appendix XI').map((i) => i.n)).toEqual([1]);
    expect(citedAppendixItems('. Students use the portal.')).toEqual([]);
    expect(fileAppendixItem('Transfer.xlsx', { 11: '2026 Transfer Data' })).toBeNull(); // one word: too weak to tell
    expect(fileAppendixItem('Data Report.xlsx', { 3: 'Data Report One', 4: 'Data Report Two' })).toBeNull(); // tie
  });
});

describe('12. Kennesaw Dec 9: the same file twice under the same answer is a duplicate; one copy per answer is not', () => {
  const del = (sub: any, token: string) => request(app).post(`/api/submissions/${sub._id}/evidence-library/delete-duplicates`).set('Authorization', `Bearer ${token}`).send({});
  const ins = (sub: any, token: string) => request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`).set('Authorization', `Bearer ${token}`);

  it('POSITIVE: two records of the same stored file under 4.a → one is a duplicate, listed as safe and deleted; separate identical uploads under one answer too', async () => {
    const { sub, token, mk } = await setup();
    const a = await mk('APPENDIX IV 1 SYLLABI LINKS.docx', { size: 27264, s3Key: 'obj/syllabi', standardCode: '4', specCode: 'a' });
    const b = await mk('APPENDIX IV 1 SYLLABI LINKS.docx', { size: 27264, s3Key: 'obj/syllabi', standardCode: '4', specCode: 'a' });
    const c = await mk('APPENDIX XII blake-mouton-questionnaire.pdf', { size: 500, standardCode: '18', specCode: 'a' });
    const d = await mk('blake-mouton-questionnaire.pdf', { size: 500, standardCode: '18', specCode: 'a' });
    const r = await ins(sub, token);
    const flagged = r.body.files.filter((f: any) => f.duplicateOf).map((f: any) => f.id);
    expect(flagged.sort()).toEqual([String(b._id), String(d._id)].sort());
    expect(r.body.safeDuplicateIds.sort()).toEqual([String(b._id), String(d._id)].sort());
    const out = await del(sub, token);
    expect(out.body.deleted).toBe(2);
    expect((await get(a._id)).isDeleted).toBe(false);
    expect((await get(b._id)).isDeleted).toBe(true);
    expect((await get(c._id)).isDeleted).toBe(false);
    expect((await get(d._id)).isDeleted).toBe(true);
  });

  it('NEGATIVE: one record per answer (same stored file under 5.a and 5.d) is not a duplicate; a copy under ANOTHER answer, or with an extra link, is never bulk-deleted', async () => {
    const { sub, token, mk } = await setup();
    const m1 = await mk('APPENDIX V 2 Internship Education Manual.pdf', { size: 900, s3Key: 'obj/manual', standardCode: '5', specCode: 'a' });
    const m2 = await mk('APPENDIX V 2 Internship Education Manual.pdf', { size: 900, s3Key: 'obj/manual', standardCode: '5', specCode: 'd' });
    const p1 = await mk('APPENDIX XVI Podcast_Final_Rubric.docx', { size: 700, standardCode: '20', specCode: 'd' });
    const p2 = await mk('Podcast_Final_Rubric.docx', { size: 700, standardCode: '14', specCode: 'b' });
    const k1 = await mk('APPENDIX VI MONICA NANDAN.pdf', { size: 300, s3Key: 'obj/cv', standardCode: '6', specCode: 'a' });
    const k2 = await mk('APPENDIX VI MONICA NANDAN.pdf', { size: 300, s3Key: 'obj/cv', standardCode: '6', specCode: 'a', metadata: { linkedSpecs: [{ standardCode: '7', specCode: 'b' }] } });
    const r = await ins(sub, token);
    const dupOf = (id: any) => r.body.files.find((f: any) => f.id === String(id))?.duplicateOf;
    expect(dupOf(m1._id)).toBeFalsy();
    expect(dupOf(m2._id)).toBeFalsy();
    expect(dupOf(p2._id)).toBeTruthy(); // flagged, but it is the only copy under 14.b
    expect(r.body.safeDuplicateIds).not.toContain(String(p2._id));
    expect(r.body.safeDuplicateIds).not.toContain(String(k2._id)); // it also shows under 7.b
    expect((await del(sub, token)).body.deleted).toBe(0);
    for (const x of [m1, m2, p1, p2, k1, k2]) expect((await get(x._id)).isDeleted).toBe(false);
    const j = await request(app).get(`/api/submissions/${sub._id}/evidence-library/appendix-map.csv?format=json`).set('Authorization', `Bearer ${token}`);
    const row = j.body.rows.find((x: any) => x.filedUnder === '5.a');
    expect(row.status).toBe('Filed');
    expect(row.note).toMatch(/also filed under 5\.d \(one copy per answer — not a duplicate\)/);
  });
});

describe('13. Kennesaw Dec 9 walkthrough: a file NAMED for a cited appendix is in every citing answer\'s folder', () => {
  const ins = (sub: any, token: string) => request(app).get(`/api/submissions/${sub._id}/evidence-library/insights`).set('Authorization', `Bearer ${token}`);

  it('POSITIVE: "APPENDIX XVI Week 6.pptx" filed under 11.a only (no stored link) is linked to 13.a + 16.c, stored for the AI review, and listed so in the file list', async () => {
    const { sub, token, mk } = await setup();
    const f = await mk('APPENDIX XVI Week 6 Lecture.pptx', { standardCode: '11', specCode: 'a' });
    const byFolder = await mk('week 6 scenarios.docx', { standardCode: '13', specCode: 'a', metadata: { sourcePath: 'APPENDIX XVI HS 3110/Unit 2/week 6 scenarios.docx' } });
    const r = await ins(sub, token);
    expect(r.status).toBe(200);
    expect(r.body.files.find((x: any) => x.id === String(f._id)).placements).toEqual({ filedUnder: '11.a', linkedTo: ['13.a', '16.c'] });
    expect(r.body.files.find((x: any) => x.id === String(byFolder._id)).placements).toEqual({ filedUnder: '13.a', linkedTo: ['11.a', '16.c'] });
    const stored = (await get(f._id)).metadata.appendixRoute;
    expect(stored).toMatchObject({ appendix: 'XVI', standardCode: '11', specCode: 'a', citedIn: ['11.a', '13.a', '16.c'], source: 'name', backfilled: true });
    expect((await get(byFolder._id)).metadata.appendixRoute).toMatchObject({ appendix: 'XVI', source: 'folder' });
    const j = await request(app).get(`/api/submissions/${sub._id}/evidence-library/appendix-map.csv?format=json`).set('Authorization', `Bearer ${token}`);
    expect(j.body.rows.find((x: any) => x.file === 'APPENDIX XVI Week 6 Lecture.pptx').appendixCitedIn).toBe('11.a, 13.a, 16.c');
  });

  it('NEGATIVE: a trimmed link stays trimmed; a name/folder mismatch, an uncited appendix, an unfiled file and a reader-only change are not linked', async () => {
    const { sub, token, mk, user } = await setup();
    // Coordinator already removed it from 13.a — must not come back.
    const trimmed = await mk('APPENDIX XVI Quiz 2.pdf', { standardCode: '16', specCode: 'c', metadata: { appendixRoute: { appendix: 'XVI', standardCode: '16', specCode: 'c', citedIn: ['16.c'], at: new Date() } } });
    const mismatch = await mk('APPENDIX XII Policy debate.docx', { standardCode: '14', specCode: 'd', metadata: { sourcePath: 'APPENDIX XVI HS 3110 Assignments/APPENDIX XII Policy debate.docx' } });
    const uncited = await mk('APPENDIX XX Rubric.docx', { standardCode: '11', specCode: 'a' });
    const unfiled = await mk('APPENDIX XVI Handout.pdf');
    const r = await ins(sub, token);
    expect(r.status).toBe(200);
    expect(r.body.files.find((x: any) => x.id === String(trimmed._id)).placements.linkedTo).toEqual([]);
    expect((await get(trimmed._id)).metadata.appendixRoute.citedIn).toEqual(['16.c']);
    expect((await get(mismatch._id)).metadata?.appendixRoute).toBeUndefined();
    expect((await get(uncited._id)).metadata?.appendixRoute).toBeUndefined();
    expect((await get(unfiled._id)).metadata?.appendixRoute).toBeUndefined();
    expect((await get(unfiled._id)).standardCode).toBeFalsy();
    void user;
  });

  it('POSITIVE: "APPENDIX IV 9 Alumni Survey.pdf" is item 9 even when no answer names item 9 — only the whole-appendix answer shows it; NEGATIVE: not the "1 Syllabi Links" answers', async () => {
    const { sub, token, mk } = await setup();
    const b = (std: string, spec: string, text: string) => ({ standardCode: std, specCode: spec, narratives: [{ sectionId: `s-${std}${spec}`, snippet: text, confidence: 0.9 }], evidenceText: [], evidenceFiles: [] });
    await Submission.updateOne({ _id: sub._id }, { $set: { aiReviewState: { evidenceDocs: [], buckets: {
      '11.a': b('11', 'a', 'History. See Appendix IV Standard 4 Program Evaluation 1 Syllabi Links See Appendix XI HS 2100'),
      '12.d': b('12', 'd', 'Quality. See Appendix IV Standard 4 Program Evaluation 1 Syllabi Links See Appendix XI HS 2100'),
      '9.a': b('9', 'a', 'Budget. See Appendix IV.'),
    } } } });
    const alumni = await mk('APPENDIX IV 9 Alumni Survey Data.pdf', { standardCode: '4', specCode: 'c' });
    const gpa = await mk('APPENDIX IV 10 2026 BS Human Services GPA 2022-2026.pdf', { standardCode: '4', specCode: 'c' });
    const syl = await mk('APPENDIX IV 1 SYLLABI LINKS.docx', { standardCode: '4', specCode: 'a' });
    const r = await ins(sub, token);
    const linked = (id: any) => r.body.files.find((x: any) => x.id === String(id)).placements.linkedTo;
    expect(linked(alumni._id)).toEqual(['9.a']);
    expect(linked(gpa._id)).toEqual(['9.a']);
    expect(linked(syl._id)).toEqual(['9.a', '11.a', '12.d']);
  });
});
