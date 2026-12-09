/**
 * File Library organisation (Kennesaw, Monica — 2026-12-07). Positive and
 * negative per item: appendix-folder suggestion + "File by appendix folder",
 * Assign to Appendix, multi-spec Assign to Standard, duplicate marking with
 * "Delete duplicate" (never automatic), appendix links under every citing spec,
 * and the logical (appendix) order.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../services/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
import { api } from '../../../services/api';
import { FileLibrary } from './FileLibrary';

const standards = [
  { code: '4', title: 'Program Evaluation', part: 'I', specifications: [{ code: 'a', title: 'Evaluation' }] },
  { code: '11', title: 'History', part: 'II', specifications: [{ code: 'a', title: 'History' }] },
  { code: '13', title: 'Systems', part: 'II', specifications: [{ code: 'a', title: 'Systems' }, { code: 'b', title: 'Conditions' }] },
  { code: '16', title: 'Interventions', part: 'II', specifications: [{ code: 'c', title: 'Skills' }] },
];
const appendices = [
  { appendix: 4, label: 'IV', title: 'Appendix IV', citedIn: ['4.a'] },
  { appendix: 16, label: 'XVI', title: 'Appendix XVI — HS 3110 Human Services Delivery', citedIn: ['11.a', '13.a', '16.c'] },
];
const doc = (id: string, name: string, extra: any = {}) => ({
  _id: id, evidenceType: 'document', file: { originalName: name, size: 2048, mimeType: 'application/pdf' },
  createdAt: '2026-10-20T00:00:00Z', tags: [], ...extra,
});
const filed = doc('f1', 'APPENDIX XVI Podcast_Final_Rubric.docx', {
  standardCode: '16', specCode: 'c',
  metadata: { appendixRoute: { appendix: 'XVI', citedIn: ['11.a', '13.a', '16.c'], course: 'HS 3110 Human Services Delivery' } },
});
const dupFile = doc('d1', 'Podcast_Final_Rubric.docx');
const folderFile = doc('w6', 'week 6 scnarios.docx', { metadata: { sourcePath: 'APPENDIX XVI HS 3110/Unit 2/week 6 scnarios.docx' } });
const plainFile = doc('p1', 'Budget overview.pdf');
const apIV = doc('a4', 'Appendix 4 AOL Plan.pdf');

const insights = {
  appendices,
  files: [
    { id: 'f1', appendix: { appendix: 16, label: 'XVI', source: 'name' }, appendixSuggestion: null, duplicateOf: null },
    { id: 'd1', appendix: null, appendixSuggestion: null, duplicateOf: { id: 'f1', name: 'APPENDIX XVI Podcast_Final_Rubric.docx', standardCode: '16', specCode: 'c', appendix: 'XVI' } },
    { id: 'w6', appendix: { appendix: 16, label: 'XVI', source: 'folder' }, appendixSuggestion: { appendix: 16, label: 'XVI', title: appendices[1].title, citedIn: ['11.a', '13.a', '16.c'], source: 'folder', folder: 'Unit 2' }, duplicateOf: null },
    { id: 'p1', appendix: null, appendixSuggestion: null, duplicateOf: null },
  ],
};

function mount(evidence: any[]) {
  (api.get as any).mockImplementation((url: string) => Promise.resolve({
    data: url.includes('/standards') ? standards : url.includes('/evidence-library/insights') ? insights : { evidence },
  }));
  (api.post as any).mockResolvedValue({ data: { ok: true, routed: 1 } });
  (api.put as any).mockResolvedValue({ data: { ok: true } });
  (api.delete as any).mockResolvedValue({ data: {} });
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <FileLibrary submissionId="s1" />
    </QueryClientProvider>
  );
}

async function openUnassigned() {
  const group = await screen.findByTestId('file-library-unassigned');
  fireEvent.click(within(group).getByText('Unassigned'));
  return group;
}

beforeEach(() => {
  for (const f of ['get', 'post', 'put', 'patch', 'delete'] as const) (api as any)[f].mockReset();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

describe('1. file by appendix folder', () => {
  it('shows "Appendix XVI → 11.a, 13.a, 16.c" with Accept, and the bulk button files them (positive)', async () => {
    mount([filed, folderFile, plainFile]);
    await openUnassigned();
    const line = await screen.findByTestId('appendix-suggest-w6');
    expect(line.textContent).toMatch(/Appendix XVI → 11\.a, 13\.a, 16\.c/);
    fireEvent.click(screen.getByTestId('appendix-accept-w6'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/w6/assign-appendix', { appendix: 16 }));
    const bulk = screen.getByTestId('route-by-appendix-folder');
    expect(bulk.textContent).toMatch(/File by appendix folder \(1\)/);
    fireEvent.click(bulk);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/submissions/s1/evidence/route-appendix-files', {}));
  });

  it('a file with no appendix in its name or folder gets no appendix suggestion (negative)', async () => {
    mount([plainFile]);
    await openUnassigned();
    await screen.findByTestId('file-row-p1');
    expect(screen.queryByTestId('appendix-suggest-p1')).toBeNull();
    await waitFor(() => expect((screen.getByTestId('route-by-appendix-folder') as HTMLButtonElement).disabled).toBe(true));
  });
});

describe('2. Assign to Appendix', () => {
  it('lists the self-study appendices by title and files the choice (positive)', async () => {
    mount([plainFile]);
    await openUnassigned();
    fireEvent.click(await screen.findByTestId('assign-appendix-p1'));
    const sel = screen.getByTestId('appendix-select-p1') as HTMLSelectElement;
    expect(within(sel).getByText(/Appendix XVI — HS 3110 Human Services Delivery \(3 answers\)/)).toBeTruthy();
    expect((screen.getByTestId('appendix-save-p1') as HTMLButtonElement).disabled).toBe(true); // negative: nothing chosen
    fireEvent.change(sel, { target: { value: '16' } });
    fireEvent.click(screen.getByTestId('appendix-save-p1'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/p1/assign-appendix', { appendix: '16' }));
  });
});

describe('3. Assign to Standard — several', () => {
  it('saves every chosen Standard/spec (positive)', async () => {
    mount([plainFile]);
    await openUnassigned();
    const row = await screen.findByTestId('file-row-p1');
    fireEvent.click(within(row).getByText('Assign to Standard'));
    expect((screen.getByTestId('assign-save-p1') as HTMLButtonElement).disabled).toBe(true); // negative: none chosen
    fireEvent.change(screen.getByTestId('assign-std-p1'), { target: { value: '4' } });
    fireEvent.change(screen.getByTestId('assign-spec-p1'), { target: { value: 'a' } });
    fireEvent.click(screen.getByTestId('assign-add-p1'));
    expect(screen.getByTestId('assign-chosen-p1').textContent).toMatch(/4\.a \(main\)/);
    fireEvent.change(screen.getByTestId('assign-std-p1'), { target: { value: '13' } });
    fireEvent.change(screen.getByTestId('assign-spec-p1'), { target: { value: 'b' } });
    fireEvent.click(screen.getByTestId('assign-save-p1'));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/p1/specs', {
      specs: [{ standardCode: '4', specCode: 'a' }, { standardCode: '13', specCode: 'b' }],
    }));
  });

  it('a file filed under several specs is listed under each of them', async () => {
    mount([doc('m1', 'Minutes.pdf', { standardCode: '4', specCode: 'a', metadata: { linkedSpecs: [{ standardCode: '13', specCode: 'b' }] } })]);
    fireEvent.click(await screen.findByText('Standard 13'));
    const linked = await screen.findByTestId('file-link-row-m1');
    expect(linked.textContent).toMatch(/Filed under 4\.a — linked here too/);
    // A linked occurrence can't be deleted / reassigned from here.
    expect(within(linked).queryByText('Delete')).toBeNull();
  });
});

describe('4. duplicates', () => {
  it('marks the duplicate with where the original is filed; Delete duplicate asks first (positive)', async () => {
    mount([filed, dupFile]);
    await openUnassigned();
    const line = await screen.findByTestId('dup-d1');
    expect(line.textContent).toMatch(/Duplicate of “APPENDIX XVI Podcast_Final_Rubric\.docx” \(already filed under 16\.c · Appendix XVI\)/);
    expect(api.delete).not.toHaveBeenCalled(); // never automatic
    fireEvent.click(screen.getByTestId('dup-delete-d1'));
    await waitFor(() => expect(window.confirm).toHaveBeenCalled());
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/api/submissions/s1/evidence/d1'));
  });

  it('a file that is not a duplicate has no duplicate line; declining the confirm deletes nothing (negative)', async () => {
    (window.confirm as any).mockReturnValue(false);
    mount([filed, dupFile, plainFile]);
    await openUnassigned();
    await screen.findByTestId('dup-d1');
    expect(screen.queryByTestId('dup-p1')).toBeNull();
    fireEvent.click(screen.getByTestId('dup-delete-d1'));
    expect(api.delete).not.toHaveBeenCalled();
  });
});

describe('1/2. appendix folders under every citing spec (Monica 2026-12-09)', () => {
  it('POSITIVE: an appendix file filed under 16.c is in the Appendix XVI folder of 11.a AND of 16.c (where it is filed) — never loose', async () => {
    mount([filed]);
    fireEvent.click(await screen.findByText('Standard 11'));
    const group = await screen.findByTestId('appendix-folder-11.a-XVI');
    expect(group.textContent).toMatch(/Appendix XVI — HS 3110 Human Services Delivery\s*— 1 file/);
    fireEvent.click(within(group).getByRole('button'));
    expect(await screen.findByTestId('file-link-row-f1')).toBeTruthy();
    fireEvent.click(screen.getByText('Standard 16'));
    expect(screen.queryByTestId('file-row-f1')).toBeNull(); // inside the closed folder, not loose
    fireEvent.click(await screen.findByTestId('appendix-folder-toggle-16.c-XVI'));
    expect(await screen.findByTestId('file-row-f1')).toBeTruthy();
  });

  it('POSITIVE: an answer citing the appendix shows the folder with its file, not an empty folder (13.a)', async () => {
    mount([filed]);
    fireEvent.click(await screen.findByText('Standard 13'));
    expect((await screen.findByTestId('appendix-folder-13.a-XVI')).textContent).toMatch(/— 1 file/);
    expect(screen.queryByTestId('appendix-folder-empty-13.a-XVI')).toBeNull();
    expect(screen.queryByTestId('appendix-folder-13.b-XVI')).toBeNull();
  });

  it('NEGATIVE: an answer that does not cite the appendix has no folder for it (4.a has no XVI folder)', async () => {
    mount([filed]);
    fireEvent.click(await screen.findByText('Standard 4'));
    await screen.findByTestId('appendix-folder-4.a-IV');
    expect(screen.queryByTestId('appendix-folder-4.a-XVI')).toBeNull();
    expect(screen.getByTestId('appendix-folder-empty-4.a-IV').textContent).toMatch(/cited, but no file in the library yet/);
  });
});

describe('5. logical order', () => {
  it('unassigned files are listed in appendix order, files with no appendix last', async () => {
    mount([plainFile, folderFile, apIV, dupFile]);
    const group = await openUnassigned();
    await screen.findByTestId('file-row-a4');
    const ids = Array.from(group.querySelectorAll('[data-testid^="file-row-"]')).map((el) => el.getAttribute('data-testid'));
    expect(ids).toEqual(['file-row-a4', 'file-row-w6', 'file-row-p1', 'file-row-d1']);
  });
});
