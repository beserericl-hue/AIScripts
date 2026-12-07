/**
 * Review "Papers / Projects / Appendices" list is in appendix order (I, II …
 * XVI, roman or arabic, also from the delivered folder), files with no
 * appendix after them — Kennesaw 2026-12-07 ("no order").
 */
import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';
import { useAIImportStore } from '../../../../../store/aiImportStore';

vi.mock('../../../../../services/api', () => ({ api: { get: vi.fn(), post: vi.fn() } }));
import { api } from '../../../../../services/api';
import { ItemCardList } from './ItemCardList';
import { PAPERS_KEY } from './SpecRail';
import { __resetStandardsCatalogCache } from './useStandardsCatalog';

const doc = (id: string, fileName: string, extra: any = {}) => ({
  sectionId: id, docSubKind: 'paper', title: fileName, sourceFilename: fileName, fileName, summary: '', pageCountEstimate: 1, imageCount: 0, ...extra,
});

describe('Review papers list order', () => {
  beforeEach(() => {
    useAIImportStore.getState().reset();
    __resetStandardsCatalogCache();
    (api.get as any).mockResolvedValue({ data: [] });
  });

  it('sorts by appendix number, folder appendices included, unnumbered last', () => {
    const docs: any[] = [
      doc('p-plain', 'Budget overview.pdf'),
      doc('p-16', 'APPENDIX XVI Podcast_Final_Rubric.docx'),
      doc('p-folder', 'week 6 scnarios.docx', { sourcePath: 'APPENDIX XII HS 2200/week 6 scnarios.docx' }),
      doc('p-2', 'APPENDIX II Mission.pdf'),
      doc('p-4', 'Appendix 4 AOL Plan.pdf'),
    ];
    useAIImportStore.getState().setEvidenceDocs(docs);
    const { container } = render(
      <ItemCardList selectedKey={PAPERS_KEY} bucket={null} unplacedTags={[]} placeholders={[]} selectedSectionId={null}
        onSelect={() => {}} onBulkAction={() => {}} evidenceDocs={docs} {...({} as any)} />
    );
    const order = Array.from(container.querySelectorAll('li[data-section-id]')).map((el) => el.getAttribute('data-section-id'));
    expect(order).toEqual(['p-2', 'p-4', 'p-folder', 'p-16', 'p-plain']);
  });
});
