/**
 * useStandardsCatalog — one shared fetch of the CSHSE standards catalog for
 * the Review wizard's spec-assignment dropdowns (CV rail + Evidence-Docs rail).
 *
 * The Review surface renders many cards, each with a Standard + Spec dropdown.
 * Fetching `/api/standards` per card would be wasteful, so this module caches
 * the in-flight promise + the parsed result at module scope: the first hook to
 * mount triggers the fetch, every other hook reuses it. The shape matches what
 * StandaloneCVReview already consumes (std / title / specsForStd).
 */
import { useEffect, useState } from 'react';
import { api } from '../../../../../services/api';
import { useAIImportStore } from '../../../../../store/aiImportStore';

export type SpecOption = {
  std: string;
  title: string;
  specsForStd: Array<{ spec: string; title: string }>;
};

// Keyed by submission: the catalog is the submission's DEGREE LEVEL catalog
// (Kennesaw 2026-12-06: without the submission the server sent the legacy flat
// catalog, so a bachelor's card read "3 — Organizational Structure /
// 3.b — Program Leadership" for what is "Community Assessment / Advisory Committee").
let _cacheKey = '';
let _cache: SpecOption[] | null = null;
let _inflight: Promise<SpecOption[]> | null = null;

const clip = (t: string, n = 70) => (t.length > n ? `${t.slice(0, n - 1).trimEnd()}…` : t);

function fetchCatalog(submissionId: string): Promise<SpecOption[]> {
  if (_cache && _cacheKey === submissionId) return Promise.resolve(_cache);
  if (_inflight && _cacheKey === submissionId) return _inflight;
  _cacheKey = submissionId;
  _cache = null;
  const p = api
    .get('/api/standards', submissionId ? { params: { submissionId } } : undefined)
    .then((res) => {
      const parsed: SpecOption[] = (res.data || []).map((s: any) => ({
        std: s.code,
        title: s.title,
        specsForStd: (s.specifications || []).map((spec: any) => ({
          spec: spec.code,
          // The level catalog repeats the standard's title on every spec — show
          // the start of the spec's own criteria instead so a/b/c differ.
          title: spec.title && spec.title !== s.title ? spec.title : clip(String(spec.text || spec.title || '')),
        }))
      }));
      if (_cacheKey === submissionId) _cache = parsed;
      return parsed;
    })
    .finally(() => {
      if (_inflight === p) _inflight = null;
    });
  _inflight = p;
  return p;
}

export function useStandardsCatalog(): {
  standards: SpecOption[];
  error: string | null;
} {
  const submissionId = useAIImportStore((s) => s.submissionId) || '';
  const [standards, setStandards] = useState<SpecOption[]>(_cache && _cacheKey === submissionId ? _cache : []);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (_cache && _cacheKey === submissionId) {
      setStandards(_cache);
      return;
    }
    let cancelled = false;
    fetchCatalog(submissionId)
      .then((parsed) => {
        if (!cancelled) setStandards(parsed);
      })
      .catch((err: any) => {
        if (!cancelled) setError(err?.message || 'failed to load standards');
      });
    return () => {
      cancelled = true;
    };
  }, [submissionId]);

  return { standards, error };
}

/** Test seam — reset the module cache between unit tests. */
export function __resetStandardsCatalogCache(): void {
  _cache = null;
  _inflight = null;
  _cacheKey = '';
}
