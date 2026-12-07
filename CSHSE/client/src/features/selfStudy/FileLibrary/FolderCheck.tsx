/**
 * "Check a folder against the library" (Kennesaw, 2026-12-07). The coordinator
 * picks a local folder; only each file's relative path + size are sent (the
 * files themselves are NOT uploaded for the check). The server compares them
 * with the library (same size + same name, ignoring an "APPENDIX XVI " prefix or
 * " (1)" suffix) and the result is shown as three lists. The missing files can
 * then be uploaded through the normal folder upload (bulk-evidence) path.
 */
import React, { useRef, useState } from 'react';
import { FolderSearch, Loader2, Upload, X } from 'lucide-react';
import { api } from '../../../services/api';
import { entriesFromFileList, uploadEvidenceInBatches, type EvidenceEntry } from '../Editor/bulkEvidenceUpload';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

interface LibRef { id: string; name: string; standardCode?: string; specCode?: string }
export interface FolderCheckResult {
  present: Array<{ path: string; size: number; match: LibRef }>;
  missing: Array<{ path: string; size: number; sameNameDifferentSize?: LibRef }>;
  notInFolder: Array<LibRef & { size: number; sourcePath?: string }>;
}

const where = (r?: LibRef) => (r?.standardCode ? ` (filed under ${r.standardCode}${r.specCode ? `.${r.specCode}` : ''})` : ' (unassigned)');

export function FolderCheck({ submissionId, onUploaded }: { submissionId: string; onUploaded?: () => void }): JSX.Element {
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [entries, setEntries] = useState<EvidenceEntry[]>([]);
  const [result, setResult] = useState<FolderCheckResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');

  const check = async (list: FileList | null) => {
    const picked = entriesFromFileList(list);
    if (inputRef.current) inputRef.current.value = '';
    if (!picked.length) return;
    setBusy(true);
    setStatus(`Comparing ${picked.length} file${picked.length === 1 ? '' : 's'} with the library…`);
    setResult(null);
    try {
      const res = await api.post(`${API_BASE}/submissions/${submissionId}/evidence-library/compare-folder`, {
        files: picked.map((e) => ({ path: e.path, size: e.file.size })),
      });
      setEntries(picked);
      setResult(res.data as FolderCheckResult);
      setStatus('');
    } catch (err: any) {
      setStatus(`Could not check the folder: ${err?.response?.data?.error || err?.message || 'unknown error'}`);
    } finally {
      setBusy(false);
    }
  };

  const uploadMissing = async () => {
    if (!result) return;
    const want = new Set(result.missing.map((m) => m.path));
    const toSend = entries.filter((e) => want.has(e.path));
    if (!toSend.length) return;
    setBusy(true);
    setStatus(`Uploading ${toSend.length} file${toSend.length === 1 ? '' : 's'}…`);
    try {
      const out = await uploadEvidenceInBatches(submissionId, toSend, (done, total) => setStatus(`Uploaded ${done} of ${total}…`));
      setStatus(`Uploaded ${out.count} file${out.count === 1 ? '' : 's'}${out.failedBatches ? ` — ${out.failedBatches} batch(es) failed, check the folder again to retry` : ''}. Files in an appendix folder were filed with the answers that cite that appendix.`);
      setResult(null);
      onUploaded?.();
    } catch (err: any) {
      setStatus(`Upload failed: ${err?.response?.data?.error || err?.message || 'unknown error'}`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        data-testid="folder-check-button"
        onClick={() => inputRef.current?.click()}
        disabled={busy}
        title="Pick a folder on your computer and see which of its files are already in the library. Your files are not uploaded for the check."
        className="flex items-center gap-2 px-3 py-2 text-sm bg-white border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50 transition-colors whitespace-nowrap disabled:opacity-50"
      >
        {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <FolderSearch className="w-4 h-4 flex-shrink-0" />}
        Check a folder against the library
      </button>
      <input
        ref={inputRef}
        type="file"
        multiple
        className="hidden"
        data-testid="folder-check-input"
        // @ts-expect-error — non-standard folder-pick attributes
        webkitdirectory=""
        directory=""
        onChange={(e) => void check(e.target.files)}
      />
      {(result || status) && (
        <div className="fixed inset-x-0 top-24 z-40 mx-auto w-[min(900px,95vw)] max-h-[75vh] overflow-y-auto rounded-lg border border-gray-300 bg-white p-4 shadow-xl" data-testid="folder-check-panel">
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-gray-800">Folder check</h3>
            <button type="button" onClick={() => { setResult(null); setStatus(''); }} className="p-1 text-gray-500 hover:text-gray-800" aria-label="Close">
              <X className="w-4 h-4" />
            </button>
          </div>
          {status && <p className="mb-2 text-xs text-gray-700" data-testid="folder-check-status">{status}</p>}
          {result && (
            <div className="space-y-3 text-xs">
              <section data-testid="folder-check-missing">
                <div className="mb-1 flex items-center gap-2">
                  <span className="font-semibold text-amber-800">Missing from the library ({result.missing.length})</span>
                  {result.missing.length > 0 && (
                    <button
                      type="button"
                      data-testid="folder-check-upload"
                      onClick={() => void uploadMissing()}
                      disabled={busy}
                      className="inline-flex items-center gap-1 rounded bg-teal-600 px-2 py-0.5 font-medium text-white hover:bg-teal-700 disabled:opacity-50"
                    >
                      <Upload className="w-3 h-3" /> Upload these {result.missing.length} file{result.missing.length === 1 ? '' : 's'}
                    </button>
                  )}
                </div>
                <ul className="ml-3 list-disc text-gray-700">
                  {result.missing.map((m) => (
                    <li key={m.path}>
                      {m.path}
                      {m.sameNameDifferentSize && (
                        <span className="text-amber-700"> — a file with this name but a different size is in the library: “{m.sameNameDifferentSize.name}”{where(m.sameNameDifferentSize)}</span>
                      )}
                    </li>
                  ))}
                </ul>
              </section>
              <section data-testid="folder-check-present">
                <div className="mb-1 font-semibold text-emerald-800">Already in the library ({result.present.length})</div>
                <ul className="ml-3 list-disc text-gray-700">
                  {result.present.map((p) => (
                    <li key={p.path}>{p.path} <span className="text-gray-500">→ “{p.match.name}”{where(p.match)}</span></li>
                  ))}
                </ul>
              </section>
              <section data-testid="folder-check-not-in-folder">
                <div className="mb-1 font-semibold text-gray-700">In the library but not in this folder ({result.notInFolder.length})</div>
                <ul className="ml-3 list-disc text-gray-600">
                  {result.notInFolder.map((f) => (
                    <li key={f.id}>{f.name}{where(f)}</li>
                  ))}
                </ul>
              </section>
            </div>
          )}
        </div>
      )}
    </>
  );
}

export default FolderCheck;
