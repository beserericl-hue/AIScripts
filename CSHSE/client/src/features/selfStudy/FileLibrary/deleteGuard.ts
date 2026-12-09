import { api } from '../../../services/api';

/** "11.a" → "11.a", "11" → "Standard 11", "introduction" → "Introduction". */
const label = (k: string) => (k === 'introduction' ? 'Introduction' : k.includes('.') ? k : `Standard ${k}`);

/** The warning shown before deleting a file the server reports as used elsewhere (409 FILE_IN_USE). */
export function inUseWarning(title: string, usage: { filedUnder?: string | null; linkedTo?: string[]; linkedFiles?: string[] }): string {
  const lines: string[] = [];
  if (usage.filedUnder) lines.push(`Filed under: ${label(usage.filedUnder)}`);
  if (usage.linkedTo?.length) lines.push(`Also shows under: ${usage.linkedTo.map(label).join(', ')}`);
  if (usage.linkedFiles?.length) lines.push(`Files linked to it: ${usage.linkedFiles.join(', ')}`);
  return (
    `"${title}" is used in other places:\n\n${lines.join('\n')}\n\n` +
    'Deleting it removes the file from ALL of them.\n' +
    'To take it away from one answer only, open the File Library and use "Remove from …": the file stays.\n\n' +
    'Delete the file everywhere?'
  );
}

/**
 * DELETE a library file. If the server refuses because the file is used in
 * other places, show where and delete only on a second, explicit OK.
 * Resolves false when the user kept the file.
 */
export async function deleteEvidenceGuarded(apiBase: string, submissionId: string, evidenceId: string, title: string): Promise<boolean> {
  const url = `${apiBase}/submissions/${submissionId}/evidence/${evidenceId}`;
  try {
    await api.delete(url);
    return true;
  } catch (err: any) {
    const body = err?.response?.data;
    if (err?.response?.status !== 409 || body?.code !== 'FILE_IN_USE') throw err;
    if (!window.confirm(inUseWarning(title, body.usage || {}))) return false;
    await api.delete(`${url}?confirm=in-use`);
    return true;
  }
}
