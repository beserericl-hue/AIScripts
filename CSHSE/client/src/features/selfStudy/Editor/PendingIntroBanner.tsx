import { useState } from 'react';
import { Inbox, Loader2 } from 'lucide-react';
import { useAIImportStore } from '../../../store/aiImportStore';

/**
 * Kennesaw 2026-12-02 ("the Intro has not uploaded … the section is empty"):
 * imported Introduction sections wait in Review until they are approved, but
 * the Introduction tab gave no hint of that. When the document introduction
 * has unapproved imported sections, say so here and offer to bring them in.
 */
export function pendingDocumentIntroIds(
  introductions: Record<string, { items?: any[] }> | null | undefined,
  approvedIds: string[]
): string[] {
  const approved = new Set(approvedIds || []);
  const items = (introductions || {})['document']?.items || [];
  return items
    .filter((it: any) => it?.sectionId && !approved.has(it.sectionId))
    .filter((it: any) => String(it.snippet || it.htmlSnippet || '').replace(/<[^>]+>/g, '').trim().length > 0)
    .map((it: any) => String(it.sectionId));
}

export function PendingIntroBanner(props: { hasIntroduction: boolean; onOpenReview: () => void }) {
  const introductions = useAIImportStore((s) => s.introductions);
  const approvedIds = useAIImportStore((s) => s.approvedIds);
  const persistApprovedIds = useAIImportStore((s) => s.persistApprovedIds);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const pending = pendingDocumentIntroIds(introductions as any, approvedIds);
  if (!pending.length) return null;

  const bringIn = async () => {
    setBusy(true);
    setError(null);
    const ok = await persistApprovedIds([...approvedIds, ...pending]);
    setBusy(false);
    if (!ok) setError('Could not bring the sections in — please try again, or approve them in Review.');
  };

  const n = pending.length;
  return (
    <div className="mb-4 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" data-testid="pending-intro-banner" role="status">
      <div className="flex items-start gap-2">
        <Inbox className="mt-0.5 h-4 w-4 flex-shrink-0" aria-hidden />
        <div className="flex-1">
          <p className="font-medium">
            {props.hasIntroduction
              ? `${n} more imported Introduction section${n === 1 ? ' is' : 's are'} waiting in Review.`
              : `Your imported Introduction (${n} section${n === 1 ? '' : 's'}) is waiting in Review.`}
          </p>
          <p className="mt-0.5 text-amber-800">
            Imported text appears here once it is approved. Bring {n === 1 ? 'it' : 'them all'} in now, or check {n === 1 ? 'it' : 'each one'} in Review first.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              onClick={bringIn}
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-md bg-cshse-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-cshse-700 disabled:opacity-60"
              data-testid="pending-intro-approve"
            >
              {busy && <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />}
              {busy ? 'Bringing in…' : `Bring ${n === 1 ? 'it' : `all ${n}`} into the Introduction`}
            </button>
            <button
              type="button"
              onClick={props.onOpenReview}
              className="rounded-md border border-amber-400 bg-white px-3 py-1.5 text-xs font-medium text-amber-900 hover:bg-amber-100"
              data-testid="pending-intro-open-review"
            >
              Open in Review
            </button>
          </div>
          {error && <p className="mt-2 text-xs text-red-700">{error}</p>}
        </div>
      </div>
    </div>
  );
}
