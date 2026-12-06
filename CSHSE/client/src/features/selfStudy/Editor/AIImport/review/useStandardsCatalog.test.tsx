/**
 * Kennesaw 2026-12-06 — the Review cards' Standard/Substandard dropdowns showed
 * the legacy flat catalog ("3 — Organizational Structure / 3.b — Program
 * Leadership") on a bachelor's self-study. The catalog must be the submission's
 * degree-level catalog, and a different submission must not reuse it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor, act } from '@testing-library/react';
vi.mock('../../../../../services/api', () => ({ api: { get: vi.fn() } }));
import { api } from '../../../../../services/api';
import { useAIImportStore } from '../../../../../store/aiImportStore';
import { useStandardsCatalog, __resetStandardsCatalogCache } from './useStandardsCatalog';

const get = api.get as unknown as ReturnType<typeof vi.fn>;
const level = [{ code: '3', title: 'Community Assessment', specifications: [
  { code: 'b', title: 'Community Assessment', text: 'An Advisory Committee shall be established to provide feedback regarding local, state, and national trends' },
] }];

beforeEach(() => { __resetStandardsCatalogCache(); get.mockReset(); get.mockResolvedValue({ data: level }); });

describe('useStandardsCatalog', () => {
  it("POSITIVE: asks for the submission's level catalog and labels each spec by its own criteria", async () => {
    act(() => { useAIImportStore.setState({ submissionId: 'ksu' }); });
    const { result } = renderHook(() => useStandardsCatalog());
    await waitFor(() => expect(result.current.standards).toHaveLength(1));
    expect(get).toHaveBeenCalledWith('/api/standards', { params: { submissionId: 'ksu' } });
    expect(result.current.standards[0].title).toBe('Community Assessment');
    expect(result.current.standards[0].specsForStd[0].title).toMatch(/^An Advisory Committee shall be established/);
    expect(result.current.standards[0].specsForStd[0].title.length).toBeLessThanOrEqual(70);
  });

  it('NEGATIVE: a different submission does not reuse the cached catalog', async () => {
    act(() => { useAIImportStore.setState({ submissionId: 'ksu' }); });
    const a = renderHook(() => useStandardsCatalog());
    await waitFor(() => expect(a.result.current.standards).toHaveLength(1));
    act(() => { useAIImportStore.setState({ submissionId: 'aacc' }); });
    const b = renderHook(() => useStandardsCatalog());
    await waitFor(() => expect(get).toHaveBeenCalledWith('/api/standards', { params: { submissionId: 'aacc' } }));
    await waitFor(() => expect(b.result.current.standards).toHaveLength(1));
  });
});
