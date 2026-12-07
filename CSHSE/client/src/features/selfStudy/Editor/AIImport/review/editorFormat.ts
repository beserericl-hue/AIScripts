/**
 * Formatting for the Compare & edit pane (Kennesaw 2026-12-07: "I need bold,
 * italics, underline, bullets and numbering while editing in Compare").
 *
 * The pane is a plain contentEditable, so formatting uses the browser's
 * execCommand. Browsers emit <b>/<i> for bold/italic; the Self-Study editor and
 * Reader Report expect <strong>/<em>, so saved HTML is normalized.
 */

export type FormatCommand =
  | 'bold'
  | 'italic'
  | 'underline'
  | 'insertUnorderedList'
  | 'insertOrderedList'
  | 'removeFormat';

export const FORMAT_BUTTONS: Array<{ cmd: FormatCommand; label: string; title: string }> = [
  { cmd: 'bold', label: 'B', title: 'Bold (Ctrl/Cmd+B)' },
  { cmd: 'italic', label: 'I', title: 'Italic (Ctrl/Cmd+I)' },
  { cmd: 'underline', label: 'U', title: 'Underline (Ctrl/Cmd+U)' },
  { cmd: 'insertUnorderedList', label: '• List', title: 'Bulleted list' },
  { cmd: 'insertOrderedList', label: '1. List', title: 'Numbered list' },
  { cmd: 'removeFormat', label: 'Clear', title: 'Clear formatting (bold, italic, underline) from the selected text' },
];

/** Run a formatting command on the current selection. Returns false if unsupported. */
export function applyFormat(cmd: FormatCommand, target?: HTMLElement | null): boolean {
  if (typeof document === 'undefined' || typeof (document as any).execCommand !== 'function') return false;
  target?.focus();
  try {
    return document.execCommand(cmd, false) !== false;
  } catch {
    return false;
  }
}

/**
 * <b>→<strong>, <i>→<em> (attributes kept). Chrome's list command can leave the
 * list INSIDE the paragraph it converted (`<p><ol>…</ol></p>`, invalid HTML that
 * re-parses with stray empty paragraphs) — that wrapper is dropped. Everything
 * else is untouched.
 */
export function normalizeEditedHtml(html: string): string {
  return (html || '')
    .replace(/<p(?:\s[^>]*)?>(\s*<(?:ol|ul)\b)/gi, '$1')
    .replace(/(<\/(?:ol|ul)>\s*)<\/p>/gi, '$1')
    .replace(/<b(\s[^>]*)?>/gi, (_m, a) => `<strong${a || ''}>`)
    .replace(/<\/b>/gi, '</strong>')
    .replace(/<i(\s[^>]*)?>/gi, (_m, a) => `<em${a || ''}>`)
    .replace(/<\/i>/gi, '</em>');
}
