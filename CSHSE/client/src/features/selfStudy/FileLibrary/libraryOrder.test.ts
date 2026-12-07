import { describe, it, expect } from 'vitest';
import { appendixOfName, appendixOfItem, sortByLibraryOrder, OrderFields } from './libraryOrder';

const names = (rows: OrderFields[]) => sortByLibraryOrder(rows, (r) => r).map((r) => r.name);

describe('library order — appendix, then standard/spec, then name', () => {
  it('orders roman and arabic appendices numerically, 4A right after 4 (positive)', () => {
    expect(names([
      { name: 'APPENDIX XVI Podcast_Final_Rubric.docx' },
      { name: 'APPENDIX II Mission.pdf' },
      { name: 'Appendix 4A Exit Survey.pdf' },
      { name: 'APPENDIX XXIII Faculty.pdf' },
      { name: 'Appendix 4 AOL Plan.pdf' },
      { name: 'APPENDIX I Overview.pdf' },
      { name: 'Appendix X Faculty Matrix.docx' },
      { name: 'APPENDIX V Budget.xlsx' },
    ])).toEqual([
      'APPENDIX I Overview.pdf',
      'APPENDIX II Mission.pdf',
      'Appendix 4 AOL Plan.pdf',
      'Appendix 4A Exit Survey.pdf',
      'APPENDIX V Budget.xlsx',
      'Appendix X Faculty Matrix.docx',
      'APPENDIX XVI Podcast_Final_Rubric.docx',
      'APPENDIX XXIII Faculty.pdf',
    ]);
  });

  it('reads the appendix from the delivered folder or the appendix it was filed under', () => {
    expect(appendixOfItem({ name: 'week 6 scnarios.docx', sourcePath: 'APPENDIX XVI HS 3110/Unit 2/week 6 scnarios.docx' })?.n).toBe(16);
    expect(appendixOfItem({ name: 'x.docx', appendix: 'IV' })?.n).toBe(4);
    expect(names([
      { name: 'week 6 scnarios.docx', sourcePath: 'APPENDIX XVI HS 3110/week 6 scnarios.docx' },
      { name: 'TRANSFER DATA.xlsx', sourcePath: 'APPENDIX 4/EXTRA FILES/TRANSFER DATA.xlsx' },
    ])).toEqual(['TRANSFER DATA.xlsx', 'week 6 scnarios.docx']);
  });

  it('files with no appendix come last, by standard/spec then natural name (negative)', () => {
    expect(appendixOfName('Student Handbook.pdf')).toBeNull();
    expect(appendixOfName('Appendices overview.pdf')).toBeNull();
    expect(names([
      { name: 'week 10.docx', std: '13', spec: 'a' },
      { name: 'week 2.docx', std: '13', spec: 'a' },
      { name: 'Handbook.pdf', std: '2', spec: 'b' },
      { name: 'APPENDIX XX Notes.pdf', std: '21', spec: 'a' },
      { name: 'Unfiled.pdf' },
    ])).toEqual(['APPENDIX XX Notes.pdf', 'Handbook.pdf', 'week 2.docx', 'week 10.docx', 'Unfiled.pdf']);
  });
});
