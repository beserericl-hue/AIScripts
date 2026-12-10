/**
 * Appendix folders per answer (Kennesaw, Monica — 2026-12-09 walkthrough):
 * "Every substandard should have only folders; the folders have the files."
 * 12.d cites 8 appendices but the library showed 6 groups, and files filed
 * under 12.d itself were listed loose above the groups.
 *
 * POSITIVE: every cited appendix is a folder (an empty one says so); files
 * filed HERE sit in their appendix's folder; a file only NAMED for an appendix
 * (no stored route) shows under another citing answer via the server's live
 * placements; the same stored file filed twice is one row; an unnamed copy
 * of an appendix file sits with its original.
 * NEGATIVE: a file with no appendix is listed under "Other files", never in a
 * folder; an answer that cites nothing gets no folder.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

vi.mock('../../../services/api', () => ({ api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() } }));
import { api } from '../../../services/api';
import { FileLibrary } from './FileLibrary';

const standards = [
  { code: '11', title: 'History', part: 'II', specifications: [{ code: 'd', title: 'Current' }] },
  { code: '12', title: 'Systems', part: 'II', specifications: [{ code: 'd', title: 'Quality' }, { code: 'h', title: 'Other' }] },
];
const appendices = [
  { appendix: 11, label: 'XI', title: 'Appendix XI — HS 2100 Overview of Human Services', citedIn: ['12.d'] },
  { appendix: 18, label: 'XVIII', title: 'Appendix XVIII — HS 3300 Human Systems', citedIn: ['12.d'] },
  { appendix: 19, label: 'XIX', title: 'Appendix XIX — HS 3400 Community Interventions', citedIn: ['11.d', '12.d'] },
];
const doc = (id: string, name: string, extra: any = {}) => ({
  _id: id, evidenceType: 'document', file: { originalName: name, size: 2048, mimeType: 'application/pdf', s3Key: `k-${id}` },
  createdAt: '2026-10-20T00:00:00Z', tags: [], ...extra,
});
// Filed under 12.d itself — used to be listed loose above the groups.
const xixHere = doc('x1', 'APPENDIX XIX Sample Article Community Building.pdf', { standardCode: '12', specCode: 'd', metadata: { appendixRoute: { appendix: 'XIX', citedIn: ['11.d', '12.d'] } } });
// Same stored object filed a second time under 12.d.
const xixHereTwin = doc('x2', 'APPENDIX XIX Sample Article Community Building.pdf', { standardCode: '12', specCode: 'd', file: { originalName: 'APPENDIX XIX Sample Article Community Building.pdf', size: 2048, mimeType: 'application/pdf', s3Key: 'k-x1' } });
// Named for XI, filed under 11 only, no stored route — linked to 12.d by the server's live placements.
const xiNamed = doc('c8', 'APPENDIX XI Final Chapter 8.docx', { standardCode: '11', specCode: 'd' });
// Unnamed copy of the XIX file, filed under 12.d.
const copy = doc('cp', 'Sample Article Community Building.pdf', { standardCode: '12', specCode: 'd' });
// Not part of any appendix.
const plain = doc('pl', 'Advisory Board Minutes.pdf', { standardCode: '12', specCode: 'd' });

const ins = (id: string, ap: number | null, label: string | null, filedUnder: string, linkedTo: string[], extra: any = {}) => ({
  id, appendix: ap ? { appendix: ap, label, source: 'name' } : null, linkedFiles: [], appendixParent: null, placements: { filedUnder, linkedTo }, ...extra,
});
const insights = [
  ins('x1', 19, 'XIX', '12.d', ['11.d']),
  ins('x2', 19, 'XIX', '12.d', ['11.d']),
  ins('c8', 11, 'XI', '11.d', ['12.d']),
  ins('cp', null, null, '12.d', [], { duplicateOf: { id: 'x1', name: 'APPENDIX XIX Sample Article Community Building.pdf', standardCode: '12', specCode: 'd' } }),
  ins('pl', null, null, '12.d', []),
];

function mount(evidence: any[], files: any[] = insights, aps: any[] = appendices, introduction?: any) {
  (api.get as any).mockImplementation((url: string) => Promise.resolve({
    data: url.includes('/standards') ? standards : url.includes('/evidence-library/insights') ? { appendices: aps, files, introduction } : { evidence },
  }));
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <FileLibrary submissionId="s1" />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  for (const f of ['get', 'post', 'put', 'patch', 'delete'] as const) (api as any)[f].mockReset();
});

describe('appendix folders per answer', () => {
  it('POSITIVE: 12.d shows one folder per cited appendix (XI, XVIII, XIX); the uncited-empty one says no file yet', async () => {
    mount([xixHere, xixHereTwin, xiNamed, copy, plain]);
    fireEvent.click(await screen.findByText('Standard 12'));
    await screen.findByTestId('appendix-folder-12.d-XIX');
    expect(screen.getByTestId('appendix-folder-12.d-XI').textContent).toMatch(/— 1 file/);
    expect(screen.getByTestId('appendix-folder-empty-12.d-XVIII').textContent).toMatch(/cited, but no file in the library yet/);
    expect(screen.getByTestId('spec-count-12.d').textContent).toMatch(/3 appendix folders/);
  });

  it('POSITIVE: files filed HERE sit inside their folder; the same stored file twice is ONE row; an unnamed copy sits with its original', async () => {
    mount([xixHere, xixHereTwin, xiNamed, copy, plain]);
    fireEvent.click(await screen.findByText('Standard 12'));
    // Folder closed: nothing of XIX is listed loose.
    await screen.findByTestId('appendix-folder-12.d-XIX');
    expect(screen.queryByTestId('file-row-x1')).toBeNull();
    expect(screen.queryByTestId('file-row-cp')).toBeNull();
    expect(screen.getByTestId('appendix-folder-12.d-XIX').textContent).toMatch(/— 2 files/); // x1 (=x2) + the copy
    fireEvent.click(screen.getByTestId('appendix-folder-toggle-12.d-XIX'));
    const folder = screen.getByTestId('appendix-folder-12.d-XIX');
    expect(within(folder).getByTestId('file-row-x1')).toBeTruthy();
    expect(within(folder).queryByTestId('file-row-x2')).toBeNull();
    expect(within(folder).getByTestId('dup-cp')).toBeTruthy();
  });

  it('POSITIVE: a file only NAMED "APPENDIX XI …" (filed under 11.d) is in 12.d\'s XI folder', async () => {
    mount([xixHere, xiNamed, plain]);
    fireEvent.click(await screen.findByText('Standard 12'));
    fireEvent.click(await screen.findByTestId('appendix-folder-toggle-12.d-XI'));
    const row = within(screen.getByTestId('appendix-folder-12.d-XI')).getByTestId('file-link-row-c8');
    expect(row.textContent).toMatch(/Filed under 11\.d — linked here too/);
  });

  it('NEGATIVE: a file with no appendix is under "Other files", not in any folder', async () => {
    mount([xixHere, plain]);
    fireEvent.click(await screen.findByText('Standard 12'));
    const other = await screen.findByTestId('loose-heading-12.d');
    expect(other.textContent).toMatch(/Other files \(not part of an appendix\)/);
    expect(screen.getByTestId('file-row-pl')).toBeTruthy();
    for (const l of ['XI', 'XVIII', 'XIX']) expect(within(screen.getByTestId(`appendix-folder-12.d-${l}`)).queryByTestId('file-row-pl')).toBeNull();
  });

  it('NEGATIVE: an answer that cites no appendix and has no files gets no section (12.h)', async () => {
    mount([xixHere, plain]);
    fireEvent.click(await screen.findByText('Standard 12'));
    await screen.findByTestId('appendix-folder-12.d-XIX');
    expect(document.getElementById('file-spec-12-h')).toBeNull();
  });

  // Kennesaw Dec 10: Appendix IX is the CSHSE Baccalaureate Matrix (retired by the
  // board). The file IS in the library (tagged excluded) — the folder must say so.
  const apsIX = [...appendices, { appendix: 9, label: 'IX', title: 'Appendix IX — CSHSE Baccalaureate Matrix', citedIn: ['12.h'] }];
  const matrixFile = doc('mx', 'APPENDIX IX CSHSE Baccalaureate Matrix.xlsx', { tags: ['excluded:curriculum-matrix'] });

  it('POSITIVE: a cited appendix that is the excluded curriculum matrix shows the kept file, not "no file yet"', async () => {
    mount([xixHere, plain, matrixFile], insights, apsIX);
    fireEvent.click(await screen.findByText('Standard 12'));
    const head = await screen.findByTestId('appendix-folder-matrix-12.h-IX');
    expect(head.textContent).toMatch(/1 file · curriculum matrix, kept but not reviewed/);
    expect(screen.queryByTestId('appendix-folder-empty-12.h-IX')).toBeNull();
    fireEvent.click(screen.getByTestId('appendix-folder-toggle-12.h-IX'));
    const folder = screen.getByTestId('appendix-folder-12.h-IX');
    expect(within(folder).getByTestId('appendix-folder-matrix-note-12.h-IX').textContent).toMatch(/no longer reviews the\s+curriculum matrix/);
    expect(within(folder).getByText('APPENDIX IX CSHSE Baccalaureate Matrix.xlsx')).toBeTruthy();
  });

  it('NEGATIVE: an excluded matrix named for ANOTHER appendix does not fill IX; IX still says no file yet', async () => {
    const other = doc('m2', 'APPENDIX X Old Curriculum Matrix.xlsx', { tags: ['excluded:curriculum-matrix'] });
    mount([xixHere, plain, other], insights, apsIX);
    fireEvent.click(await screen.findByText('Standard 12'));
    const empty = await screen.findByTestId('appendix-folder-empty-12.h-IX');
    expect(empty.textContent).toMatch(/cited, but no file in the library yet/);
    expect(screen.queryByTestId('appendix-folder-matrix-12.h-IX')).toBeNull();
  });

  // Kennesaw Dec 10: "files not cited in the text should not be listed under that standard".
  const apsV = [...appendices, { appendix: 5, label: 'V', title: 'Appendix V — Internship Manual', citedIn: ['11.d'] }];
  const vFile = doc('v2', 'APPENDIX V 2 Internship Education Manual.pdf', { standardCode: '12', specCode: 'h' });
  const orphan = doc('o1', 'APPENDIX XXV Old Brochure.pdf', { standardCode: '12', specCode: 'h' });

  it('POSITIVE: a file filed under an answer that does not cite its appendix is NOT listed there, only under the citing answer', async () => {
    mount([xixHere, vFile], [...insights, ins('v2', 5, 'V', '12.h', ['11.d'])], apsV);
    fireEvent.click(await screen.findByText('Standard 11'));
    fireEvent.click(await screen.findByText('Standard 12'));
    fireEvent.click(await screen.findByTestId('appendix-folder-toggle-11.d-V'));
    expect(within(screen.getByTestId('appendix-folder-11.d-V')).getByTestId('file-link-row-v2')).toBeTruthy();
    expect(document.getElementById('file-spec-12-h')).toBeNull(); // nothing else under 12.h → no section at all
    expect(screen.queryByTestId('appendix-folder-12.h-V')).toBeNull();
  });

  it('NEGATIVE: a file whose appendix no answer cites stays where it is filed (never disappears)', async () => {
    mount([xixHere, orphan], [...insights, ins('o1', 25, 'XXV', '12.h', [])]);
    fireEvent.click(await screen.findByText('Standard 12'));
    const toggle = await screen.findByTestId('appendix-folder-toggle-12.h-XXV');
    expect(toggle.textContent).toMatch(/not cited in this answer/);
    fireEvent.click(toggle);
    expect(within(screen.getByTestId('appendix-folder-12.h-XXV')).getByTestId('file-row-o1')).toBeTruthy();
  });

  // Kennesaw Dec 10: "there is no way to see what files are listed in the introduction".
  const mapK = doc('m1', 'APPENDIX I 1 KENNESAW CAMPUS MAP.pdf', { standardCode: '12', specCode: 'd' });
  const mapM = doc('m2', 'APPENDIX I 2 MARIETTA CAMPUS MAP.pdf', { standardCode: '12', specCode: 'd' });
  const introIns = { appendices: [{ appendix: 1, label: 'I', title: 'Appendix I — Required Introductory Material' }], files: [{ id: 'm1', appendix: 1 }, { id: 'm2', appendix: 1 }] };

  it('POSITIVE: the Introduction section shows an Appendix I folder holding the files the introduction cites', async () => {
    mount([xixHere, plain, mapK, mapM], [...insights, ins('m1', 1, 'I', '12.d', []), ins('m2', 1, 'I', '12.d', [])], appendices, introIns);
    fireEvent.click(await screen.findByText('Introduction'));
    expect(screen.getByTestId('intro-count').textContent).toMatch(/1 appendix folder · 2 files/);
    fireEvent.click(screen.getByTestId('appendix-folder-toggle-introduction-I'));
    const folder = screen.getByTestId('appendix-folder-introduction-I');
    expect(within(folder).getByText('APPENDIX I 1 KENNESAW CAMPUS MAP.pdf')).toBeTruthy();
    expect(within(folder).getByText('APPENDIX I 2 MARIETTA CAMPUS MAP.pdf')).toBeTruthy();
    expect(within(folder).queryByText('Advisory Board Minutes.pdf')).toBeNull();
  });

  it('NEGATIVE: an introduction that cites no appendix (and has no files) shows no Introduction section', async () => {
    mount([xixHere, plain], insights, appendices, { appendices: [], files: [] });
    await screen.findByText('Standard 12');
    expect(screen.queryByTestId('file-library-introduction')).toBeNull();
  });

  it('NEGATIVE: a cited appendix with no file yet says so', async () => {
    mount([xixHere, plain], insights, appendices, { appendices: [{ appendix: 1, label: 'I', title: 'Appendix I' }], files: [] });
    fireEvent.click(await screen.findByText('Introduction'));
    expect(screen.getByTestId('appendix-folder-empty-introduction-I').textContent).toMatch(/no file in the library yet/);
  });
});
