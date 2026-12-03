/**
 * Some PDFs (Kennesaw "1 KENNESAW CAMPUS MAP") extract as font GLYPH NAMES —
 * "/two.lat M /one.lat/zero.lat /one.lat/one.lat …" — instead of text. Strip
 * those runs (spaced or glued together) when they dominate, so previews and the
 * AI see real words.
 */
const GLYPH = '\\/[A-Za-z][A-Za-z0-9]*(?:\\.[A-Za-z0-9]+)?';
const GLYPH_RUN_RE = new RegExp(`(^|\\s)(?:${GLYPH})+(?=\\s|$)`, 'g');
const GLYPH_COUNT_RE = new RegExp(GLYPH, 'g');

export function stripGlyphNames(text: string): string {
  if (!text) return text;
  const n = (text.match(GLYPH_COUNT_RE) || []).length;
  if (n < 5) return text;
  return text.replace(GLYPH_RUN_RE, '$1').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
