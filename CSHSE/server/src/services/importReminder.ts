/**
 * The template parser adds an evidence item per appendix reference it sees
 * ("📎 See Appendix IX …\n(Reminder: import this appendix document as
 * supporting evidence.)", heading "Import reminder — appendix reference",
 * sectionId "<job>:apx:<hex>"). It is a SYSTEM note for the Review card list —
 * Kennesaw (2026-12-07) read it as instructions inside her document. It must
 * never be written into the Self-Study editor or the Compare source document.
 * The review item itself is kept (its card carries the "Import file" button).
 */

const HEADING_RE = /^\s*import reminder\s*[—–-]\s*appendix reference\s*$/i;
const BODY_RE = /\(?\s*reminder:\s*import this appendix document as supporting evidence\.?\s*\)?/i;

export function isImportReminderItem(it: any): boolean {
  if (!it) return false;
  if (/:apx:/.test(String(it.sectionId || ''))) return true;
  if (HEADING_RE.test(String(it.heading || ''))) return true;
  return BODY_RE.test(String(it.snippet || ''));
}

/**
 * Remove reminder paragraphs previously materialized into editor HTML
 * (`<p>📎 See Appendix IX\n(Reminder: import …)</p>`). Other text — including
 * ordinary uses of the word "Reminder" — is untouched.
 */
export function stripImportReminderHtml(html: string): string {
  if (!html || !BODY_RE.test(html)) return html;
  return html
    .replace(/<p[^>]*>(?:(?!<\/p>)[\s\S])*?\(Reminder:\s*import this appendix document as supporting evidence\.?\)\s*<\/p>/gi, '')
    .replace(/(\n\s*){3,}/g, '\n\n')
    .trim();
}
