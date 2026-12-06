import React from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../../../services/api';
import { Loader2, Download, RefreshCw } from 'lucide-react';

// ---------------------------------------------------------------------------
// CR-020 / Sprint 7.3 — Admin audit-trail UI.
//
// Read-only table over the AuditLogEntry collection.  Filter by user /
// action / submissionId / date range; "Approval history" preset. CSV export.
//
// Append-only is a server-side invariant; the UI surfaces no edit
// affordances at all.
// ---------------------------------------------------------------------------

export interface AuditImpersonation {
  actualName: string;
  actualRole: string;
  impersonatedRole?: string;
  impersonatedUserName?: string;
}

export interface AuditEntry {
  _id: string;
  action: string;
  actorName: string;
  actorRole: string;
  targetType: string;
  targetId: string;
  submissionId?: string;
  reason?: string;
  payload?: Record<string, unknown>;
  // CR-058 — present when the action was taken by a superuser while
  // impersonating. Names the true actor + the assumed identity.
  impersonation?: AuditImpersonation;
  timestamp: string;
}

export interface AuditActor {
  actorId: string;
  name: string;
  role: string;
  count: number;
}

/** Every Review decision (Approval history). */
export const APPROVAL_ACTIONS = 'review.approved,review.unapproved,review.discarded,review.undiscarded';

export interface AuditTrailFilter {
  action?: string;
  actorId?: string;
  submissionId?: string;
  since?: string;
  until?: string;
}

export interface AuditTrailViewProps {
  entries: AuditEntry[];
  total: number;
  isLoading: boolean;
  error?: string | null;
  filter: AuditTrailFilter;
  onChangeFilter: (patch: Partial<AuditTrailFilter>) => void;
  onRefresh: () => void;
  onExport: () => void;
  exporting?: boolean;
  /** Users in the log (with entry counts) for the User filter. */
  actors?: AuditActor[];
}

export function AuditTrailView({
  entries,
  total,
  isLoading,
  error,
  filter,
  onChangeFilter,
  onRefresh,
  onExport,
  exporting,
  actors = [],
}: AuditTrailViewProps): JSX.Element {
  const approvalsOnly = filter.action === APPROVAL_ACTIONS;
  return (
    <div data-testid="audit-trail" className="mx-auto max-w-6xl p-6">
      <header className="mb-3 border-b border-slate-200 pb-3">
        <h1 className="text-xl font-semibold text-slate-900">Audit trail</h1>
        <p className="text-sm text-slate-600">
          Append-only log of every governance-relevant action — locks, submissions, final-mark changes, board decisions, comment relays, and more.
        </p>
      </header>

      <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
        <button
          type="button"
          data-testid="audit-preset-approvals"
          aria-pressed={approvalsOnly}
          onClick={() => onChangeFilter({ action: approvalsOnly ? '' : APPROVAL_ACTIONS })}
          className={`rounded border px-2 py-1 font-medium ${approvalsOnly ? 'border-emerald-600 bg-emerald-600 text-white' : 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'}`}
          title="Review decisions: approved, un-approved, set aside, restored — one row per item"
        >
          Approval history
        </button>
        <span className="text-slate-500">Pick a user to see everything they did, newest first.</span>
      </div>
      <div data-testid="audit-filters" className="mb-3 grid grid-cols-1 gap-2 rounded border border-slate-200 bg-slate-50 p-3 sm:grid-cols-2 lg:grid-cols-6">
        <label className="text-xs text-slate-700">
          User
          <select
            data-testid="audit-filter-user"
            value={filter.actorId || ''}
            onChange={(e) => onChangeFilter({ actorId: e.target.value })}
            className="mt-0.5 w-full rounded border border-slate-300 bg-white px-2 py-1 text-xs"
          >
            <option value="">All users</option>
            {actors.map((a) => (
              <option key={a.actorId} value={a.actorId}>
                {a.name} ({a.role.replace(/_/g, ' ')}) · {a.count}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-slate-700">
          Action (single or comma-list)
          <input
            data-testid="audit-filter-action"
            value={filter.action || ''}
            onChange={(e) => onChangeFilter({ action: e.target.value })}
            placeholder="e.g. board.decision_recorded"
            className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1 text-xs"
          />
        </label>
        <label className="text-xs text-slate-700">
          Submission ID
          <input
            data-testid="audit-filter-submission"
            value={filter.submissionId || ''}
            onChange={(e) => onChangeFilter({ submissionId: e.target.value })}
            placeholder="ObjectId"
            className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1 text-xs"
          />
        </label>
        <label className="text-xs text-slate-700">
          Since
          <input
            type="date"
            data-testid="audit-filter-since"
            value={filter.since || ''}
            onChange={(e) => onChangeFilter({ since: e.target.value })}
            className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1 text-xs"
          />
        </label>
        <label className="text-xs text-slate-700">
          Until
          <input
            type="date"
            data-testid="audit-filter-until"
            value={filter.until || ''}
            onChange={(e) => onChangeFilter({ until: e.target.value })}
            className="mt-0.5 w-full rounded border border-slate-300 px-2 py-1 text-xs"
          />
        </label>
        <div className="flex items-end gap-2">
          <button
            type="button"
            data-testid="audit-refresh"
            onClick={onRefresh}
            disabled={isLoading}
            className="inline-flex items-center gap-1 rounded border border-slate-300 bg-white px-2 py-1 text-xs text-slate-800 hover:bg-slate-100 disabled:opacity-50"
          >
            {isLoading ? <Loader2 className="h-3 w-3 animate-spin" /> : <RefreshCw className="h-3 w-3" />}
            <span>Refresh</span>
          </button>
          <button
            type="button"
            data-testid="audit-export-csv"
            onClick={onExport}
            disabled={exporting}
            className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-1 text-xs font-medium text-white hover:bg-slate-900 disabled:opacity-50"
          >
            {exporting ? <Loader2 className="h-3 w-3 animate-spin" /> : <Download className="h-3 w-3" />}
            <span>CSV</span>
          </button>
        </div>
      </div>

      {error && (
        <div data-testid="audit-error" className="mb-3 rounded border border-red-200 bg-red-50 p-2 text-xs text-red-900">
          {error}
        </div>
      )}

      <div data-testid="audit-count" className="mb-2 text-xs text-slate-600">
        Showing {entries.length} of {total} entries.
      </div>

      <div className="overflow-x-auto rounded border border-slate-200 bg-white shadow-sm">
        <table className="w-full min-w-[720px] text-xs">
          <thead className="bg-slate-100 text-slate-600">
            <tr>
              <th className="px-2 py-1 text-left">When</th>
              <th className="px-2 py-1 text-left">Action</th>
              <th className="px-2 py-1 text-left">Actor</th>
              <th className="px-2 py-1 text-left">Target</th>
              <th className="px-2 py-1 text-left">Reason / Payload</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {entries.length === 0 ? (
              <tr data-testid="audit-empty">
                <td colSpan={5} className="px-2 py-6 text-center text-slate-500">
                  No audit entries match the current filters.
                </td>
              </tr>
            ) : (
              entries.map((e) => (
                <tr key={e._id} data-testid={`audit-row-${e._id}`} className="align-top">
                  <td className="whitespace-nowrap px-2 py-1 font-mono text-[10px] text-slate-700">
                    {new Date(e.timestamp).toLocaleString()}
                  </td>
                  <td className="px-2 py-1 font-mono text-slate-800">{e.action}</td>
                  <td className="px-2 py-1 text-slate-700">
                    {e.actorName}
                    <span className="ml-1 rounded bg-slate-100 px-1 py-0.5 text-[10px] text-slate-600">{e.actorRole}</span>
                    {e.impersonation && (
                      <div
                        data-testid={`audit-impersonation-${e._id}`}
                        className="mt-0.5 inline-flex flex-wrap items-center gap-1 rounded bg-amber-50 px-1 py-0.5 text-[10px] text-amber-800 ring-1 ring-amber-200"
                        title="Action taken by a superuser while impersonating"
                      >
                        <span className="font-semibold">impersonated</span>
                        <span>
                          by {e.impersonation.actualName}
                          {e.impersonation.impersonatedUserName
                            ? ` as ${e.impersonation.impersonatedUserName}`
                            : e.impersonation.impersonatedRole
                            ? ` as ${e.impersonation.impersonatedRole.replace('_', ' ')}`
                            : ''}
                        </span>
                      </div>
                    )}
                  </td>
                  <td className="px-2 py-1 text-slate-700">
                    <div className="font-mono text-[10px]">{e.targetType}</div>
                    <div className="font-mono text-[10px] text-slate-500">{e.targetId}</div>
                    {e.submissionId && (
                      <div className="font-mono text-[10px] text-slate-500">sub: {e.submissionId}</div>
                    )}
                  </td>
                  <td className="px-2 py-1 text-slate-700">
                    {e.reason && <div className="italic text-slate-700">{e.reason}</div>}
                    {e.payload && (
                      <pre className="mt-0.5 max-w-xs overflow-x-auto rounded bg-slate-50 p-1 text-[10px] text-slate-700">
                        {JSON.stringify(e.payload, null, 2)}
                      </pre>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

export function AuditTrail(): JSX.Element {
  const [filter, setFilter] = React.useState<AuditTrailFilter>({});
  const [exporting, setExporting] = React.useState(false);

  const query = useQuery({
    queryKey: ['audit-log', filter],
    queryFn: async () => {
      const r = await api.get('/api/admin/audit-log', {
        params: {
          action: filter.action || undefined,
          actorId: filter.actorId || undefined,
          submissionId: filter.submissionId || undefined,
          since: filter.since || undefined,
          until: filter.until || undefined,
          limit: 200
        }
      });
      return r.data as { entries: AuditEntry[]; total: number };
    },
    refetchOnWindowFocus: false,
  });

  // Users in the log for the current filters (ignoring the user picked).
  const actorsQuery = useQuery({
    queryKey: ['audit-log-actors', filter.action, filter.submissionId, filter.since, filter.until],
    queryFn: async () => {
      const r = await api.get('/api/admin/audit-log/actors', {
        params: {
          action: filter.action || undefined,
          submissionId: filter.submissionId || undefined,
          since: filter.since || undefined,
          until: filter.until || undefined,
        },
      });
      return (r.data?.actors || []) as AuditActor[];
    },
    refetchOnWindowFocus: false,
  });

  const onExport = async () => {
    setExporting(true);
    try {
      const r = await api.get('/api/admin/audit-log/export.csv', {
        params: {
          action: filter.action || undefined,
          actorId: filter.actorId || undefined,
          submissionId: filter.submissionId || undefined,
          since: filter.since || undefined,
          until: filter.until || undefined,
          limit: 10000
        },
        responseType: 'blob'
      });
      const blob = r.data instanceof Blob ? r.data : new Blob([r.data], { type: 'text/csv' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `audit-log-${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      console.error('Audit CSV export failed', err);
    } finally {
      setExporting(false);
    }
  };

  return (
    <AuditTrailView
      entries={query.data?.entries || []}
      total={query.data?.total || 0}
      isLoading={query.isLoading}
      error={query.error ? (query.error as Error).message : null}
      filter={filter}
      onChangeFilter={(patch) => setFilter((prev) => ({ ...prev, ...patch }))}
      onRefresh={() => query.refetch()}
      onExport={onExport}
      exporting={exporting}
      actors={actorsQuery.data || []}
    />
  );
}
