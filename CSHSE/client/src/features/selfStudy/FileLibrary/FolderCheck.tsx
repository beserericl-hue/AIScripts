/**
 * "Check a folder against the library" (Kennesaw, 2026-12-07). The coordinator
 * picks a local folder; only each file's relative path + size are sent (the
 * files themselves are NOT uploaded for the check). The server compares them
 * with the library (same size + same name, ignoring an "APPENDIX XVI " prefix or
 * " (1)" suffix). Kennesaw (Monica): open the ROOT folder and verify every file
 * was imported — no duplicates, no replacements. The result leads with a
 * verdict, then: missing (upload them), different versions (same name, other
 * size — never uploaded automatically), duplicates in the folder / library,
 * files a later upload replaced, and what is only in the library.
 */
import React, { useRef, useState } from 'react';
import { FolderSearch, Loader2, Upload, X } from 'lucide-react';
import { api } from '../../../services/api';
import { entriesFromFileList, uploadEvidenceInBatches, type EvidenceEntry } from '../Editor/bulkEvidenceUpload';

const API_BASE = import.meta.env.VITE_API_URL || '/api';

interface LibRef { id: string; name: string; standardCode?: string; specCode?: string }
export interface FolderCheckResult {
  present: Array<{ path: string; size: number; match: LibRef }>;
  missing: Array<{ path: string; size: number }>;
  changed?: Array<{ path: string; size: number; library: LibRef & { size: number } }>;
  folderDuplicates?: Array<{ name: string; size: number; paths: string[] }>;
  libraryDuplicates?: Array<LibRef & { duplicateOf: LibRef }>;
  replaced?: Array<LibRef & { size: number; identical: boolean; current?: LibRef & { size: number } }>;
  notInFolder: Array<LibRef & { size: number; sourcePath?: string }>;
  allGood?: boolean;
}

const kb = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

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
              {(() => {
                const changed = result.changed || [];
                const fdup = result.folderDuplicates || [];
                const ldup = result.libraryDuplicates || [];
                const lost = (result.replaced || []).filter((r) => !r.identical);
                const total = result.present.length + result.missing.length + changed.length;
                return result.allGood ? (
                  <div data-testid="folder-check-verdict" data-verdict="ok" className="rounded border border-emerald-300 bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
                    ✓ All {total} files in this folder are in the library. No duplicates, and no file was replaced by a different one.
                  </div>
                ) : (
                  <div data-testid="folder-check-verdict" data-verdict="issues" className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
                    {result.present.length} of {total} files are in the library.
                    {result.missing.length > 0 && <> {result.missing.length} missing.</>}
                    {changed.length > 0 && <> {changed.length} with a different version in the library.</>}
                    {fdup.length > 0 && <> {fdup.length} duplicated in your folder.</>}
                    {ldup.length > 0 && <> {ldup.length} duplicate{ldup.length === 1 ? '' : 's'} in the library.</>}
                    {lost.length > 0 && <> {lost.length} library file{lost.length === 1 ? ' was' : 's were'} replaced by a different file.</>}
                    {' '}Details below.
                  </div>
                );
              })()}
              {result.missing.length > 0 && (
                <section data-testid="folder-check-missing">
                  <div className="mb-1 flex items-center gap-2">
                    <span className="font-semibold text-amber-800">Missing from the library ({result.missing.length})</span>
                    <button
                      type="button"
                      data-testid="folder-check-upload"
                      onClick={() => void uploadMissing()}
                      disabled={busy}
                      className="inline-flex items-center gap-1 rounded bg-teal-600 px-2 py-0.5 font-medium text-white hover:bg-teal-700 disabled:opacity-50"
                    >
                      <Upload className="w-3 h-3" /> Upload these {result.missing.length} file{result.missing.length === 1 ? '' : 's'}
                    </button>
                  </div>
                  <ul className="ml-3 list-disc text-gray-700">
                    {result.missing.map((m) => <li key={m.path}>{m.path}</li>)}
                  </ul>
                </section>
              )}
              {(result.changed || []).length > 0 && (
                <section data-testid="folder-check-changed">
                  <div className="mb-1 font-semibold text-amber-800">Different version in the library ({result.changed!.length})</div>
                  <p className="mb-1 text-gray-600">Same name, different size. These are not uploaded automatically, so nothing is replaced. To use your folder’s copy, upload it from the file’s row in the library.</p>
                  <ul className="ml-3 list-disc text-gray-700">
                    {result.changed!.map((c) => (
                      <li key={c.path}>{c.path} ({kb(c.size)}) <span className="text-gray-500">≠ “{c.library.name}” ({kb(c.library.size)}){where(c.library)}</span></li>
                    ))}
                  </ul>
                </section>
              )}
              {(result.folderDuplicates || []).length > 0 && (
                <section data-testid="folder-check-folder-duplicates">
                  <div className="mb-1 font-semibold text-amber-800">The same file appears more than once in your folder ({result.folderDuplicates!.length})</div>
                  <ul className="ml-3 list-disc text-gray-700">
                    {result.folderDuplicates!.map((d) => <li key={d.paths.join('|')}>{d.name} ({kb(d.size)}): {d.paths.join(' · ')}</li>)}
                  </ul>
                </section>
              )}
              {(result.libraryDuplicates || []).length > 0 && (
                <section data-testid="folder-check-library-duplicates">
                  <div className="mb-1 font-semibold text-amber-800">Duplicates in the library ({result.libraryDuplicates!.length})</div>
                  <p className="mb-1 text-gray-600">Each row has a “Delete duplicate” button in the library list.</p>
                  <ul className="ml-3 list-disc text-gray-700">
                    {result.libraryDuplicates!.map((d) => <li key={d.id}>“{d.name}”{where(d)} duplicates “{d.duplicateOf.name}”{where(d.duplicateOf)}</li>)}
                  </ul>
                </section>
              )}
              {(result.replaced || []).length > 0 && (
                <section data-testid="folder-check-replaced">
                  <div className="mb-1 font-semibold text-gray-800">Replaced by a later upload ({result.replaced!.length})</div>
                  <ul className="ml-3 list-disc text-gray-700">
                    {result.replaced!.map((r) => (
                      <li key={r.id} className={r.identical ? '' : 'text-red-700'}>
                        “{r.name}”{where(r)} ({kb(r.size)}) —{' '}
                        {r.identical
                          ? 'replaced by an identical copy (same size); nothing was lost.'
                          : r.current
                          ? `replaced by a DIFFERENT file (${kb(r.current.size)}). The older file is hidden from the library; ask CSHSE support to restore it if it is still needed.`
                          : 'replaced; the newer file is no longer in the library.'}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
              <details data-testid="folder-check-present">
                <summary className="cursor-pointer font-semibold text-emerald-800">Already in the library ({result.present.length})</summary>
                <ul className="ml-3 mt-1 list-disc text-gray-700">
                  {result.present.map((p) => (
                    <li key={p.path}>{p.path} <span className="text-gray-500">→ “{p.match.name}”{where(p.match)}</span></li>
                  ))}
                </ul>
              </details>
              <details data-testid="folder-check-not-in-folder">
                <summary className="cursor-pointer font-semibold text-gray-700">In the library but not in this folder ({result.notInFolder.length})</summary>
                <ul className="ml-3 mt-1 list-disc text-gray-600">
                  {result.notInFolder.map((f) => (
                    <li key={f.id}>{f.name}{where(f)}</li>
                  ))}
                </ul>
              </details>
            </div>
          )}
        </div>
      )}
    </>
  );
}

export default FolderCheck;
