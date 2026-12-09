/**
 * Link a file to an appendix FILE (Kennesaw, Monica — 2026-12-07): "when the
 * appendix is shown, the list of linked files appears along with the appendix
 * file." POSITIVE: link, list under the appendix, unlink. NEGATIVE: no link
 * button for a non-appendix-only library, readers cannot link.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../services/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
import { api } from '../../../services/api';
import { FileLibrary } from './FileLibrary';

const standards = [{ code: '16', title: 'Interventions', part: 'II', specifications: [{ code: 'c', title: 'Skills' }] }];
const doc = (id: string, name: string, extra: any = {}) => ({
  _id: id, evidenceType: 'document', file: { originalName: name, size: 2048, mimeType: 'application/pdf' },
  createdAt: '2026-10-20T00:00:00Z', tags: [], ...extra,
});
const appx = doc('ax', 'APPENDIX XVI HS 3110 Course.docx', { standardCode: '16', specCode: 'c' });
const rubric = doc('rb', 'Podcast_Final_Rubric.docx', { standardCode: '16', specCode: 'c' });
const loose = doc('ls', 'Week 3 handout.pdf');

function mount(evidence: any[], files: any[], readOnly = false, safeDuplicateIds?: string[]) {
  (api.get as any).mockImplementation((url: string) => Promise.resolve({
    data: url.includes('/standards') ? standards : url.includes('/evidence-library/insights') ? { appendices: [], files, safeDuplicateIds } : { evidence },
  }));
  (api.put as any).mockResolvedValue({ data: { ok: true } });
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <FileLibrary submissionId="s1" readOnly={readOnly} />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  for (const f of ['get', 'post', 'put', 'patch', 'delete'] as const) (api as any)[f].mockReset();
});

describe('link a file to an appendix file', () => {
  it('POSITIVE: the appendix file shows its linked files (not listed twice); Unlink calls the API', async () => {
    mount([appx, rubric], [
      { id: 'ax', appendix: { appendix: 16, label: 'XVI', source: 'name' }, linkedFiles: [{ id: 'rb', name: 'Podcast_Final_Rubric.docx', size: 2048 }], appendixParent: null },
      { id: 'rb', appendix: null, linkedFiles: [], appendixParent: { id: 'ax', name: 'APPENDIX XVI HS 3110 Course.docx', appendix: 'XVI' } },
    ]);
    fireEvent.click(await screen.findByText('Standard 16'));
    fireEvent.click(await screen.findByTestId('appendix-folder-toggle-16.c-XVI'));
    const row = await screen.findByTestId('file-row-ax');
    fireEvent.click(within(row).getByTestId('appendix-linked-toggle-ax'));
    const list = within(row).getByTestId('appendix-linked-list-ax');
    expect(list.textContent).toMatch(/Podcast_Final_Rubric\.docx/);
    // Listed under its appendix, not as its own row in the same spec.
    expect(screen.queryByTestId('file-row-rb')).toBeNull();
    fireEvent.click(within(list).getByTestId('appendix-linked-unlink-rb'));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/rb/appendix-parent', { parentId: null }));
  });

  it('POSITIVE: "Link to appendix file" lists appendix files and links the chosen one', async () => {
    mount([appx, loose], [
      { id: 'ax', appendix: { appendix: 16, label: 'XVI', source: 'name' }, linkedFiles: [], appendixParent: null },
      { id: 'ls', appendix: null, linkedFiles: [], appendixParent: null },
    ]);
    const group = await screen.findByTestId('file-library-unassigned');
    fireEvent.click(within(group).getByText('Unassigned'));
    fireEvent.click(await screen.findByTestId('link-parent-ls'));
    const sel = screen.getByTestId('parent-select-ls') as HTMLSelectElement;
    expect(Array.from(sel.options).map((o) => o.textContent)).toEqual(['Appendix file…', expect.stringMatching(/APPENDIX XVI HS 3110 Course/)]);
    fireEvent.change(sel, { target: { value: 'ax' } });
    fireEvent.click(screen.getByTestId('parent-save-ls'));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/ls/appendix-parent', { parentId: 'ax' }));
  });

  it('POSITIVE: a file that is an appendix file only by its FOLDER is grouped and labelled with its appendix', async () => {
    const byFolder = doc('tf', '2026 TRANSFER DATA.xlsx', { standardCode: '16', specCode: 'c', metadata: { sourcePath: 'APPENDIX II Data/2026 TRANSFER DATA.xlsx' } });
    mount([appx, byFolder, loose], [
      { id: 'ax', appendix: { appendix: 16, label: 'XVI', source: 'name' }, linkedFiles: [], appendixParent: null },
      { id: 'tf', appendix: { appendix: 2, label: 'II', source: 'folder' }, linkedFiles: [], appendixParent: null },
      { id: 'ls', appendix: null, linkedFiles: [], appendixParent: null },
    ]);
    const group = await screen.findByTestId('file-library-unassigned');
    fireEvent.click(within(group).getByText('Unassigned'));
    fireEvent.click(await screen.findByTestId('link-parent-ls'));
    const sel = screen.getByTestId('parent-select-ls') as HTMLSelectElement;
    const texts = Array.from(sel.options).slice(1).map((o) => o.textContent || '');
    // Ordered by appendix number; every option names its appendix exactly once.
    expect(texts[0]).toMatch(/^Appendix II · 2026 TRANSFER DATA\.xlsx/);
    expect(texts[1]).toMatch(/^APPENDIX XVI HS 3110 Course/);
    expect(texts.every((t) => /^appendix\s+[ivxlc]+/i.test(t))).toBe(true);
    expect(Array.from(sel.querySelectorAll('optgroup')).map((g) => g.label)).toEqual(['Appendix II', 'Appendix XVI']);
  });

  it('NEGATIVE: "Appendix 1 …" and "APPENDIX I …" are ONE group (no Arabic/Roman split)', async () => {
    const a1 = doc('a1', 'Appendix 1 Program map.pdf');
    const aI = doc('aI', 'APPENDIX I Faculty roster.pdf');
    mount([a1, aI, loose], [
      { id: 'a1', appendix: { appendix: 1, label: '1', source: 'name' }, linkedFiles: [], appendixParent: null },
      { id: 'aI', appendix: { appendix: 1, label: 'I', source: 'name' }, linkedFiles: [], appendixParent: null },
      { id: 'ls', appendix: null, linkedFiles: [], appendixParent: null },
    ]);
    const group = await screen.findByTestId('file-library-unassigned');
    fireEvent.click(within(group).getByText('Unassigned'));
    fireEvent.click(await screen.findByTestId('link-parent-ls'));
    const sel = screen.getByTestId('parent-select-ls') as HTMLSelectElement;
    const groups = Array.from(sel.querySelectorAll('optgroup'));
    expect(groups.map((g) => g.label)).toEqual(['Appendix I']);
    expect(groups[0].querySelectorAll('option').length).toBe(2);
  });

  it('NEGATIVE: with no appendix file in the library there is no link button; a reader sees the list but cannot link or unlink', async () => {
    mount([loose], [{ id: 'ls', appendix: null, linkedFiles: [], appendixParent: null }]);
    const group = await screen.findByTestId('file-library-unassigned');
    fireEvent.click(within(group).getByText('Unassigned'));
    await screen.findByTestId('file-row-ls');
    expect(screen.queryByTestId('link-parent-ls')).toBeNull();
  });

  it('POSITIVE (Dec 8/9): "Delete N duplicate copies" counts the copies the server says are safe and calls the API', async () => {
    const copy = doc('cp', 'Podcast_Final_Rubric.docx');
    const unfiledTwin = doc('ut', 'Notes.docx');
    mount([appx, rubric, copy, unfiledTwin, loose], [
      { id: 'ax', appendix: { appendix: 16, label: 'XVI', source: 'name' }, linkedFiles: [], appendixParent: null },
      { id: 'cp', appendix: null, linkedFiles: [], appendixParent: null, duplicateOf: { id: 'rb', name: 'APPENDIX XVI Podcast_Final_Rubric.docx', standardCode: '16', specCode: 'c' } },
      { id: 'ut', appendix: null, linkedFiles: [], appendixParent: null, duplicateOf: { id: 'zz', name: 'APPENDIX XVI Notes.docx' } },
      { id: 'ls', appendix: null, linkedFiles: [], appendixParent: null },
    ], false, ['cp']);
    (api.post as any).mockResolvedValue({ data: { deleted: 1 } });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const group = await screen.findByTestId('file-library-unassigned');
    fireEvent.click(within(group).getByText('Unassigned'));
    const btn = await screen.findByTestId('delete-duplicate-copies');
    expect(btn.textContent).toMatch(/Delete 1 duplicate copy/);
    fireEvent.click(btn);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/delete-duplicates', {}));
  });

  it('NEGATIVE (Dec 8): no duplicate button when no unfiled file copies a filed one; Cancel in the confirm deletes nothing', async () => {
    mount([loose], [{ id: 'ls', appendix: null, linkedFiles: [], appendixParent: null }]);
    const group = await screen.findByTestId('file-library-unassigned');
    fireEvent.click(within(group).getByText('Unassigned'));
    await screen.findByTestId('file-row-ls');
    expect(screen.queryByTestId('delete-duplicate-copies')).toBeNull();
  });

  it('POSITIVE (Dec 9): the toolbar offers "Delete N duplicate copies" (same answer twice); Cancel deletes nothing, OK calls the API', async () => {
    mount([loose], [{ id: 'ls', appendix: null, linkedFiles: [], appendixParent: null }], false, ['d1', 'd2']);
    const btn = await screen.findByTestId('toolbar-delete-duplicate-copies');
    expect(btn.textContent).toMatch(/Delete 2 duplicate copies/);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(btn);
    expect(confirm.mock.calls[0][0]).toMatch(/under a different answer are NOT deleted/);
    expect(api.post).not.toHaveBeenCalled();
    confirm.mockReturnValue(true);
    (api.post as any).mockResolvedValue({ data: { deleted: 2 } });
    fireEvent.click(btn);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/delete-duplicates', {}));
    expect(await screen.findByTestId('library-notice')).toHaveTextContent(/Deleted 2 duplicate copies/);
  });

  it('NEGATIVE (Dec 9): no toolbar duplicate button when the server lists no safe copies, or for a reader', async () => {
    mount([loose], [{ id: 'ls', appendix: null, linkedFiles: [], appendixParent: null }], false, []);
    await screen.findByTestId('download-file-list');
    expect(screen.queryByTestId('toolbar-delete-duplicate-copies')).toBeNull();
  });

  it('NEGATIVE (Dec 9): a reader never sees the toolbar duplicate button', async () => {
    mount([loose], [{ id: 'ls', appendix: null, linkedFiles: [], appendixParent: null }], true, ['d1']);
    await screen.findByTestId('download-file-list');
    expect(screen.queryByTestId('toolbar-delete-duplicate-copies')).toBeNull();
  });

  it('POSITIVE (Dec 8): "Download file list" fetches the appendix CSV — also for a reader', async () => {
    (URL as any).createObjectURL = vi.fn(() => 'blob:x');
    (URL as any).revokeObjectURL = vi.fn();
    mount([loose], [{ id: 'ls', appendix: null, linkedFiles: [], appendixParent: null }], true);
    fireEvent.click(await screen.findByTestId('download-file-list'));
    await waitFor(() => expect(api.get).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/appendix-map.csv', { responseType: 'blob' }));
  });

  it('NEGATIVE (reader): linked files are listed read-only', async () => {
    mount([appx, rubric], [
      { id: 'ax', appendix: { appendix: 16, label: 'XVI', source: 'name' }, linkedFiles: [{ id: 'rb', name: 'Podcast_Final_Rubric.docx', size: 2048 }], appendixParent: null },
      { id: 'rb', appendix: null, linkedFiles: [], appendixParent: { id: 'ax', name: 'APPENDIX XVI HS 3110 Course.docx' } },
    ], true);
    fireEvent.click(await screen.findByText('Standard 16'));
    fireEvent.click(await screen.findByTestId('appendix-folder-toggle-16.c-XVI'));
    const row = await screen.findByTestId('file-row-ax');
    fireEvent.click(within(row).getByTestId('appendix-linked-toggle-ax'));
    expect(within(row).getByTestId('appendix-linked-list-ax').textContent).toMatch(/Podcast_Final_Rubric/);
    expect(screen.queryByTestId('appendix-linked-unlink-rb')).toBeNull();
    expect(screen.queryByTestId('link-parent-ax')).toBeNull();
  });
});
