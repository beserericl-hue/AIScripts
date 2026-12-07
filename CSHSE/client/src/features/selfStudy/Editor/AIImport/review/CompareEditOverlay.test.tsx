/**
 * Compare & edit overlay (Kennesaw, Monica 2026-12-07):
 *  - formatting toolbar (B / I / U / bullets / numbering / clear) and the saved
 *    HTML keeps lists + bold;
 *  - the source pane highlights only the item's own range and hides the
 *    parser's "Import reminder" system notes.
 */
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../../../../../services/api', () => ({ api: { get: vi.fn() } }));
import { api } from '../../../../../services/api';
import { CompareEditOverlay } from './CompareEditOverlay';
import { invalidateShowInSourceCache } from './ShowInSourceModal';
import { normalizeEditedHtml } from './editorFormat';

const A = 'The program has completed three formal program evaluations since 2014, each led by the coordinator.';
const B = 'Findings from each evaluation were used for continuous improvement of the curriculum and advising.';
const C = 'Our methodology combines direct measures from capstone portfolios with indirect measures from surveys.';
const SOURCE = `<!DOCTYPE html><html><body>
  <p>Standard 4: Program Evaluation</p>
  <section data-section-id="job1:4.b">
    <h3>4.b</h3>
    <p>4b 1. A history of program evaluations</p><p>${A}</p><p>${B}</p>
    <p>4b 2. A description of the methodology</p><p>${C}</p>
  </section>
  <section data-section-id="job1:apx:deadbeef"><h3>Import reminder — appendix reference</h3><p>📎 See Appendix IX
(Reminder: import this appendix document as supporting evidence.)</p></section>
  <p>Reminder: practicum logs are due in week ten of every term for all students.</p>
</body></html>`;

let importSeq = 0;
function renderOverlay(over: Partial<React.ComponentProps<typeof CompareEditOverlay>> = {}) {
  const onSave = vi.fn();
  importSeq += 1;
  const importId = `imp-${importSeq}`;
  invalidateShowInSourceCache(importId);
  render(
    <CompareEditOverlay
      open
      sectionId="job1:4.b::part-1"
      heading="4.b.1 A history of program evaluations"
      snippet={`A history of program evaluations\n\n${A}\n\n${B}`}
      htmlSnippet={`<p>${A}</p><p>${B}</p>`}
      sourceImportId={importId}
      submissionId="sub1"
      standard="4"
      onSave={onSave}
      onClose={() => {}}
      {...over}
    />
  );
  return { onSave };
}

describe('<CompareEditOverlay /> formatting toolbar (Bug 3)', () => {
  let origExec: any;
  beforeEach(() => {
    (api.get as any).mockReset();
    (api.get as any).mockResolvedValue({ data: SOURCE });
    origExec = (document as any).execCommand;
  });
  afterEach(() => {
    (document as any).execCommand = origExec;
  });

  it('shows Bold / Italic / Underline / Bulleted / Numbered / Clear buttons with tooltips', () => {
    renderOverlay();
    for (const cmd of ['bold', 'italic', 'underline', 'insertUnorderedList', 'insertOrderedList', 'removeFormat']) {
      const b = screen.getByTestId(`compare-fmt-${cmd}`);
      expect(b.getAttribute('title')).toBeTruthy();
    }
  });

  it('POSITIVE: bold + bulleted list survive "Save changes" as <strong> and <ul><li>', () => {
    // jsdom has no editing engine — emulate what Chrome's execCommand does to
    // the editor (<b> for bold, <ul><li> for a bulleted list).
    const calls: string[] = [];
    (document as any).execCommand = vi.fn((cmd: string) => {
      calls.push(cmd);
      const ed = screen.getByTestId('compare-editor');
      if (cmd === 'bold') ed.innerHTML = ed.innerHTML.replace(/<p>([^<]*)<\/p>/, '<p><b>$1</b></p>');
      if (cmd === 'insertUnorderedList') ed.innerHTML = ed.innerHTML.replace(/<p>([^<]*)<\/p>$/, '<ul><li>$1</li></ul>');
      return true;
    });
    const { onSave } = renderOverlay();
    // mousedown is prevented so the editor keeps its selection.
    const boldBtn = screen.getByTestId('compare-fmt-bold');
    expect(fireEvent.mouseDown(boldBtn)).toBe(false);
    fireEvent.click(boldBtn);
    fireEvent.click(screen.getByTestId('compare-fmt-insertUnorderedList'));
    expect(calls).toEqual(['bold', 'insertUnorderedList']);
    fireEvent.click(screen.getByTestId('compare-save-footer'));
    expect(onSave).toHaveBeenCalledTimes(1);
    const html: string = onSave.mock.calls[0][2];
    expect(html).toContain(`<p><strong>${A}</strong></p>`);
    expect(html).toContain(`<ul><li>${B}</li></ul>`);
    expect(html).not.toMatch(/<b>|<\/b>/);
  });

  it('NEGATIVE: saving untouched plain text returns it unchanged (no formatting added)', () => {
    const { onSave } = renderOverlay({ htmlSnippet: null, snippet: 'Just plain words here.' , sectionId: 'plain-1'});
    fireEvent.click(screen.getByTestId('compare-save-footer'));
    expect(onSave.mock.calls[0][2]).toBe('<p>Just plain words here.</p>');
    expect(onSave.mock.calls[0][2]).not.toMatch(/<(strong|em|b|i|u|ul|ol)\b/);
  });

  it('normalizeEditedHtml: <b>/<i> → <strong>/<em>; <br>, <img>, <blockquote>, <li> untouched', () => {
    expect(normalizeEditedHtml('<b>x</b><i class="k">y</i>')).toBe('<strong>x</strong><em class="k">y</em>');
    const keep = '<blockquote>q</blockquote><br><img src="a.png"><ul><li>a</li></ul><ol><li>b</li></ol><u>u</u>';
    expect(normalizeEditedHtml(keep)).toBe(keep);
    // Chrome's insertOrderedList can leave the list inside the converted <p>.
    expect(normalizeEditedHtml('<p><ol><li><b>x</b></li></ol></p><p>y</p>')).toBe('<ol><li><strong>x</strong></li></ol><p>y</p>');
  });
});

describe('<CompareEditOverlay /> source pane (Bugs 1 + 4)', () => {
  beforeEach(() => {
    (api.get as any).mockReset();
    (api.get as any).mockResolvedValue({ data: SOURCE });
  });

  it('POSITIVE: a part item highlights only its own blocks (ends before "4b 2.") and reports "located"', async () => {
    renderOverlay();
    const pane = await screen.findByTestId('compare-source-pane');
    await waitFor(() => expect(pane.querySelector('[data-compare-match-end]')).not.toBeNull());
    const hl = Array.from(pane.querySelectorAll('[data-compare-hl]')).map((e) => (e.textContent || '').trim());
    expect(hl).toEqual(['4b 1. A history of program evaluations', A, B]);
    expect(pane.querySelector('[data-compare-match-end]')!.textContent).toBe(B);
    expect(screen.getByText('located')).toBeInTheDocument();
  });

  it('NEGATIVE: the whole-spec item (all parts) highlights all of its text across the parts and reports "located"', async () => {
    renderOverlay({ sectionId: 'job1:4.b', snippet: `${A}\n${B}\n${C}` });
    const pane = await screen.findByTestId('compare-source-pane');
    await waitFor(() => expect(pane.querySelector('[data-compare-match-start]')).not.toBeNull());
    const hl = Array.from(pane.querySelectorAll('[data-compare-hl]')).map((e) => (e.textContent || '').trim());
    expect(hl[0]).toBe('4b 1. A history of program evaluations');
    expect(hl).toContain(A);
    expect(hl[hl.length - 1]).toBe(C);
    expect(hl.join(' ')).not.toMatch(/practicum logs/);
    expect(screen.getByText('located')).toBeInTheDocument();
  });

  it('POSITIVE: the "Import reminder" system note is hidden; NEGATIVE: normal "Reminder:" text stays', async () => {
    renderOverlay();
    const pane = await screen.findByTestId('compare-source-pane');
    await waitFor(() => expect(pane.querySelector('[data-import-reminder]')).not.toBeNull());
    const apx = pane.querySelector('[data-section-id="job1:apx:deadbeef"]') as HTMLElement;
    expect(apx.hidden).toBe(true);
    const keep = Array.from(pane.querySelectorAll('p')).find((p) => /practicum logs/.test(p.textContent || '')) as HTMLElement;
    expect(keep.hidden).toBe(false);
  });
});
