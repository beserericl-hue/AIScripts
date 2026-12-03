import { describe, expect, it } from 'vitest';
import { stripGlyphNames } from '../../src/services/glyphNames';

describe('stripGlyphNames', () => {
  it('POSITIVE: removes PDF glyph-name tokens (Kennesaw campus map)', () => {
    const t = '/two.lat M /one.lat /two.lat /three.lat /four.lat /five.lat A B C Math /ampersand.lat Statistics Visual Arts';
    expect(stripGlyphNames(t)).toBe('M A B C Math Statistics Visual Arts');
  });
  it('POSITIVE: glued runs ("/one.lat/zero.lat") are removed too', () => {
    const t = 'M /one.lat/zero.lat /one.lat/one.lat /one.lat/two.lat /one.lat/three.lat Kennesaw Campus';
    expect(stripGlyphNames(t)).toBe('M Kennesaw Campus');
  });
  it('NEGATIVE: ordinary text with a slash or two is untouched', () => {
    const t = 'See https://kennesaw.edu/a and the /api route; and/or 1/2 credit.';
    expect(stripGlyphNames(t)).toBe(t);
  });
});
