import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PendingIntroBanner, pendingDocumentIntroIds } from './PendingIntroBanner';
import { useAIImportStore } from '../../../store/aiImportStore';

const intro = {
  document: {
    items: [
      { sectionId: 'i1', heading: '1. Specify the degree', snippet: 'Reaccreditation is sought for a BS.' },
      { sectionId: 'i2', heading: '2a. Describe the organizational structure', snippet: 'KSU is governed by the BOR.' },
      { sectionId: 'i3', heading: '5a. For each site:', snippet: '   ' },
    ],
  },
};

describe('Introduction waiting in Review (Kennesaw 2026-12-02)', () => {
  beforeEach(() => {
    useAIImportStore.setState({ introductions: intro as any, approvedIds: [] } as any);
  });

  it('POSITIVE: lists the unapproved imported sections and brings them all in with one click', async () => {
    const persist = vi.fn().mockResolvedValue(true);
    useAIImportStore.setState({ persistApprovedIds: persist } as any);
    render(<PendingIntroBanner hasIntroduction={false} onOpenReview={() => undefined} />);
    expect(screen.getByTestId('pending-intro-banner')).toHaveTextContent('Your imported Introduction (2 sections) is waiting in Review.');
    await userEvent.click(screen.getByTestId('pending-intro-approve'));
    expect(persist).toHaveBeenCalledWith(['i1', 'i2']);
  });

  it('Open in Review hands off to the Review surface', async () => {
    const open = vi.fn();
    render(<PendingIntroBanner hasIntroduction={false} onOpenReview={open} />);
    await userEvent.click(screen.getByTestId('pending-intro-open-review'));
    expect(open).toHaveBeenCalled();
  });

  it('NEGATIVE: nothing is shown once every section is approved (or empty)', () => {
    useAIImportStore.setState({ approvedIds: ['i1', 'i2'] } as any);
    const { container } = render(<PendingIntroBanner hasIntroduction onOpenReview={() => undefined} />);
    expect(container).toBeEmptyDOMElement();
    expect(pendingDocumentIntroIds(intro as any, ['i1', 'i2'])).toEqual([]);
    expect(pendingDocumentIntroIds(null, [])).toEqual([]);
  });
});
