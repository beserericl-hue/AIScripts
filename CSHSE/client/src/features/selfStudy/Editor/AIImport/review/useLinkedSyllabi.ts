/**
 * Syllabus WEB LINKS read from a links document (Kennesaw's "SYLLABI LINKS.docx",
 * Appendix IV). They live in the File Library as url evidence tagged
 * `linked-page`; Review counted only uploaded syllabus FILES ("Syllabi 2").
 *
 * Self-contained (no react-query provider needed): one shared fetch per
 * submission, cached for a minute, shared by the rail and the Syllabi view.
 */
import { useEffect, useState } from 'react';
import { api } from '../../../../../services/api';

export type LinkedSyllabus = { _id: string; title?: string; url?: string; standardCode?: string; specCode?: string };

const cache = new Map<string, { at: number; p: Promise<LinkedSyllabus[]> }>();
const TTL = 60_000;

function load(submissionId: string): Promise<LinkedSyllabus[]> {
  const hit = cache.get(submissionId);
  if (hit && Date.now() - hit.at < TTL) return hit.p;
  const p = Promise.resolve()
    .then(() => api.get(`/api/submissions/${submissionId}/evidence`))
    .then((res: any) => {
      const list: any[] = (res?.data as any)?.evidence || (Array.isArray(res?.data) ? res.data : []);
      return list
        .filter((e) => !e.isDeleted && (e.tags || []).includes('linked-page'))
        .map((e) => ({
          _id: String(e._id),
          title: e.url?.title || e.description,
          url: typeof e.url === 'string' ? e.url : e.url?.url,
          standardCode: e.standardCode,
          specCode: e.specCode,
        }));
    })
    .catch(() => [] as LinkedSyllabus[]);
  cache.set(submissionId, { at: Date.now(), p });
  return p;
}

export function useLinkedSyllabi(submissionId?: string | null): { data: LinkedSyllabus[] } {
  const [data, setData] = useState<LinkedSyllabus[]>([]);
  useEffect(() => {
    if (!submissionId) {
      setData([]);
      return;
    }
    let alive = true;
    void load(submissionId).then((d) => {
      if (alive) setData(d || []);
    });
    return () => {
      alive = false;
    };
  }, [submissionId]);
  return { data };
}
