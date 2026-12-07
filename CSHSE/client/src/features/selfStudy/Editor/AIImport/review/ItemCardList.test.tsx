/**
 * Component unit tests for ItemCardList — the middle column of the
 * Review surface.
 *
 * ItemCardList is the largest leaf in the review tree (1600+ lines). We
 * don't try to cover every branch here; we exercise the contracts that
 * are most likely to silently regress:
 *
 *   - Renders one card per bucket item with the heading + word count
 *   - "Send to tags / Apply as file / Reassign" toolbar buttons fire
 *     onBulkAction with the selected sectionIds
 *   - "Approve all" fires onApproveAll with every rowId
 *   - Clicking a card fires onSelect with the sectionId
 *   - The kind-chip toggles (Narrative / Evidence / File) fire onChangeKind
 *   - Unplaced view renders unplaced tags only
 *   - Empty bucket renders "+ Add from source" affordance when callback supplied
 *   - The displayLabel falls back to body snippet for terse headings ("b.")
 *   - No curriculum-matrix panel on a spec (CSHSE board, Nov 2026)
 *   - CR-041 US-6 — source-file chip surfaces sourceFilename when present
 *   - "Select all" toggles every card's checkbox
 */
import React from 'react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useAIImportStore } from '../../../../../store/aiImportStore';
import { ItemCardList } from './ItemCardList';
import { UNPLACED_KEY } from './SpecRail';
import type {
  SpecBucket,
  BucketItem,
  Tag,
} from '../../../../../store/aiImportStore';

function mkItem(overrides: Partial<BucketItem> & Pick<BucketItem, 'sectionId'>): BucketItem {
  return {
    heading: 'Some heading',
    snippet: 'Body text body text body text.',
    confidence: 0.9,
    wordCount: 5,
    rationale: 'matched on keywords',
    ...overrides,
  } as BucketItem;
}

function mkBucket(overrides: Partial<SpecBucket>): SpecBucket {
  return {
    standardCode: '1',
    specCode: 'a',
    standardTitle: 'Mission',
    specPrompt: 'prompt',
    narratives: [],
    evidenceText: [],
    evidenceFiles: [],
    coverageScore: null,
    coverageCovered: null,
    coverageGaps: [],
    coverageStrengths: [],
    ...overrides,
  };
}

function mkTag(overrides: Partial<Tag> & Pick<Tag, 'tagId' | 'sectionId'>): Tag {
  return {
    summary: 'tag summary',
    fullText: 'unplaced fragment body',
    suggestedStd: null,
    suggestedSpec: null,
    confidence: 0.4,
    sourceHeading: 'Heading',
    acceptState: 'pending',
    rationale: '',
    ...overrides,
  } as Tag;
}

describe('<ItemCardList />', () => {
  beforeEach(() => {
    useAIImportStore.getState().reset();
  });

  it('returns a "select a spec" prompt when no key is selected', () => {
    render(
      <ItemCardList
        selectedKey={null}
        bucket={null}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
      />
    );
    expect(screen.getByText(/Select a spec from the left/i)).toBeInTheDocument();
  });

  it('renders one card per narrative + evidence-text item with heading + word count', () => {
    const bucket = mkBucket({
      narratives: [
        mkItem({ sectionId: 's1', heading: 'Mission narrative', wordCount: 220 }),
      ],
      evidenceText: [
        mkItem({ sectionId: 's2', heading: 'Evidence A', wordCount: 30 }),
      ],
    });
    render(
      <ItemCardList
        selectedKey="1.a"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
      />
    );
    expect(screen.getByText('Mission narrative')).toBeInTheDocument();
    expect(screen.getByText('Evidence A')).toBeInTheDocument();
    expect(screen.getByText(/220 words/)).toBeInTheDocument();
    expect(screen.getByText(/30 words/)).toBeInTheDocument();
  });

  it('clicking a card fires onSelect with the sectionId', async () => {
    const onSelect = vi.fn();
    const bucket = mkBucket({
      narratives: [mkItem({ sectionId: 's1', heading: 'Card A' })],
    });
    render(
      <ItemCardList
        selectedKey="1.a"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={onSelect}
        onBulkAction={() => {}}
      />
    );
    await userEvent.click(screen.getByText('Card A'));
    expect(onSelect).toHaveBeenCalledWith('s1');
  });

  // NOTE: the per-item "select + Send-to-tags / Apply-as-file / Reassign"
  // bulk-action toolbar was removed in the 2026-06-07 redesign — the per-card
  // checkbox now represents APPROVAL and the toolbar exposes "Approve all" /
  // "Clear approvals" (covered by the "Approve all" test below). The obsolete
  // selection-toolbar tests were removed with that change.

  it('Approve all fires onApproveAll with every rowId in the active view', async () => {
    const onApproveAll = vi.fn();
    const bucket = mkBucket({
      standardCode: '1',
      specCode: 'a',
      narratives: [
        mkItem({ sectionId: 's1' }),
        mkItem({ sectionId: 's2' }),
        mkItem({ sectionId: 's3' }),
      ],
    });
    // "Approve all" now approves the WHOLE standard, so it collects rowIds from
    // every bucket of that standard in the store (allBuckets), not just the
    // bucket prop. Seed the store so standardApproveIds is populated (otherwise
    // the button is correctly disabled with nothing to approve).
    useAIImportStore.setState({ buckets: { '1.a': bucket } });
    render(
      <ItemCardList
        selectedKey="1.a"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
        onApproveAll={onApproveAll}
      />
    );
    await userEvent.click(screen.getByTestId('approve-all'));
    // BucketItem.rowId === BucketItem.sectionId (see toCard).
    expect(onApproveAll).toHaveBeenCalledWith(['s1', 's2', 's3']);
  });

  it('CR-074: shows WHY a red spec is flagged even when no items were routed', () => {
    // 7.c on the KSU import: coverage_verifier assessed it (0.35) and returned
    // gaps, but the matcher routed nothing. The coordinator must still see why.
    const bucket = mkBucket({
      standardCode: '7',
      specCode: 'c',
      narratives: [],
      evidenceText: [],
      evidenceFiles: [],
      coverageScore: 0.35,
      coverageCovered: false,
      coverageGaps: ['No description of the actual evaluation process or timeline'],
      coverageStrengths: ['Faculty CVs are provided'],
    });
    render(
      <ItemCardList
        selectedKey="7.c"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
      />
    );
    // A compact chip on screen; the AI's explanation lives in its tooltip.
    const why = screen.getByTestId('spec-coverage-why');
    expect(why).toHaveTextContent(/Gap — 35%/);
    expect(screen.queryByText(/No description of the actual evaluation process/)).not.toBeInTheDocument();
    fireEvent.mouseEnter(why);
    expect(screen.getByTestId('spec-coverage-why-tip')).toHaveTextContent(/No description of the actual evaluation process/);
    // The empty-spec "didn't route anything" message still renders too.
    expect(screen.getByText(/didn't route anything to 7\.c/)).toBeInTheDocument();
  });

  it('CR-074: a covered (green) spec shows a Covered chip, no banner text on screen', () => {
    const bucket = mkBucket({
      narratives: [mkItem({ sectionId: 's1', heading: 'Good narrative' })],
      coverageScore: 0.95,
      coverageCovered: true,
      coverageStrengths: ['Thorough'],
    });
    render(
      <ItemCardList
        selectedKey="1.a"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
      />
    );
    expect(screen.getByTestId('spec-coverage-why')).toHaveTextContent(/Covered — 95%/);
    expect(screen.queryByText(/Thorough/)).not.toBeInTheDocument();
  });

  it('kind chip toggles fire onChangeKind with the chosen ItemKind', async () => {
    const onChangeKind = vi.fn();
    const bucket = mkBucket({
      narratives: [mkItem({ sectionId: 's1', heading: 'A' })],
    });
    render(
      <ItemCardList
        selectedKey="1.a"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
        onChangeKind={onChangeKind}
      />
    );
    // The three chips inside the card: Narrative / Evidence / File. Click
    // "Evidence" to flip from text → evidenceText.
    await userEvent.click(screen.getByRole('button', { name: /^Evidence$/i }));
    expect(onChangeKind).toHaveBeenCalledWith('s1', 'evidenceText');
  });

  it('Unplaced view renders unplaced tags only and uses sourceHeading as the label', () => {
    const tags: Tag[] = [
      mkTag({ tagId: 't1', sectionId: 's1', sourceHeading: 'Unplaced One', fullText: 'body one' }),
      mkTag({ tagId: 't2', sectionId: 's2', sourceHeading: 'Unplaced Two', fullText: 'body two' }),
    ];
    render(
      <ItemCardList
        selectedKey={UNPLACED_KEY}
        bucket={null}
        unplacedTags={tags}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
      />
    );
    expect(screen.getByText('Unplaced One')).toBeInTheDocument();
    expect(screen.getByText('Unplaced Two')).toBeInTheDocument();
  });

  it('empty bucket renders the "+ Add from source" CTA when onCorrectMissingSpec is provided', async () => {
    const onCorrectMissingSpec = vi.fn();
    const bucket = mkBucket({ standardCode: '4', specCode: 'b' });
    render(
      <ItemCardList
        selectedKey="4.b"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
        onCorrectMissingSpec={onCorrectMissingSpec}
      />
    );
    expect(screen.getByText(/No items in this spec/i)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /\+ Add from source/i }));
    expect(onCorrectMissingSpec).toHaveBeenCalledWith('4', 'b');
  });

  it('derives a body-snippet label for terse headings like "b."', () => {
    const bucket = mkBucket({
      narratives: [
        mkItem({
          sectionId: 's1',
          heading: 'b.',
          snippet: 'This is the first line of body text that will be used as the label.',
        }),
      ],
    });
    render(
      <ItemCardList
        selectedKey="1.a"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
      />
    );
    // The terse heading "b." should NOT be the displayed label; the body
    // snippet should be. (The snippet also appears in the inline preview
    // body so use getAllByText.)
    expect(
      screen.getAllByText(/This is the first line of body text/i).length
    ).toBeGreaterThanOrEqual(1);
    // The terse heading should appear ONLY in the "Source heading:" line,
    // not as the displayLabel header.
    expect(screen.getByText(/Source heading:/i)).toBeInTheDocument();
  });

  it('a spec card shows no curriculum-matrix panel or matrix buttons', () => {
    const bucket = mkBucket({
      standardCode: '11',
      specCode: 'a',
      narratives: [mkItem({ sectionId: 's1', heading: 'Curriculum design' })],
    });
    render(
      <ItemCardList
        selectedKey="11.a"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
      />
    );
    expect(screen.getByText('Curriculum design')).toBeInTheDocument();
    expect(screen.queryByText(/matri/i)).toBeNull();
    expect(screen.queryByRole('button', { name: /matri/i })).toBeNull();
  });

  it('CR-041 US-6 — source-file chip surfaces sourceFilename when present', () => {
    const bucket = mkBucket({
      narratives: [
        mkItem({
          sectionId: 's1',
          heading: 'Card from a batch',
          sourceImportId: 'imp-1',
          sourceFilename: 'syllabus-chs-105.docx',
        } as any),
      ],
    });
    render(
      <ItemCardList
        selectedKey="1.a"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
      />
    );
    expect(screen.getByText(/syllabus-chs-105\.docx/i)).toBeInTheDocument();
  });

  // Kennesaw 2026-12-07 — "Move text" was unclear; the button must say what it does.
  it('POSITIVE: "Move text" has a clear tooltip + accessible name; NEGATIVE: other card buttons keep their labels', () => {
    const bucket = mkBucket({
      narratives: [mkItem({ sectionId: 's1', heading: 'Card A' })],
    });
    render(
      <ItemCardList
        selectedKey="1.a"
        bucket={bucket}
        unplacedTags={[]}
        placeholders={[]}
        selectedSectionId={null}
        onSelect={() => {}}
        onBulkAction={() => {}}
        onChangeKind={() => {}}
      />
    );
    const move = screen.getByTestId('move-text-open-s1');
    expect(move.getAttribute('title')).toMatch(/^Move this text to a different specification/);
    expect(move).toHaveAccessibleName('Move this text to a different specification');
    expect(move).toHaveTextContent('Move text…');
    expect(screen.getByTitle('Discard this card (removes it from this spec)')).toBeInTheDocument();
  });
});
