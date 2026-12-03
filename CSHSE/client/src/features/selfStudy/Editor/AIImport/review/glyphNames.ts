/**
 * Some PDFs (Kennesaw "1 KENNESAW CAMPUS MAP") extract as font GLYPH NAMES —
 * "/two.lat M /one.lat /two.lat /three.lat …" — instead of text. Strip those
 * tokens when they dominate so previews and the AI see real words.
 */
const GLYPH_RE = /(^|\s)\/[A-Za-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+)?(?=\s|$)/g;

export function stripGlyphNames(text: string): string {
  if (!text) return text;
  const n = (text.match(GLYPH_RE) || []).length;
  if (n < 5) return text;
  return text.replace(GLYPH_RE, '$1').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}
