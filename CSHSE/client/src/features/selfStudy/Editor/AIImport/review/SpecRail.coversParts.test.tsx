/**
 * Kennesaw 2026-12-07: rows 16.c.2–4 did nothing — one answer covers parts 1–4.
 * The rail now opens the card that lists the part in data-covers-parts.
 * Also: the rail's item count explains what it counts.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { openPartCard, countTooltip } from './SpecRail';

afterEach(() => { document.body.innerHTML = ''; vi.useRealTimers(); });

function card(id: string, covers?: string) {
  const li = document.createElement('li');
  li.setAttribute('data-section-id', id);
  if (covers) li.setAttribute('data-covers-parts', covers);
  li.scrollIntoView = vi.fn();
  document.body.appendChild(li);
  return li;
}

describe('openPartCard', () => {
  it('POSITIVE: part 3 opens the card covering parts 1–4', () => {
    vi.useFakeTimers();
    const shared = card('k16c', ' 1 2 3 4 ');
    const p5 = card('k16c::part-5', ' 5 ');
    const onSelect = vi.fn();
    openPartCard('16.c', 3, onSelect);
    vi.advanceTimersByTime(100);
    expect(onSelect).toHaveBeenCalledWith('16.c');
    expect(shared.classList.contains('ring-2')).toBe(true);
    expect(p5.classList.contains('ring-2')).toBe(false);
  });

  it('NEGATIVE: a part no card covers flashes nothing', () => {
    vi.useFakeTimers();
    const shared = card('k16c', ' 1 2 3 4 ');
    openPartCard('16.c', 6, vi.fn());
    vi.advanceTimersByTime(2500);
    expect(shared.classList.contains('ring-2')).toBe(false);
  });

  it('POSITIVE: still finds a classic "::part-N" card without the attribute', () => {
    vi.useFakeTimers();
    const p2 = card('x::part-2');
    openPartCard('4.a', 2, vi.fn());
    vi.advanceTimersByTime(100);
    expect(p2.classList.contains('ring-2')).toBe(true);
  });
});

describe('countTooltip', () => {
  it('says what the rail number counts', () => {
    const b: any = { narratives: [{}, {}], evidenceText: [{}], evidenceFiles: [{}, {}, {}] };
    expect(countTooltip(b)).toBe('6 items found for this specification in your import: 2 pieces of answer text, 1 evidence excerpt, 3 supporting files. Click to review them.');
  });
});
