import { describe, it, expect } from 'vitest';
import {
  appendixFromNameOrPath,
  evidenceAppendix,
  normalizedLibraryName,
  findDuplicates,
  normalizeSpecChoices,
  appendixCatalog,
} from '../../src/services/fileLibraryOrganizer';
import { selectCitedEvidence } from '../../src/services/citedEvidence';

describe('appendix from name or delivered folder', () => {
  it('reads roman and arabic appendix folders, deepest first (positive)', () => {
    expect(appendixFromNameOrPath('week 6 scnarios.docx', 'APPENDIX XVI HS 3110 SAMPLE FILES/APPENDIX XVI Unit 2 Culture and Poverty/week 6 scnarios.docx'))
      .toMatchObject({ appendix: 16, label: 'XVI', source: 'folder', folder: 'APPENDIX XVI Unit 2 Culture and Poverty' });
    expect(appendixFromNameOrPath('2026 TRANSFER DATA.xlsx', 'APPENDIX 4/EXTRA FILES/2026 TRANSFER DATA.xlsx')).toMatchObject({ appendix: 4, source: 'folder' });
    expect(appendixFromNameOrPath('Appendix X Faculty Matrix.docx', 'APPENDIX 10/Appendix X Faculty Matrix.docx')).toMatchObject({ appendix: 10, source: 'name' });
  });
  it('no appendix in name or folders → null; a file-name-only path never counts as a folder (negative)', () => {
    expect(appendixFromNameOrPath('notes.docx', 'EXTRA FILES/Misc/notes.docx')).toBeNull();
    expect(appendixFromNameOrPath('notes.docx', 'notes.docx')).toBeNull();
    expect(appendixFromNameOrPath('Appendices overview.docx', 'Appendices/Appendices overview.docx')).toBeNull();
  });
  it('an "Assign to Appendix" choice wins over the name', () => {
    expect(evidenceAppendix({ file: { originalName: 'APPENDIX IV x.pdf' }, metadata: { appendixRoute: { appendix: 'XVI', source: 'assigned' } } })).toMatchObject({ appendix: 16, source: 'assigned' });
  });
});

describe('duplicate names', () => {
  it('strips the appendix prefix, copy suffixes, case and spaces (positive)', () => {
    const k = normalizedLibraryName('Podcast_Final_Rubric.docx');
    expect(normalizedLibraryName('APPENDIX XVI Podcast_Final_Rubric.docx')).toBe(k);
    expect(normalizedLibraryName('Podcast Final Rubric (1).docx')).toBe(k);
    expect(normalizedLibraryName('podcast final rubric - Copy.docx')).toBe(k);
    expect(normalizedLibraryName('Appendix 4A podcast-final-rubric.docx')).toBe(k);
  });
  it('keeps the extension and real words apart (negative)', () => {
    expect(normalizedLibraryName('Podcast_Final_Rubric.pdf')).not.toBe(normalizedLibraryName('Podcast_Final_Rubric.docx'));
    expect(normalizedLibraryName('Appendix 4 2026 TRANSFER DATA.xlsx')).toBe('2026transferdata.xlsx');
  });
  it('keeps the filed copy as the original', () => {
    const d = findDuplicates([
      { id: 'b', name: 'Podcast_Final_Rubric.docx', size: 10 },
      { id: 'a', name: 'APPENDIX XVI Podcast_Final_Rubric.docx', size: 10, standardCode: '16', specCode: 'c' },
    ]);
    expect(d.get('b')).toMatchObject({ id: 'a' });
    expect(d.has('a')).toBe(false);
  });
});

describe('spec choices', () => {
  it('validates and de-duplicates', () => {
    expect(normalizeSpecChoices([{ standardCode: '4', specCode: 'A' }, { std: '4', spec: 'a' }, { standardCode: 'introduction' }, { standardCode: '40' }]))
      .toEqual([{ standardCode: '4', specCode: 'a' }, { standardCode: 'introduction', specCode: undefined }]);
  });
});

describe('catalog + coverage read folder-appendix files', () => {
  const narratives = [
    { standardCode: '11', specCode: 'a', content: 'See Appendix XVI HS 3110 Human Services Delivery Course: lectures.' },
    { standardCode: '13', specCode: 'a', content: 'See Appendix XVI HS 3110 Human Services Delivery Course: quizzes.' },
  ];
  it('lists appendices with their citing specs', () => {
    expect(appendixCatalog(narratives)).toEqual([
      expect.objectContaining({ appendix: 16, label: 'XVI', citedIn: ['11.a', '13.a'], course: 'HS 3110 Human Services Delivery' }),
    ]);
  });
  it('a candidate whose appendix comes from its folder is read for the citing answer (positive) — and not for another (negative)', () => {
    const candidates = [{ id: 'f1', name: 'week 6 scnarios.docx', text: 'Poverty culture scenarios for case management practice.', appendix: 16 }];
    const hit = selectCitedEvidence({ specPrompt: 'case management poverty', narrativeText: 'See Appendix XVI course.', candidates });
    expect(hit.map((h) => h.id)).toEqual(['f1']);
    const miss = selectCitedEvidence({ specPrompt: 'case management poverty', narrativeText: 'See Appendix XI course.', candidates });
    expect(miss).toEqual([]);
  });
});
