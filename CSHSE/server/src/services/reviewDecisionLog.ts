/**
 * Approval history (2026-12-06) — every Review decision is written to the
 * append-only audit log, one entry per item, under the user who made it:
 *
 *   review.approved      a draft / appendix / CV / intro item was approved
 *   review.unapproved    an approval was taken back
 *   review.discarded     an item was set aside (incl. "Finish review")
 *   review.undiscarded   a set-aside item was restored
 *
 * Entries carry the submission, the item (targetId = sectionId) and a payload
 * describing it (kind, spec, label, how it was done), so the log answers
 * "what did this person approve, when" (indexed by actorId + timestamp) and
 * "who approved / un-approved this item" (indexed by submissionId + targetId).
 * An impersonating superuser is recorded as the true actor (recordAuditEvents).
 *
 * Logging never blocks or fails the decision itself.
 */
import { recordAuditEvents } from './auditLog';
import type { AuditAction } from '../models/AuditLogEntry';

export type ReviewDecisionVia =
  | 'approve'          // single Approve / un-approve click (set-approved or /review/approve)
  | 'approve-many'     // Approve all / Un-approve all (many items in one request)
  | 'discard'          // single set-aside / restore
  | 'finish-review'    // "Finish review — exclude remaining"
  | 'clear-item'       // item removed from the Review
  | 'system';          // a server-side repair on the user's behalf

export interface ReviewItemInfo {
  kind: string;
  spec?: string;
  label: string;
}

/** Describe every Review item by sectionId (kind, spec, label). */
export function describeReviewItems(state: any): Map<string, ReviewItemInfo> {
  const out = new Map<string, ReviewItemInfo>();
  const clip = (s: any) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  for (const [key, b] of Object.entries(state?.buckets || {}) as Array<[string, any]>) {
    for (const kind of ['narratives', 'evidenceText', 'evidenceFiles']) {
      for (const it of b?.[kind] || []) {
        if (it?.sectionId) out.set(it.sectionId, { kind: kind === 'narratives' ? 'narrative' : kind, spec: key, label: clip(it.customLabel || it.heading || it.snippet) });
      }
    }
  }
  for (const [key, ib] of Object.entries(state?.introductions || {}) as Array<[string, any]>) {
    for (const it of ib?.items || []) {
      if (it?.sectionId) out.set(it.sectionId, { kind: 'introduction', spec: key, label: clip(it.customLabel || it.heading || it.snippet) });
    }
  }
  for (const c of state?.cvs || []) {
    if (c?.sectionId) out.set(c.sectionId, { kind: 'cv', spec: c.resolvedStd ? `${c.resolvedStd}${c.resolvedSpec ? '.' + c.resolvedSpec : ''}` : undefined, label: clip(`${c.facultyName || 'Faculty'} — CV`) });
  }
  for (const e of state?.evidenceDocs || []) {
    if (e?.sectionId) out.set(e.sectionId, { kind: e.docSubKind || 'paper', spec: e.resolvedStd ? `${e.resolvedStd}${e.resolvedSpec ? '.' + e.resolvedSpec : ''}` : undefined, label: clip(e.title || e.fileName) });
  }
  for (const t of state?.tags || []) {
    if (t?.sectionId) out.set(t.sectionId, { kind: 'unplaced', label: clip(t.heading || t.fullText) });
  }
  return out;
}

export interface ReviewDecisionSnapshot {
  approvedIds?: string[];
  discardedIds?: string[];
}

export interface ReviewActor {
  id: string;
  role: string;
  name: string;
}

export function actorFromRequest(req: any): ReviewActor {
  const u = req?.user || {};
  const name = u.name || `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.email || 'unknown';
  return { id: String(u.id), role: String(u.role || ''), name };
}

/** Diff two snapshots and write one audit entry per changed item. Returns the count written. */
export async function logReviewDecisions(opts: {
  actor: ReviewActor;
  submissionId: string;
  state: any;
  before: ReviewDecisionSnapshot;
  after: ReviewDecisionSnapshot;
  via?: ReviewDecisionVia;
  /** Item descriptions taken before the items left the state (clear-item). */
  items?: Map<string, ReviewItemInfo>;
}): Promise<number> {
  try {
    if (!opts.actor?.id || opts.actor.id === 'undefined') return 0;
    const set = (a?: string[]) => new Set((a || []).filter((x) => typeof x === 'string'));
    const ba = set(opts.before.approvedIds), aa = set(opts.after.approvedIds);
    const bd = set(opts.before.discardedIds), ad = set(opts.after.discardedIds);
    const changes: Array<{ action: AuditAction; id: string }> = [];
    for (const id of aa) if (!ba.has(id)) changes.push({ action: 'review.approved', id });
    for (const id of ba) if (!aa.has(id)) changes.push({ action: 'review.unapproved', id });
    for (const id of ad) if (!bd.has(id)) changes.push({ action: 'review.discarded', id });
    for (const id of bd) if (!ad.has(id)) changes.push({ action: 'review.undiscarded', id });
    if (!changes.length) return 0;
    const info = opts.items || describeReviewItems(opts.state);
    const via: ReviewDecisionVia = opts.via || (changes.length > 1 ? 'approve-many' : 'approve');
    const batchSize = changes.length;
    await recordAuditEvents(changes.map((c) => {
      const it = info.get(c.id);
      return {
        action: c.action,
        actor: opts.actor,
        targetType: 'review_item' as const,
        targetId: c.id,
        submissionId: opts.submissionId,
        payload: { kind: it?.kind || 'unknown', spec: it?.spec, label: it?.label || '', via, batchSize },
      };
    }));
    return changes.length;
  } catch (err) {
    console.error('[reviewDecisionLog] failed (decision kept):', err);
    return 0;
  }
}
