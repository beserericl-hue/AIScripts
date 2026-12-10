/**
 * Kennesaw 4.a (Monica, Dec 10): "See Appendix XI – Appendix XXIII" cites EVERY
 * course appendix XI..XXIII, but the library showed only XI and XXIII under 4.a.
 * POSITIVE: ranges in common spellings expand to each appendix, ends included;
 * the catalog lists 4.a under all 13. NEGATIVE: "Appendix IV – 1 Syllabi Links"
 * (item number), "Appendix II - Standard 1" and a backwards pair are not ranges.
 */
import { describe, it, expect } from 'vitest';
import { expandAppendixRanges } from '../../src/services/evidenceStandardSuggester';
import { appendixCatalog } from '../../src/services/fileLibraryOrganizer';

const nums = (t: string) => [...t.matchAll(/Appendix (\w+)/g)].map((m) => m[1]);

describe('appendix ranges cite every appendix in the range', () => {
  it('POSITIVE: expands dash / "Appendices" / "through" / arabic ranges, ends included', () => {
    const xiToXxiii = ['XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX', 'XXI', 'XXII', 'XXIII'];
    expect(nums(expandAppendixRanges('See Appendix XI – Appendix XXIII'))).toEqual(xiToXxiii);
    expect(nums(expandAppendixRanges('See Appendices XI-XXIII'))).toEqual(xiToXxiii);
    expect(nums(expandAppendixRanges('See Appendix XI through XXIII'))).toEqual(xiToXxiii);
    expect(nums(expandAppendixRanges('See Appendix 11 to Appendix 13'))).toEqual(['11', '12', '13']);
  });

  it('POSITIVE: 4.a citing "Appendix XI – Appendix XXIII" is a citing answer of all 13 course appendices', () => {
    const cat = appendixCatalog([
      { standardCode: '4', specCode: 'a', content: 'See Appendix IV Standard 4 Program Evaluation 1 Syllabi Links See Appendix XI – Appendix XXIII 4.a.4' },
      { standardCode: '12', specCode: 'd', content: 'See Appendix XI HS 2100 Overview of Human Services Course: PowerPoints' },
    ] as any);
    for (let n = 11; n <= 23; n++) expect(cat.find((c) => c.appendix === n)?.citedIn, `appendix ${n}`).toContain('4.a');
    expect(cat.find((c) => c.appendix === 11)!.citedIn).toEqual(['4.a', '12.d']);
    expect(cat.find((c) => c.appendix === 4)!.citedIn).toEqual(['4.a']);
    expect(cat.find((c) => c.appendix === 10)).toBeUndefined(); // outside the range
  });

  it('NEGATIVE: item numbers, "Standard" labels and backwards pairs are not ranges', () => {
    expect(expandAppendixRanges('See Appendix IV – 1 Syllabi Links')).toBe('See Appendix IV – 1 Syllabi Links');
    expect(expandAppendixRanges('Appendix II - Standard 1')).toBe('Appendix II - Standard 1');
    expect(expandAppendixRanges('Appendix XXIII - Appendix XI')).toBe('Appendix XXIII - Appendix XI');
  });
});
