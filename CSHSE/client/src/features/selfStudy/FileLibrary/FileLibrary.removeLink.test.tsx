/**
 * Remove a link, not the file (Kennesaw, Monica — 2026-12-09): Standard 11's
 * appendix files showed under Standard 10, and deleting one there would have
 * deleted it everywhere. POSITIVE: "Remove from 10.b" / "Remove from other
 * answers" call the unlink API and never DELETE; a delete of a file used
 * elsewhere opens a warning and deletes only after "I understand".
 * NEGATIVE: stale links the server dropped are not shown; readers get no
 * remove button; Cancel deletes nothing; a file used in one place only gets
 * the plain confirm.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../services/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
import { api } from '../../../services/api';
import { FileLibrary } from './FileLibrary';
import { inUseWarning } from './deleteGuard';

const standards = [
  { code: '10', title: 'Admin', part: 'II', specifications: [{ code: 'b', title: 'Staff' }] },
  { code: '11', title: 'History', part: 'II', specifications: [{ code: 'a', title: 'Roots' }, { code: 'b', title: 'Systems' }] },
];
const doc = (id: string, name: string, extra: any = {}) => ({
  _id: id, evidenceType: 'document', file: { originalName: name, size: 2048, mimeType: 'application/pdf' },
  createdAt: '2026-10-20T00:00:00Z', tags: [], ...extra,
});
// Filed under 11.a; stored links still say 10.b + 11.b, the server's live list says only 11.b.
const policy = doc('pd', 'APPENDIX XVII Policy Debate.docx', { standardCode: '11', specCode: 'a', metadata: { appendixRoute: { appendix: 'XVII', citedIn: ['10.b', '11.a', '11.b'] } } });
const xii = doc('px', 'APPENDIX XII Policy Debate.docx', { standardCode: '10', specCode: 'b', metadata: { appendixRoute: { appendix: 'XII', citedIn: ['10.b', '11.b'] } } });
const budget = doc('bg', 'Budget 2026.pdf', { standardCode: '10', specCode: 'b' });

// The narrative's citations (what the stored routes were built from).
const catalog = [
  { appendix: 17, label: 'XVII', title: 'Appendix XVII', citedIn: ['11.a', '11.b'] },
  { appendix: 12, label: 'XII', title: 'Appendix XII', citedIn: ['10.b', '11.b'] },
];
function mount(evidence: any[], files: any[], readOnly = false, usage: Record<string, any> = {}) {
  (api.get as any).mockImplementation((url: string) => {
    const m = url.match(/evidence-library\/([^/]+)\/usage/);
    if (m) return Promise.resolve({ data: usage[m[1]] });
    return Promise.resolve({
      data: url.includes('/standards') ? standards : url.includes('/evidence-library/insights') ? { appendices: catalog, files } : { evidence },
    });
  });
  (api.post as any).mockResolvedValue({ data: { ok: true, filedUnder: '11.a', linkedTo: [] } });
  (api.delete as any).mockResolvedValue({ data: {} });
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <FileLibrary submissionId="s1" readOnly={readOnly} />
    </QueryClientProvider>
  );
}

const ins = (id: string, filedUnder: string, linkedTo: string[]) => ({ id, appendix: null, linkedFiles: [], appendixParent: null, placements: { filedUnder, linkedTo } });
// Appendix files sit in their appendix's folder under each answer (Monica 2026-12-09).
const openFolder = async (key: string, label: string) => fireEvent.click(await screen.findByTestId(`appendix-folder-toggle-${key}-${label}`));

beforeEach(() => {
  for (const f of ['get', 'post', 'put', 'patch', 'delete'] as const) (api as any)[f].mockReset();
  vi.restoreAllMocks();
});

describe('remove a link, not the file', () => {
  it('NEGATIVE: a stale link the server dropped (10.b) is not shown under Standard 10', async () => {
    mount([policy], [ins('pd', '11.a', ['11.b'])]);
    fireEvent.click(await screen.findByText('Standard 10'));
    await screen.findByText('Standard 11');
    expect(screen.queryByTestId('file-link-row-pd')).toBeNull();
  });

  it('POSITIVE: "Remove from 11.b" on a linked row calls unlink for 11.b — never DELETE', async () => {
    mount([policy], [ins('pd', '11.a', ['11.b'])]);
    fireEvent.click(await screen.findByText('Standard 11'));
    await openFolder('11.b', 'XVII');
    const row = await screen.findByTestId('file-link-row-pd');
    fireEvent.click(within(row).getByTestId('unlink-spec-pd'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/pd/unlink', { spec: '11.b' }));
    expect(api.delete).not.toHaveBeenCalled();
    expect(await screen.findByText(/The file was not deleted/)).toBeTruthy();
  });

  it('POSITIVE: "Remove from other answers" on a filed non-appendix file keeps it filed (unlink *others)', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const linkedBudget = { ...budget, metadata: { linkedSpecs: [{ standardCode: '11', specCode: 'b' }] } };
    mount([linkedBudget], [ins('bg', '10.b', ['11.b'])]);
    fireEvent.click(await screen.findByText('Standard 10'));
    const row = await screen.findByTestId('file-row-bg');
    expect(within(row).getByTestId('also-filed-bg').textContent).toMatch(/Also shows under 11\.b/);
    fireEvent.click(within(row).getByTestId('unlink-others-bg'));
    expect((window.confirm as any).mock.calls[0][0]).toMatch(/The file is NOT deleted/);
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/bg/unlink', { spec: '*others' }));
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('NEGATIVE: an appendix file has no "Remove from other answers" — it belongs in every answer citing its appendix', async () => {
    mount([policy], [ins('pd', '11.a', ['11.b'])]);
    fireEvent.click(await screen.findByText('Standard 11'));
    await openFolder('11.a', 'XVII');
    const row = await screen.findByTestId('file-row-pd');
    expect(within(row).getByTestId('also-filed-pd').textContent).toMatch(/Also in this appendix’s folder under 11\.b/);
    expect(within(row).queryByTestId('unlink-others-pd')).toBeNull();
  });

  it('NEGATIVE: a reader gets no remove buttons', async () => {
    mount([policy], [ins('pd', '11.a', ['11.b'])], true);
    fireEvent.click(await screen.findByText('Standard 11'));
    await openFolder('11.a', 'XVII');
    await openFolder('11.b', 'XVII');
    await screen.findByTestId('file-row-pd');
    await screen.findByTestId('file-link-row-pd');
    expect(screen.queryByTestId('unlink-others-pd')).toBeNull();
    expect(screen.queryByTestId('unlink-spec-pd')).toBeNull();
  });
});

describe('warn before deleting a file used elsewhere', () => {
  it('POSITIVE: Delete on a file linked to other answers opens the warning; delete only after "I understand"', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    mount([xii], [ins('px', '10.b', ['11.b'])], false, { px: { filedUnder: '10.b', linkedTo: ['11.b'], linkedFiles: [], usedElsewhere: true } });
    fireEvent.click(await screen.findByText('Standard 10'));
    await openFolder('10.b', 'XII');
    const row = await screen.findByTestId('file-row-px');
    fireEvent.click(within(row).getByTitle('Delete'));
    const dlg = await screen.findByTestId('delete-warning');
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(within(dlg).getByTestId('delete-warning-usage').textContent).toMatch(/Filed under: 10\.b.*Also shows under: 11\.b/);
    expect(dlg.textContent).toMatch(/removes it from ALL of these places/);
    const del = within(dlg).getByTestId('delete-warning-delete') as HTMLButtonElement;
    expect(del.disabled).toBe(true);
    fireEvent.click(within(dlg).getByTestId('delete-warning-ack'));
    fireEvent.click(del);
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/api/submissions/s1/evidence/px?confirm=in-use'));
  });

  it('POSITIVE: "Remove the links only" in the warning unlinks and does not delete', async () => {
    mount([xii], [ins('px', '10.b', ['11.b'])], false, { px: { filedUnder: '10.b', linkedTo: ['11.b'], linkedFiles: [], usedElsewhere: true } });
    fireEvent.click(await screen.findByText('Standard 10'));
    await openFolder('10.b', 'XII');
    fireEvent.click(within(await screen.findByTestId('file-row-px')).getByTitle('Delete'));
    fireEvent.click(await screen.findByTestId('delete-warning-unlink-others'));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/px/unlink', { spec: '*others' }));
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('NEGATIVE: Cancel in the warning deletes nothing', async () => {
    mount([xii], [ins('px', '10.b', ['11.b'])], false, { px: { filedUnder: '10.b', linkedTo: ['11.b'], linkedFiles: [], usedElsewhere: true } });
    fireEvent.click(await screen.findByText('Standard 10'));
    await openFolder('10.b', 'XII');
    fireEvent.click(within(await screen.findByTestId('file-row-px')).getByTitle('Delete'));
    fireEvent.click(await screen.findByTestId('delete-warning-cancel'));
    await waitFor(() => expect(screen.queryByTestId('delete-warning')).toBeNull());
    expect(api.delete).not.toHaveBeenCalled();
  });

  it('NEGATIVE: a file used in one place only gets the plain confirm, no warning', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    mount([budget], [ins('bg', '10.b', [])], false, { bg: { filedUnder: '10.b', linkedTo: [], linkedFiles: [], usedElsewhere: false } });
    fireEvent.click(await screen.findByText('Standard 10'));
    fireEvent.click(within(await screen.findByTestId('file-row-bg')).getByTitle('Delete'));
    await waitFor(() => expect(api.delete).toHaveBeenCalledWith('/api/submissions/s1/evidence/bg'));
    expect(confirmSpy.mock.calls[0][0]).toMatch(/filed under 10\.b/);
    expect(screen.queryByTestId('delete-warning')).toBeNull();
  });

  it('the other panels\' warning lists every place', () => {
    const msg = inUseWarning('X.docx', { filedUnder: '11', linkedTo: ['12.a', 'introduction'], linkedFiles: ['Rubric.docx'] });
    expect(msg).toMatch(/Filed under: Standard 11/);
    expect(msg).toMatch(/Also shows under: 12\.a, Introduction/);
    expect(msg).toMatch(/Files linked to it: Rubric\.docx/);
    expect(msg).toMatch(/removes the file from ALL/);
  });
});

describe('mislabelled appendix copies', () => {
  it('POSITIVE: the row says the name does not match its folder; the delete warning names the identical copy that stays', async () => {
    mount([xii], [{ ...ins('px', '10.b', ['11.b']), nameFolderMismatch: { name: 'XII', folder: 'XVII', folderName: 'APPENDIX XVII HS 3200 Assignments' }, duplicateOf: { id: 'pd', name: 'APPENDIX XVII Policy Debate.docx', standardCode: '11', specCode: 'a' } }],
      false, { px: { filedUnder: '10.b', linkedTo: ['11.b'], linkedFiles: [] } });
    fireEvent.click(await screen.findByText('Standard 10'));
    await openFolder('10.b', 'XII');
    const row = await screen.findByTestId('file-row-px');
    expect(within(row).getByTestId('name-folder-mismatch-px').textContent).toMatch(/Named Appendix XII, but it is in the “APPENDIX XVII HS 3200 Assignments” folder \(Appendix XVII\)/);
    fireEvent.click(within(row).getByTestId('dup-delete-px'));
    const dlg = await screen.findByTestId('delete-warning');
    expect(within(dlg).getByTestId('delete-warning-twin').textContent).toMatch(/identical copy stays .*APPENDIX XVII Policy Debate\.docx.*filed under 11\.a/);
  });

  it('NEGATIVE: a correctly named file shows no mismatch line', async () => {
    mount([policy], [ins('pd', '11.a', ['11.b'])]);
    fireEvent.click(await screen.findByText('Standard 11'));
    await openFolder('11.a', 'XVII');
    await screen.findByTestId('file-row-pd');
    expect(screen.queryByTestId('name-folder-mismatch-pd')).toBeNull();
  });
});
