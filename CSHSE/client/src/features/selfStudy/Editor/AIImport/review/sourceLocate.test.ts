/**
 * sourceLocate — Compare source-pane locate (Kennesaw, Monica 2026-12-07).
 * Every fix has a POSITIVE case (the bug scenario now right) and a NEGATIVE
 * case (behaviour that must not change).
 */
import { describe, it, expect } from 'vitest';
import {
  locateInSource,
  hideImportReminders,
  isImportReminderItem,
  pickOccurrence,
  buildTextIndex,
  leafBlocks,
  normText,
  standardRegions,
} from './sourceLocate';

function mount(html: string): HTMLElement {
  const root = document.createElement('div');
  root.innerHTML = html;
  document.body.innerHTML = '';
  document.body.appendChild(root);
  return root;
}
const texts = (els: HTMLElement[]) => els.map((e) => (e.textContent || '').trim());

const P1_ANSWER_A =
  'The program has completed three formal program evaluations since 2014, each led by the program coordinator with faculty input.';
const P1_ANSWER_B =
  'Each evaluation reviewed outcomes, advisory board feedback and alumni surveys, and the findings were used for continuous improvement.';
const P2_ANSWER =
  'Our methodology combines direct measures from capstone portfolios with indirect measures from exit surveys and employer interviews.';

// Standard 4.b as the clean rebuilt source wraps it: ONE spec chunk, all parts.
const SPEC_4B = `
  <h2>Standard 4: Program Evaluation</h2>
  <section data-section-id="job1:4.b">
    <h3>4.b Provide the following</h3>
    <p>4b 1. A history of program evaluations</p>
    <p>${P1_ANSWER_A}</p>
    <p>${P1_ANSWER_B}</p>
    <p>4b 2. A description of the methodology</p>
    <p>${P2_ANSWER}</p>
  </section>`;

describe('Bug 1 — part items highlight only their own text', () => {
  it('POSITIVE: 4.b.1 (a ::part-1 item) highlights heading → "continuous improvement." and stops before "4b 2."', () => {
    const root = mount(SPEC_4B);
    const r = locateInSource(root, {
      sectionId: 'job1:4.b::part-1',
      // The split part's text: official heading line, then the answer.
      text: `A history of program evaluations\n\n${P1_ANSWER_A}\n\n${P1_ANSWER_B}`,
      standard: '4',
    });
    expect(r.kind).toBe('anchor');
    expect(texts(r.blocks)).toEqual(['4b 1. A history of program evaluations', P1_ANSWER_A, P1_ANSWER_B]);
    expect(texts(r.blocks).join(' ')).not.toMatch(/4b 2|methodology combines/);
  });

  it('POSITIVE: 4.b.2 starts at its own heading and does not include part 1', () => {
    const root = mount(SPEC_4B);
    const r = locateInSource(root, {
      sectionId: 'job1:4.b::part-2',
      text: `A description of the methodology\n\n${P2_ANSWER}`,
      standard: '4',
    });
    expect(texts(r.blocks)).toEqual(['4b 2. A description of the methodology', P2_ANSWER]);
  });

  it('POSITIVE: 12b part 1 "Small groups" stops before "12b 2. Theories of group dynamics" (fuzzy path, no anchor)', () => {
    const a = 'Students practice small group facilitation in HUSV 3300, leading weekly peer groups under faculty observation.';
    const b = 'Each student facilitates at least two sessions and receives written feedback on their leadership.';
    const c = 'Theories of group dynamics are covered through Tuckman, Yalom and systems readings in the same course.';
    const root = mount(`
      <p>Standard 12: Curriculum — Interventions</p>
      <p>12b 1. Small groups</p><p>${a}</p><p>${b}</p>
      <p>12b 2. Theories of group dynamics and group process</p><p>${c}</p>`);
    const r = locateInSource(root, { sectionId: 'job1:12.b::part-1', text: `Small groups\n\n${a}\n${b}`, standard: '12' });
    expect(r.kind).toBe('anchor'); // "located": all of its text is there
    expect(texts(r.blocks)).toEqual(['12b 1. Small groups', a, b]);
  });

  it('POSITIVE (Kennesaw 4b): an anchor cut short at import highlights ALL of the item\'s corrected text, not just the stale anchor', () => {
    // The parser's 4b anchor ended at the first paragraph; the item's text was
    // later repaired to include the numbered list that follows it.
    const root = mount(`
      <section data-section-id="job1:4.b"><h3>4b. Describe how each condition has been addressed.</h3><p>${P1_ANSWER_A}</p></section>
      <p>1. ${P1_ANSWER_B}</p><p>2. ${P2_ANSWER}</p>
      <p>4c. Describe any changes in the program since the last accreditation.</p><p>Unrelated text about 4c that must not be highlighted at all.</p>`);
    const r = locateInSource(root, { sectionId: 'job1:4.b', text: `${P1_ANSWER_A}\n1. ${P1_ANSWER_B}\n2. ${P2_ANSWER}`, standard: '4' });
    expect(r.kind).toBe('anchor');
    expect(texts(r.blocks)).toEqual(['4b. Describe how each condition has been addressed.', P1_ANSWER_A, `1. ${P1_ANSWER_B}`, `2. ${P2_ANSWER}`]);
  });

  it('NEGATIVE (Kennesaw 10b): an anchor that holds MORE than the item (the curriculum block) highlights only the item\'s text', () => {
    const extra = 'CURRICULUM: BACCALAUREATE DEGREE';
    const boiler = 'The paragraph preceding each standard describes the context for the standard and its specifications.';
    const root = mount(`
      <section data-section-id="job1:10.b"><h3>10b. Describe how students receive this information</h3>
      <p>${P1_ANSWER_A}</p><p>${P1_ANSWER_B}</p><p>${extra}</p><p>${boiler}</p></section>`);
    const r = locateInSource(root, { sectionId: 'job1:10.b', text: `${P1_ANSWER_A}\n\n${P1_ANSWER_B}`, standard: '10' });
    expect(texts(r.blocks)).toEqual(['10b. Describe how students receive this information', P1_ANSWER_A, P1_ANSWER_B]);
    expect(texts(r.blocks).join(' ')).not.toMatch(/CURRICULUM|paragraph preceding/);
  });

  it('NEGATIVE: an item edited away from its source shows its section as a best-effort match, never "located"', () => {
    const root = mount(SPEC_4B);
    const r = locateInSource(root, { sectionId: 'job1:4.b', text: 'The coordinator rewrote this answer entirely; none of these words are in the imported document.', standard: '4' });
    expect(r.kind).not.toBe('anchor');
  });

  it('POSITIVE (Kennesaw 16.c.5 / 16.c.6): parts that share their course lists each open on their own heading ("16 C.2 …", "16.3 …")', () => {
    const list = 'See Appendix XI HS 2100 Overview of Human Services Course: PowerPoints, lectures, sample papers, assignments, quizzes etc.';
    const g = 'Students co-facilitate a support group in HS 3110 and debrief each session with the instructor.';
    const c = 'Students consult with agency supervisors on case plans and document each consultation in their logs.';
    const root = mount(`<section data-section-id="j:16.c">
      <p>16 C.2 Knowledge and Skill Development in Group Facilitation.</p><p>Response</p><p>${list}</p><p>${g}</p>
      <p>16.3 Knowledge and Skill Development in Use of Consultation.</p><p>Response</p><p>${list}</p><p>${c}</p></section>`);
    const p5 = locateInSource(root, { sectionId: 'j:16.c::part-5', text: `16 C.2 Knowledge and Skill Development in Group Facilitation.\n\nResponse\n\n${list}\n\n${g}`, standard: '16' });
    const p6 = locateInSource(root, { sectionId: 'j:16.c::part-6', text: `16.3 Knowledge and Skill Development in Use of Consultation.\n\nResponse\n\n${list}\n\n${c}`, standard: '16' });
    expect(texts(p5.blocks)[0]).toMatch(/^16 C\.2/);
    expect(texts(p5.blocks).join(' ')).not.toMatch(/Consultation|consult with agency/);
    expect(texts(p6.blocks)[0]).toMatch(/^16\.3/);
    expect(texts(p6.blocks).join(' ')).not.toMatch(/co-facilitate/);
  });

  it('NEGATIVE: a part whose text is not in its parent anchor falls back to its own anchor', () => {
    const root = mount(SPEC_4B + '<section data-section-id="job1:4.b::part-3"><p>Own copy of part three text that is long enough.</p></section>');
    const r = locateInSource(root, { sectionId: 'job1:4.b::part-3', text: 'Completely different words that never appear in the parent chunk at all.' });
    expect(r.how).toBe('part-anchor-whole');
  });
});

const BOILER =
  'Specifications for Standard N: [For each Specification: provide clear and concise narrative that addresses the specification and cite supporting evidence]';
const twoStandards = (extra11 = '') => `
  <p>Standard 8: Program Administration</p>
  <p>The program director oversees administration for the department and reports to the dean.</p>
  <p>${BOILER}</p>
  <p>8a. Our admissions procedures are described in the student handbook in full.</p>
  <p>Standard 11: Program Evaluation</p>
  <p>${extra11 || 'Evaluation is ongoing and data driven across the curriculum each year.'}</p>
  <p>${BOILER}</p>
  <p>11a. The evaluation plan is reviewed annually by the faculty committee in fall.</p>`;

describe('Bug 2 — repeated boilerplate matches inside the item\'s own standard', () => {
  it('POSITIVE: Standard 11 introduction (boilerplate text) is located in Standard 11, not Standard 8', () => {
    const root = mount(twoStandards());
    const r = locateInSource(root, { sectionId: 'intro-11', text: BOILER, standard: '11' });
    expect(r.kind).toBe('anchor');
    const all = leafBlocks(root);
    const i11 = all.findIndex((b) => /^Standard 11/.test(b.textContent || ''));
    expect(all.indexOf(r.blocks[0])).toBeGreaterThan(i11);
  });

  it('POSITIVE: a coordinator correction for 20.d matches its distinctive text inside Standard 20', () => {
    const fix = 'Field placement supervisors complete a midterm and final evaluation of each intern using the agency rubric.';
    const root = mount(`
      <p>Standard 14: Curriculum</p><p>Course syllabi and materials across 8 courses are included in Appendix B for review.</p>
      <p>Standard 20: Field Experience</p><p>20d. ${fix}</p>`);
    const r = locateInSource(root, { sectionId: 'correction-abc', text: fix, standard: '20' });
    expect(r.kind).toBe('anchor');
    expect(texts(r.blocks)[0]).toContain('Field placement supervisors');
  });

  it('POSITIVE: a correction whose text is not in Standard 20 and is ambiguous elsewhere says "not located" (no wrong highlight)', () => {
    const generic = 'Course syllabi and materials across 8 courses are included in Appendix B for review.';
    const root = mount(`
      <p>Standard 14: Curriculum</p><p>${generic}</p>
      <p>Standard 15: Curriculum</p><p>${generic}</p>
      <p>Standard 20: Field Experience</p><p>20d. Interns keep weekly logs signed by their site supervisor.</p>`);
    const r = locateInSource(root, { sectionId: 'correction-xyz', text: generic, standard: '20' });
    expect(r.kind).toBe('missing');
    expect(r.blocks).toHaveLength(0);
  });

  it('POSITIVE: text found nowhere → "missing", never a random block', () => {
    const root = mount(twoStandards());
    const r = locateInSource(root, {
      sectionId: 'correction-q',
      text: 'This sentence was typed by the coordinator and appears nowhere in the source document.',
      standard: '20',
    });
    expect(r.kind).toBe('missing');
  });

  it('NEGATIVE: a single-occurrence item is unaffected (found with or without a standard)', () => {
    const uniq = 'The evaluation plan is reviewed annually by the faculty committee in fall.';
    for (const standard of [null, '11', '3']) {
      const root = mount(twoStandards());
      const r = locateInSource(root, { sectionId: 'x', text: uniq, standard });
      expect(r.kind).toBe('anchor');
      expect(texts(r.blocks)).toEqual([`11a. ${uniq}`]);
    }
  });

  it('NEGATIVE: with no standard known, boilerplate still resolves (first occurrence, legacy behaviour)', () => {
    const root = mount(twoStandards());
    const r = locateInSource(root, { sectionId: null, text: BOILER });
    expect(r.kind).toBe('anchor');
    const all = leafBlocks(root);
    expect(all.indexOf(r.blocks[r.blocks.length - 1])).toBeLessThan(all.findIndex((b) => /^Standard 11/.test(b.textContent || '')));
  });

  it('standardRegions skips table-of-contents stubs and spans to the next standard', () => {
    const root = mount(`<p>Standard 11: Program Evaluation</p><p>Standard 12: Curriculum</p>${twoStandards()}`);
    const regs = standardRegions(leafBlocks(root), '11');
    expect(regs).toHaveLength(2);
    expect(regs[0][1] - regs[0][0]).toBe(1); // TOC line only
  });

  it('sync-scroll: pickOccurrence chooses the duplicate INSIDE the located span (Standard 11), not the first (Standard 8)', () => {
    const root = mount(twoStandards());
    const idx = buildTextIndex(root, 'p', (s) => normText(s).slice(0, 48));
    const cands = idx.get(normText(BOILER).slice(0, 48))!;
    expect(cands).toHaveLength(2);
    const r = locateInSource(root, { sectionId: 'i', text: BOILER, standard: '11' });
    expect(pickOccurrence(cands, r.blocks[0], r.blocks[r.blocks.length - 1])).toBe(cands[1]);
    // NEGATIVE: no located span → first occurrence (unchanged behaviour).
    expect(pickOccurrence(cands, null, null)).toBe(cands[0]);
    // A span that is a whole anchor section containing the candidate.
    const sec = mount(`<p>${BOILER}</p><section id="s"><p>${BOILER}</p></section>`);
    const c2 = buildTextIndex(sec, 'p', (s) => normText(s).slice(0, 48)).get(normText(BOILER).slice(0, 48))!;
    const s = sec.querySelector('section')!;
    expect(pickOccurrence(c2, s, s)).toBe(c2[1]);
  });
});

describe('Bug 4 — import-reminder system notes are hidden', () => {
  const html = `
    <section data-section-id="job1:4.b"><p>Real narrative text that the program wrote for this spec.</p></section>
    <section data-section-id="job1:apx:1a2b3c4d"><h3>Import reminder — appendix reference</h3><p>📎 See Appendix IX
(Reminder: import this appendix document as supporting evidence.)</p></section>
    <p>📎 See Appendix X (Reminder: import this appendix document as supporting evidence.)</p>
    <p>Reminder: students must submit the practicum log by week 10 of the term.</p>`;

  it('POSITIVE: reminder sections + legacy reminder paragraphs are hidden (not deleted)', () => {
    const root = mount(html);
    const n = hideImportReminders(root);
    expect(n).toBe(2);
    const apx = root.querySelector('[data-section-id="job1:apx:1a2b3c4d"]') as HTMLElement;
    expect(apx).not.toBeNull(); // still in the DOM
    expect(apx.hidden).toBe(true);
    const legacy = Array.from(root.querySelectorAll('p')).find((p) => /Appendix X/.test(p.textContent || '')) as HTMLElement;
    expect(legacy.hidden).toBe(true);
    // Hidden blocks are excluded from matching.
    expect(texts(leafBlocks(root)).join(' ')).not.toMatch(/Import reminder|Reminder: import/);
  });

  it('NEGATIVE: normal text containing the word "Reminder" is kept visible', () => {
    const root = mount(html);
    hideImportReminders(root);
    const keep = Array.from(root.querySelectorAll('p')).find((p) => /practicum log/.test(p.textContent || '')) as HTMLElement;
    expect(keep.hidden).toBe(false);
    expect((root.querySelector('[data-section-id="job1:4.b"]') as HTMLElement).hidden).toBe(false);
  });

  it('isImportReminderItem: by sectionId / heading / text; ordinary items are not reminders', () => {
    expect(isImportReminderItem({ sectionId: 'job:apx:1234' })).toBe(true);
    expect(isImportReminderItem({ sectionId: 'x', heading: 'Import reminder — appendix reference' })).toBe(true);
    expect(isImportReminderItem({ sectionId: 'x', snippet: '📎 A\n(Reminder: import this appendix document as supporting evidence.)' })).toBe(true);
    expect(isImportReminderItem({ sectionId: 'job:4.b', heading: '4.b', snippet: 'Reminder: students submit logs.' })).toBe(false);
  });
});
