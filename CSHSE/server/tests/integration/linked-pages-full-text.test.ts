/**
 * Kennesaw 2026-12-04 — "APPENDIX IV 1 SYLLABI LINKS.docx" (6,360 chars) was
 * read from a 6,000-char cached copy: the HS 4950 Fall 2025 link was cut to
 * "…simplesyllabus.com/en-US" (the home page) and the last two links were lost.
 */
import { describe, expect, it } from 'vitest';
import mongoose from 'mongoose';
import { SupportingEvidence } from '../../src/models/SupportingEvidence';
import { fetchLinkedPagesForEvidence, linkedFromTag, LINKED_PAGE_TAG } from '../../src/services/linkedPageEvidence';

const SS = 'https://kennesaw.simplesyllabus.com/en-US/doc';
function linksDoc(): string {
  const lines: string[] = [];
  for (let i = 0; i < 40; i++) lines.push(`HS ${2000 + i}: Course ${i}`, `Fall 2025 = HS${2000 + i} (01): ${SS}/c${i}x/Fall-Semester-2025-HS-${2000 + i}-Section-01?mode=view`, '');
  lines.push('HS 4950: Advanced Internship', `Fall 2025 = HS4950 (01): ${SS}/zc3ynuwoj/Fall-Semester-2025-HS-4950?mode=view`,
    `Spring 2026 = HS4950 (01): ${SS}/e67xp58s2/Spring-Semester-2026-HS-4950?mode=view`,
    `Fall 2026 = HS4950 (01): ${SS}/ur0fl2y4v/Fall-Semester-2026-HS-4950?mode=view`);
  const body = lines.join('\n');
  // Pad the header so the 6,000-char cap falls inside the HS 4950 Fall 2025 URL, as in prod.
  const cutInBody = body.indexOf('/doc/zc3ynuwoj');
  return 'Syllabi links'.padEnd(6000 - cutInBody - 1, '.') + '\n' + body;
}
const fetchFn = async (url: string) => ({ title: `page ${url.split('/doc/')[1]?.split('/')[0] || 'home'}`, text: 'Course description and weekly seminar schedule. '.repeat(3) });

async function seed(full: string, cutAt: number) {
  const id = new mongoose.Types.ObjectId();
  const sid = new mongoose.Types.ObjectId();
  const ev: any = await SupportingEvidence.create({
    institutionId: id, submissionId: sid, uploadedBy: id, evidenceType: 'document', standardCode: '1', specCode: 'a',
    file: { filename: 'APPENDIX IV 1 SYLLABI LINKS.docx', originalName: 'APPENDIX IV 1 SYLLABI LINKS.docx', mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', size: 9, storageType: 's3', s3Key: 'k/links.docx', uploadedBy: id },
    extractedText: full.slice(0, cutAt),
  } as any);
  return ev.toObject();
}
const hrefs = async (ev: any) => (await SupportingEvidence.find({ tags: linkedFromTag(String(ev._id)), isDeleted: { $ne: true } }).lean()).map((d: any) => d.url.href);

describe('links document longer than its cached text', () => {
  it('POSITIVE: re-reads the full file — every HS 4950 link is followed, the cut "/en-US" page is removed', async () => {
    const full = linksDoc();
    expect(full.slice(0, 6000).endsWith('simplesyllabus.com/en-US')).toBe(true); // cut mid-URL like prod
    const ev = await seed(full, 6000);
    // An earlier run kept the home page from the cut copy.
    await SupportingEvidence.create({ institutionId: ev.institutionId, submissionId: ev.submissionId, uploadedBy: ev.uploadedBy, evidenceType: 'url',
      url: { href: 'https://kennesaw.simplesyllabus.com/en-US', title: 'Simple Syllabus', addedBy: ev.uploadedBy }, tags: [LINKED_PAGE_TAG, linkedFromTag(String(ev._id))] } as any);
    let reads = 0;
    const r = await fetchLinkedPagesForEvidence(ev, { fetchFn, skipIndex: true, readFile: async () => { reads += 1; return full; } });
    expect(reads).toBe(1);
    expect(r.links).toBe(43);
    const got = await hrefs(ev);
    expect(got.filter((h) => /HS-4950/.test(h))).toHaveLength(3);
    expect(got).not.toContain('https://kennesaw.simplesyllabus.com/en-US');
    const saved: any = await SupportingEvidence.findById(ev._id).lean();
    expect(saved.metadata.description.length).toBe(full.length); // kept for next time
  });

  it('NEGATIVE: if the file cannot be re-read, the link cut by the cap is skipped (never the home page)', async () => {
    const full = linksDoc();
    const ev = await seed(full, 6000);
    await fetchLinkedPagesForEvidence(ev, { fetchFn, skipIndex: true, readFile: async () => { throw new Error('s3 down'); } });
    const got = await hrefs(ev);
    expect(got).not.toContain('https://kennesaw.simplesyllabus.com/en-US');
    expect(got.length).toBeGreaterThan(30);
  });

  it('NEGATIVE: a short links document is not re-read from storage', async () => {
    const full = linksDoc().slice(0, 1500);
    const ev = await seed(full, 6000);
    let reads = 0;
    await fetchLinkedPagesForEvidence(ev, { fetchFn, skipIndex: true, readFile: async () => { reads += 1; return full; } });
    expect(reads).toBe(0);
  });
});
