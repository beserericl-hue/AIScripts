/**
 * Kennesaw (Dec 10): the File Library had no way to see the files the program
 * introduction cites ("See Appendix I Required Introductory Material …
 * 1 Kennesaw Campus Map 2 Marietta Campus Map").
 * POSITIVE: the introduction's appendices are listed with their files; named
 * items limit the files to those items. NEGATIVE: an appendix the introduction
 * does not cite, an un-named item, and an excluded file are not listed.
 */
import { describe, it, expect } from 'vitest';
import { introductionAppendices } from '../../src/services/fileLibraryOrganizer';

const ev = (id: string, name: string, extra: any = {}) => ({ _id: id, file: { originalName: name }, standardCode: '4', specCode: 'a', ...extra });
const intro = 'KSU is one of the nine state universities. See Appendix I Required Introductory Material General Introduction to the Program\n1 Kennesaw Campus Map\n2 Marietta Campus Map\nKSU has been ranked by multiple media outlets.';
const files = [
  ev('m1', 'APPENDIX I 1 KENNESAW CAMPUS MAP.pdf'),
  ev('m2', 'APPENDIX I 2 MARIETTA CAMPUS MAP.pdf'),
  ev('o3', 'APPENDIX I 3 WCHHS Organizational Chart.pdf'),
  ev('x4', 'APPENDIX IV 1 SYLLABI LINKS.docx'),
  ev('mx', 'APPENDIX I 1 old matrix.xlsx', { tags: ['excluded:curriculum-matrix'] }),
];

describe('appendices the introduction cites', () => {
  it('POSITIVE: Appendix I is listed with the two campus maps the introduction names', () => {
    const out = introductionAppendices(intro, files, [], (e) => (e.tags || []).includes('excluded:curriculum-matrix'));
    expect(out.appendices.map((a) => a.label)).toEqual(['I']);
    expect(out.files.map((f) => f.id).sort()).toEqual(['m1', 'm2']);
  });

  it('POSITIVE: the title comes from the self-study catalog when it has one', () => {
    const out = introductionAppendices(intro, files, [{ appendix: 1, label: 'I', title: 'Appendix I — Required Introductory Material', citedIn: [] } as any]);
    expect(out.appendices[0].title).toBe('Appendix I — Required Introductory Material');
  });

  it('NEGATIVE: an un-named item (org chart), an uncited appendix (IV) and an excluded file are not listed; no citation → nothing', () => {
    const out = introductionAppendices(intro, files, [], (e) => (e.tags || []).includes('excluded:curriculum-matrix'));
    expect(out.files.map((f) => f.id)).not.toContain('o3');
    expect(out.files.map((f) => f.id)).not.toContain('x4');
    expect(out.files.map((f) => f.id)).not.toContain('mx');
    expect(introductionAppendices('No appendices here.', files, [])).toEqual({ appendices: [], files: [] });
  });
});
