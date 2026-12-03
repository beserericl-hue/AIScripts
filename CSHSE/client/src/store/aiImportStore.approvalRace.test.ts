/**
 * Kennesaw 2026-12-03 — "I unchecked it and it checked itself again" and
 * "unchecking all of them only unchecks one". Approval writes are serialized
 * and latest-wins; bulk un-approve is ONE write computed from the current set.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/api', () => ({
  api: { get: vi.fn(), post: vi.fn(), put: vi.fn(), patch: vi.fn(), delete: vi.fn() },
}));

import { api } from '../services/api';
import { useAIImportStore } from './aiImportStore';

const deferred = () => {
  let resolve!: (v: any) => void;
  const p = new Promise((r) => (resolve = r));
  return { p, resolve };
};

describe('approval writes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAIImportStore.getState().reset();
    useAIImportStore.setState({ submissionId: 'sub1', approvedIds: [] });
  });

  it('POSITIVE: a slow older write never re-checks an item unchecked afterwards', async () => {
    const first = deferred();
    (api.post as any).mockImplementation((_url: string, body: any) => {
      if ((api.post as any).mock.calls.length === 1) return first.p.then(() => ({ data: { approvedIds: body.approvedIds } }));
      return Promise.resolve({ data: { approvedIds: body.approvedIds } });
    });
    const s = useAIImportStore.getState();
    const w1 = s.setApproval(['a', 'b'], true); // approve a, b (slow)
    const w2 = useAIImportStore.getState().setApproval(['a'], false); // then uncheck a
    expect(useAIImportStore.getState().approvedIds.sort()).toEqual(['b']);
    first.resolve(null); // the OLD write answers late with ['a','b']
    await Promise.all([w1, w2]);
    expect(useAIImportStore.getState().approvedIds.sort()).toEqual(['b']);
    // the server's LAST write is the newest set
    const last = (api.post as any).mock.calls.at(-1)[1].approvedIds;
    expect(last).toEqual(['b']);
  });

  it('POSITIVE: un-approving many items is one write that removes all of them', async () => {
    (api.post as any).mockImplementation((_u: string, body: any) => Promise.resolve({ data: { approvedIds: body.approvedIds } }));
    await useAIImportStore.getState().setApproval(['x1', 'x2', 'x3', 'keep'], true);
    (api.post as any).mockClear();
    await useAIImportStore.getState().setApproval(['x1', 'x2', 'x3'], false);
    expect(useAIImportStore.getState().approvedIds).toEqual(['keep']);
    expect((api.post as any).mock.calls.length).toBe(1);
  });

  it('NEGATIVE: a reload while a write is pending keeps the local (newer) set', async () => {
    const slow = deferred();
    (api.post as any).mockImplementation(() => slow.p.then(() => ({ data: { approvedIds: [] } })));
    (api.get as any).mockResolvedValue({ data: { aiReviewState: { buckets: {}, approvedIds: ['stale'], introductions: {} } } });
    const w = useAIImportStore.getState().setApproval(['n1'], true);
    await useAIImportStore.getState().loadPersistedReviewState().catch(() => undefined);
    expect(useAIImportStore.getState().approvedIds).not.toContain('stale');
    slow.resolve(null);
    await w;
  });

  it('control: with NO write pending, a reload does take the server set', async () => {
    (api.get as any).mockResolvedValue({ data: { aiReviewState: { buckets: {}, approvedIds: ['server'], introductions: {} } } });
    await useAIImportStore.getState().loadPersistedReviewState();
    expect(useAIImportStore.getState().approvedIds).toEqual(['server']);
  });
});
