/**
 * Kennesaw 2026-12-03 — "CVs 0" (CV files were uploaded) and "Syllabi 2" (35
 * syllabus web links read from the links document). The rail counts both.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

const EVIDENCE = {
      data: {
        evidence: [
          { _id: 'l1', tags: ['linked-page'], url: { url: 'https://x/1', title: 'SYLLABI LINKS — HS 3000' } },
          { _id: 'l2', tags: ['linked-page'], url: { url: 'https://x/2', title: 'SYLLABI LINKS — HS 2100' } },
          { _id: 'l3', tags: ['linked-page'], isDeleted: true },
          { _id: 'f1', tags: ['bulk-import'] },
        ],
      },
    };
vi.mock('../../../../../services/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));

import { api } from '../../../../../services/api';
import { SpecRail } from './SpecRail';

beforeEach(() => {
  (api.get as any).mockResolvedValue(EVIDENCE);
});

describe('SpecRail — Kennesaw supporting evidence counts', () => {
  it('POSITIVE: CV files count under CVs (not Papers); linked syllabi count under Syllabi', async () => {
    const docs: any[] = [
      { sectionId: 'c1', docSubKind: 'paper', title: 'APPENDIX VI KIMBERLY R. VEIRA', extractedText: 'KIMBERLY R. VEIRA, LCSW' },
      { sectionId: 'c2', docSubKind: 'paper', title: 'APPENDIX VI Oluwayomi K. Paseda', extractedText: 'Oluwayomi K. Paseda EDUCATION Ph.D.' },
      { sectionId: 'p1', docSubKind: 'paper', title: 'APPENDIX XVI HS 3110 Movie Critique rubric', extractedText: 'Rubric' },
      { sectionId: 's1', docSubKind: 'syllabus', title: 'HHS 3500 Syllabus' },
    ];
    render(<SpecRail buckets={{}} tags={[]} placeholders={[]} selectedKey={null} onSelect={() => {}} cvs={[]} evidenceDocs={docs} submissionId="sub-k" />);
    expect(screen.getByTestId('rail-cvs').textContent).toContain('2');
    expect(screen.getByTestId('rail-papers').textContent).toContain('1');
    await waitFor(() => expect(screen.getByTestId('rail-syllabi').textContent).toContain('3'));
  });

  it('NEGATIVE: deleted links and ordinary files are not counted as syllabi', async () => {
    render(<SpecRail buckets={{}} tags={[]} placeholders={[]} selectedKey={null} onSelect={() => {}} cvs={[]} evidenceDocs={[]} submissionId="sub-k2" />);
    await waitFor(() => expect(screen.getByTestId('rail-syllabi').textContent).toMatch(/Syllabi2$/));
    expect(screen.getByTestId('rail-cvs').textContent).toContain('0');
  });
});
