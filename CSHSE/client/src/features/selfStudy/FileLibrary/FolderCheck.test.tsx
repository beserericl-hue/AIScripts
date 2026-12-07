/**
 * "Check a folder against the library": only path + size are sent for the
 * check (no upload); the three lists render; "Upload these N files" sends ONLY
 * the missing files through the normal folder upload.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';

vi.mock('../../../services/api', () => ({ api: { post: vi.fn() } }));
vi.mock('../Editor/bulkEvidenceUpload', async (orig) => ({
  ...(await orig<any>()),
  uploadEvidenceInBatches: vi.fn(async (_s: string, entries: any[]) => ({ rows: [], skipped: [], count: entries.length, failedBatches: 0 })),
}));
import { api } from '../../../services/api';
import { uploadEvidenceInBatches } from '../Editor/bulkEvidenceUpload';
import { FolderCheck } from './FolderCheck';

const file = (path: string, bytes: number) => {
  const f = new File([new Uint8Array(bytes)], path.split('/').pop()!);
  Object.defineProperty(f, 'webkitRelativePath', { value: path });
  return f;
};

beforeEach(() => {
  (api.post as any).mockReset();
  (uploadEvidenceInBatches as any).mockClear();
});

describe('FolderCheck', () => {
  it('lists present / missing / library-only and uploads only the missing files (positive)', async () => {
    (api.post as any).mockResolvedValue({ data: {
      present: [{ path: 'KSU/APPENDIX XVI/Podcast_Final_Rubric.docx', size: 10, match: { id: 'f1', name: 'APPENDIX XVI Podcast_Final_Rubric.docx', standardCode: '16', specCode: 'c' } }],
      missing: [{ path: 'KSU/APPENDIX XVI/New lecture.pptx', size: 20 }],
      notInFolder: [{ id: 'o1', name: 'Old brochure.pdf', size: 5, standardCode: '1', specCode: 'a' }],
    } });
    const onUploaded = vi.fn();
    render(<FolderCheck submissionId="s1" onUploaded={onUploaded} />);
    const input = screen.getByTestId('folder-check-input');
    fireEvent.change(input, { target: { files: [file('KSU/APPENDIX XVI/Podcast_Final_Rubric.docx', 10), file('KSU/APPENDIX XVI/New lecture.pptx', 20), file('KSU/.DS_Store', 1)] } });
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/submissions/s1/evidence-library/compare-folder', {
      files: [{ path: 'KSU/APPENDIX XVI/Podcast_Final_Rubric.docx', size: 10 }, { path: 'KSU/APPENDIX XVI/New lecture.pptx', size: 20 }],
    }));
    expect((await screen.findByTestId('folder-check-present')).textContent).toMatch(/Already in the library \(1\).*filed under 16\.c/);
    expect(screen.getByTestId('folder-check-missing').textContent).toMatch(/Missing from the library \(1\).*New lecture\.pptx/);
    expect(screen.getByTestId('folder-check-not-in-folder').textContent).toMatch(/Old brochure\.pdf/);
    expect(uploadEvidenceInBatches).not.toHaveBeenCalled(); // the check itself uploads nothing
    fireEvent.click(screen.getByTestId('folder-check-upload'));
    await waitFor(() => expect(uploadEvidenceInBatches).toHaveBeenCalledTimes(1));
    const sent = (uploadEvidenceInBatches as any).mock.calls[0][1];
    expect(sent.map((e: any) => e.path)).toEqual(['KSU/APPENDIX XVI/New lecture.pptx']);
    await waitFor(() => expect(onUploaded).toHaveBeenCalled());
  });

  it('nothing missing → no upload button; a failed check shows the error (negative)', async () => {
    (api.post as any).mockResolvedValueOnce({ data: { present: [{ path: 'a.pdf', size: 1, match: { id: 'x', name: 'a.pdf' } }], missing: [], notInFolder: [], allGood: true } });
    render(<FolderCheck submissionId="s1" />);
    fireEvent.change(screen.getByTestId('folder-check-input'), { target: { files: [file('F/a.pdf', 1)] } });
    const verdict = await screen.findByTestId('folder-check-verdict');
    expect(verdict.getAttribute('data-verdict')).toBe('ok');
    expect(verdict.textContent).toMatch(/All 1 files in this folder are in the library\. No duplicates/);
    expect(screen.queryByTestId('folder-check-upload')).toBeNull();

    (api.post as any).mockRejectedValueOnce({ response: { data: { error: 'boom' } } });
    fireEvent.change(screen.getByTestId('folder-check-input'), { target: { files: [file('F/b.pdf', 1)] } });
    expect((await screen.findByTestId('folder-check-status')).textContent).toMatch(/Could not check the folder: boom/);
  });

  it('Monica\'s check: different versions, duplicates and a lost replacement are reported, and a different version is NEVER uploaded', async () => {
    (api.post as any).mockResolvedValue({ data: {
      present: [{ path: 'KSU/APPENDIX 4/Syllabus.pdf', size: 500, match: { id: 's', name: 'Syllabus.pdf' } }],
      missing: [{ path: 'KSU/APPENDIX XVI/New.pptx', size: 20 }],
      changed: [{ path: 'KSU/APPENDIX III/Minutes.docx', size: 2000, library: { id: 'm', name: 'Minutes.docx', size: 1000, standardCode: '3', specCode: 'b' } }],
      folderDuplicates: [{ name: 'Syllabus.pdf', size: 500, paths: ['KSU/APPENDIX 4/Syllabus.pdf', 'KSU/APPENDIX 10/Syllabus.pdf'] }],
      libraryDuplicates: [{ id: 'd', name: 'APPENDIX XVI Syllabus.pdf', duplicateOf: { id: 's', name: 'Syllabus.pdf' } }],
      replaced: [{ id: 'r', name: 'Learning Contract.pdf', size: 300, identical: false, current: { id: 'c', name: 'Learning Contract.pdf', size: 900 } }],
      notInFolder: [], allGood: false,
    } });
    render(<FolderCheck submissionId="s1" />);
    fireEvent.change(screen.getByTestId('folder-check-input'), { target: { files: [
      file('KSU/APPENDIX 4/Syllabus.pdf', 500), file('KSU/APPENDIX 10/Syllabus.pdf', 500), file('KSU/APPENDIX XVI/New.pptx', 20), file('KSU/APPENDIX III/Minutes.docx', 2000),
    ] } });
    const verdict = await screen.findByTestId('folder-check-verdict');
    expect(verdict.getAttribute('data-verdict')).toBe('issues');
    expect(verdict.textContent).toMatch(/1 missing.*1 with a different version.*1 duplicated in your folder.*1 duplicate in the library.*1 library file was replaced by a different file/);
    expect(screen.getByTestId('folder-check-changed').textContent).toMatch(/not uploaded automatically.*Minutes\.docx/s);
    expect(screen.getByTestId('folder-check-folder-duplicates').textContent).toMatch(/APPENDIX 10\/Syllabus\.pdf/);
    expect(screen.getByTestId('folder-check-replaced').textContent).toMatch(/replaced by a DIFFERENT file/);
    fireEvent.click(screen.getByTestId('folder-check-upload'));
    await waitFor(() => expect(uploadEvidenceInBatches).toHaveBeenCalledTimes(1));
    expect((uploadEvidenceInBatches as any).mock.calls[0][1].map((e: any) => e.path)).toEqual(['KSU/APPENDIX XVI/New.pptx']);
  });
});
