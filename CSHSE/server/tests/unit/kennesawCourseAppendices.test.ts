/**
 * Kennesaw 2026-12-02 (Monica Nandan) regression:
 *  1. ~170 "APPENDIX XII …" course files stayed unassigned — their appendix is a
 *     COURSE cited by many answers, not a standard → appendixCitationRoute.
 *  2. The syllabi live behind links in "APPENDIX IV 1 SYLLABI LINKS.docx" →
 *     linkedPages (link labels, Simple Syllabus JSON → text).
 *  3. 20.d stayed red — the reviewer never saw the cited appendices' files →
 *     selectCitedEvidence.
 *  4. "Unwritten 175" — placeholders of 10 re-imports stacked up →
 *     document parse replaces them + pruneAnsweredPlaceholders.
 */
import { describe, expect, it } from 'vitest';
import {
  appendixCitations,
  appendixCitationRoute,
  appendixCourseName,
  appendixRoute,
  NarrativeTuple,
} from '../../src/services/evidenceStandardSuggester';
import {
  extractLinkRefs,
  isLinkListDocument,
  isSkippableUrl,
  simpleSyllabusDoc,
  simpleSyllabusText,
} from '../../src/services/linkedPages';
import { bestWindow, citedAppendixNumbers, courseCodes, selectCitedEvidence } from '../../src/services/citedEvidence';
import { buildEmptyReviewState, mergeImportIntoReviewState, pruneAnsweredPlaceholders } from '../../src/services/aiReviewMerge';

const LIST = [
  'See Appendix XI HS 2100 Overview of Human Services Course: PowerPoints, lectures, sample papers, assignments, quizzes etc.',
  'See Appendix XII HS 2200 Fundamentals of Nonprofits Course: PowerPoints, lectures, sample papers, assignments, quizzes etc.',
  'See Appendix XVII HS 3200 Policy &amp; Advocacy Course: PowerPoints, lectures, sample papers, assignments, quizzes etc.',
].join('\n');

const narratives: NarrativeTuple[] = [
  { standardCode: '12', specCode: 'b', content: `${LIST}\nSmall groups: students run board meetings of a nonprofit governing board and practice group facilitation.` },
  { standardCode: '13', specCode: 'f', content: `${LIST}\nNonprofit management, volunteer management and staff supervision are taught in HS 2200.` },
  { standardCode: '20', specCode: 'd', content: `See Appendix XI HS 2100 Overview of Human Services Course: PowerPoints etc.\nSee Appendix XVII HS 3200 Policy & Advocacy Course: etc.\nSee Appendix IV Standard 4 Program Evaluation 1 Syllabi Links\nStudents learn self-care strategies, burnout prevention and compassion fatigue in HS 2100 and HS 3200.` },
  { standardCode: '4', specCode: 'a', content: 'See Appendix IV Standard 4 Program Evaluation. Appendix IV Standard IV holds the evaluation data.' },
];

describe('course appendices cited by many answers (POSITIVE)', () => {
  it('indexes which answers cite each appendix — "Appendix X" never matches inside "Appendix XI"', () => {
    const c = appendixCitations([...narratives, { standardCode: '9', specCode: 'a', content: 'See Appendix X Faculty Matrix' }]);
    expect((c.get(12) || []).map((x) => `${x.std}.${x.spec}`).sort()).toEqual(['12.b', '13.f']);
    expect((c.get(10) || []).map((x) => `${x.std}.${x.spec}`)).toEqual(['9.a']);
    expect((c.get(11) || []).length).toBe(3);
  });

  it('reads the course name the self-study gives the appendix', () => {
    expect(appendixCourseName(narratives, 12)).toBe('HS 2200 Fundamentals of Nonprofits');
    expect(appendixCourseName(narratives, 17)).toBe('HS 3200 Policy & Advocacy');
  });

  it('files an appendix file under the citing answer its content matches best', () => {
    const r = appendixCitationRoute(
      { filename: 'APPENDIX XII HS2200 - C9 - Managing Staff & Volunteers.pdf', text: 'Chapter 9 volunteer management and staff supervision in nonprofit management' },
      narratives
    );
    expect(r).not.toBeNull();
    expect(`${r!.standardCode}.${r!.specCode}`).toBe('13.f');
    expect(r!.confidence).toBeGreaterThanOrEqual(0.9); // filed, not just suggested
    expect(r!.citedIn.sort()).toEqual(['12.b', '13.f']);
    expect(r!.rationale).toMatch(/Appendix XII \(HS 2200 Fundamentals of Nonprofits\) is cited in 2 answers/);
  });

  it('a close content match still beats "the answer that cites it most"', () => {
    const many: NarrativeTuple[] = [
      { standardCode: '12', specCode: 'b', content: 'See Appendix XXIII HS 4950 Advanced Internship Course: etc. See Appendix XXIII again. Appendix XXIII. Groups.' },
      { standardCode: '20', specCode: 'c', content: 'See Appendix XXIII HS 4950 Advanced Internship Course. Self-care, compassion fatigue and burnout are discussed in seminar.' },
      { standardCode: '20', specCode: 'd', content: 'See Appendix XXIII HS 4950 Advanced Internship Course. Self-care strategies and a self-care plan; burnout prevention.' },
    ];
    const r = appendixCitationRoute({ filename: 'APPENDIX XXIII Sample PPT Trauma Work and Self-Care.docx', text: 'Self-care strategies for helpers: compassion fatigue, burnout. Each intern writes a self-care plan.' }, many);
    expect(['20.c', '20.d']).toContain(`${r!.standardCode}.${r!.specCode}`);
    expect(r!.rationale).toMatch(/content matches that answer best/);
  });

  it('an earlier AI choice that is one of the citing answers wins', () => {
    const r = appendixCitationRoute({ filename: 'APPENDIX XII Jeopardy Review.pptx', text: '' }, narratives, { standardCode: '12', specCode: 'b' });
    expect(`${r!.standardCode}.${r!.specCode}`).toBe('12.b');
  });

  it('appendixRoute uses the citations when the appendix is not mapped to a standard (no Appendix 12 → Standard 12 guess)', () => {
    const r = appendixRoute({ filename: 'APPENDIX XII Assignment A-Georgia Legislative Bill Analysis.docx' }, narratives);
    expect(r && r.source).toBe('filename');
    expect(['12.b', '13.f']).toContain(`${r!.standardCode}.${r!.specCode}`);
    expect(r!.confidence).toBe(0.9);
  });
});

describe('course appendices (NEGATIVE)', () => {
  it('a standard-mapped appendix keeps its standard route', () => {
    const r = appendixRoute({ filename: 'APPENDIX IV 9 Alumni Survey Data.pdf' }, narratives);
    expect(r!.standardCode).toBe('4');
    expect((r as any).citedIn).toBeUndefined();
  });

  it('an appendix no answer cites is not filed by citation', () => {
    expect(appendixCitationRoute({ filename: 'APPENDIX XXIII Sample Paper.docx' }, narratives)).toBeNull();
    const fallback = appendixRoute({ filename: 'APPENDIX XXIII Sample Paper.docx' }, narratives);
    expect(fallback).toBeNull(); // 23 > 21 standards: no guess at all
  });

  it('a file without an appendix name is not routed', () => {
    expect(appendixCitationRoute({ filename: 'Videos.docx' }, narratives)).toBeNull();
  });
});

describe('links documents and Simple Syllabus pages', () => {
  const doc = [
    'LINKS TO SYLLABI FOR HUMAN SERVICES',
    'HS 2100: OVERVIEW OF HUMAN SERVICES:',
    'Spring 2026 = HS2100 (01): https://kennesaw.simplesyllabus.com/en-US/doc/voft1n8wk/Spring-Semester-2026-HS-2100-Section-01-%2817528%29?mode=view ',
    'Fall 2026 = HS2100 (01): https://kennesaw.simplesyllabus.com/en-US/doc/nb2shyzoe/Fall-Semester-2026-HS-2100-01-%2882653%29?mode=view',
    'HS 2400: Interviewing Skills for the Helping Professions',
    'Spring 2026 = HS2400 (01): https://kennesaw.simplesyllabus.com/en-US/doc/htn7h6f86/Spring-2026?mode=view; ',
  ].join('\n');

  it('labels each link with its course heading and term (POSITIVE)', () => {
    const refs = extractLinkRefs(doc);
    expect(refs).toHaveLength(3);
    expect(refs[1].label).toBe('HS 2100: OVERVIEW OF HUMAN SERVICES — Fall 2026 = HS2100 (01)');
    expect(refs[2].url.endsWith('mode=view')).toBe(true); // trailing ";" stripped
    expect(refs[2].label).toMatch(/^HS 2400: Interviewing Skills/);
  });

  it('recognises a links document; an ordinary paper with a citation is not one (NEGATIVE)', () => {
    expect(isLinkListDocument('APPENDIX IV 1 SYLLABI LINKS.docx', doc)).toBe(true);
    expect(isLinkListDocument('Sample Paper.docx', 'Long essay text.\n'.repeat(40) + 'Source: https://example.org/a\n')).toBe(false);
    expect(isSkippableUrl('https://www.youtube.com/watch?v=x')).toBe(true);
  });

  it('maps a Simple Syllabus page to its public JSON and extracts the text', () => {
    expect(simpleSyllabusDoc('https://kennesaw.simplesyllabus.com/en-US/doc/nb2shyzoe/Fall-Semester-2026?mode=view'))
      .toEqual({ host: 'kennesaw.simplesyllabus.com', code: 'nb2shyzoe' });
    expect(simpleSyllabusDoc('https://example.org/doc/abc')).toBeNull();
    const t = simpleSyllabusText({ items: [{ doc_data: { title: 'HS 2100 01 (82653)', sub_title: 'Overview of Human Services', term: { name: 'Fall Semester 2026' },
      components: [{ sort_order: 2, html: '<h3>Course Learning Outcomes</h3><p>Evaluate strategies for self-care &amp; wellness</p>' }, { sort_order: 1, html: '<div>Wellstar College</div>' }] } }] });
    expect(t.title).toBe('HS 2100 01 (82653) · Overview of Human Services · Fall Semester 2026');
    expect(t.text.indexOf('Wellstar')).toBeLessThan(t.text.indexOf('Course Learning Outcomes'));
    expect(t.text).toContain('self-care & wellness');
  });
});

describe('coverage reads the appendices an answer cites', () => {
  const candidates = [
    { id: 'a', name: 'APPENDIX XI Week 4 Self-Care and Burnout.pptx', text: 'Lecture: self-care strategies, compassion fatigue and burnout prevention for helpers. Build a self-care plan.' },
    { id: 'b', name: 'APPENDIX XI History of Asylums.pptx', text: 'Deinstitutionalization and the asylum era in the nineteenth century.' },
    { id: 'c', name: 'APPENDIX XII HS2200 Nonprofit Boards.pdf', text: 'Self-care for board members and burnout prevention strategies.' },
    { id: 'd', name: 'APPENDIX IV 1 SYLLABI LINKS — HS 2100 01 (82653) · Overview of Human Services', text: 'Course outcomes: evaluate strategies for self-care and stress awareness.', isLinkedPage: true },
    { id: 'e', name: 'APPENDIX IV 1 SYLLABI LINKS — HS 2100 W01 · Overview of Human Services', text: 'Course outcomes: evaluate strategies for self-care and stress.', isLinkedPage: true },
    { id: 'f', name: 'APPENDIX IV 1 SYLLABI LINKS — HS 2400 01 · Interviewing Skills', text: 'Self-care strategies in interviewing practice.', isLinkedPage: true },
  ];
  const narr = narratives.find((n) => n.specCode === 'd' && n.standardCode === '20')!.content;

  it('POSITIVE: picks the cited appendix files that match the specification, one syllabus per named course', () => {
    const out = selectCitedEvidence({ specPrompt: 'Strategies for self-care.', narrativeText: narr, candidates });
    const ids = out.map((o) => o.id);
    expect(ids).toContain('a');
    expect(ids.filter((x) => x === 'd' || x === 'e')).toHaveLength(1); // HS 2100 once
    expect(out.find((o) => o.id === 'a')!.snippet).toMatch(/self-care/);
  });

  it('NEGATIVE: skips uncited appendices, unnamed courses and off-topic files', () => {
    const ids = selectCitedEvidence({ specPrompt: 'Strategies for self-care.', narrativeText: narr, candidates }).map((o) => o.id);
    expect(ids).not.toContain('c'); // Appendix XII is not cited in 20.d
    expect(ids).not.toContain('f'); // HS 2400 is not named in 20.d
    expect(ids).not.toContain('b'); // nothing about self-care
    expect(selectCitedEvidence({ specPrompt: 'x', narrativeText: 'no appendix cited here', candidates })).toEqual([]);
  });

  it('POSITIVE (21.f): the syllabus of a NAMED course is shown even when it never uses the prompt\'s words', () => {
    const narr21f = 'See Appendix IV Standard 4 Program Evaluation 1 Syllabi Links. HS 3000 students meet once a week (approx. 1.5 hrs).';
    const cands = [
      { id: 's3000', name: 'APPENDIX IV 1 SYLLABI LINKS — HS 3000 W01 · Foundation Internship', text: 'Class meets weekly on Tuesdays. Field placement 120 hours. Learning contract and competency logs.', isLinkedPage: true },
      { id: 's2400', name: 'APPENDIX IV 1 SYLLABI LINKS — HS 2400 01 · Interviewing Skills', text: 'Class meets weekly.', isLinkedPage: true },
      { id: 'p', name: 'APPENDIX IV Program Evaluation Data.xlsx', text: 'Enrollment counts by term.' },
    ];
    const ids = selectCitedEvidence({ specPrompt: 'Seminars are held at least every two weeks, separate from field hours.', narrativeText: narr21f, candidates: cands }).map((o) => o.id);
    expect(ids).toContain('s3000');
    expect(ids).not.toContain('s2400'); // NEGATIVE: course not named in the answer
    expect(ids).not.toContain('p'); // NEGATIVE: ordinary file still needs a prompt-word hit
  });

  it('helpers', () => {
    expect([...citedAppendixNumbers('See Appendix XI and appendix 4; Appendix X.')].sort((a, b) => a - b)).toEqual([4, 10, 11]);
    expect([...courseCodes('HS 2100, HHS4800 and HS 3200')]).toEqual(['HS2100', 'HHS4800', 'HS3200']);
    const w = bestWindow('a '.repeat(2000) + 'self-care strategies here', new Map([['self', 3], ['care', 3], ['strategies', 3]]));
    expect(w.snippet).toMatch(/self-care strategies/);
  });
});

describe('"Unwritten" prompts', () => {
  const answeredState: any = {
    buckets: {
      '15.a': { standardCode: '15', specCode: 'a', narratives: [{ sectionId: 'n1', snippet: 'answer' }] },
      '9.a': { standardCode: '9', specCode: 'a', narratives: [{ sectionId: 'n2', snippet: 'answer' }] },
    },
    introductions: { document: { items: [{ heading: '2a. Describe the organizational structure', snippet: 'x' }] } },
  };

  it('POSITIVE: prompts answered elsewhere, section titles and duplicates are dropped', () => {
    const out = pruneAnsweredPlaceholders([
      { paragraphIndex: 1, heading: 'Standard 15 a. Knowledge skills to analyze and assess the needs of clients' },
      { paragraphIndex: 2, heading: 'Standard 9: The program shall have adequate faculty, staff, and program resources.', standardHint: '9' },
      { paragraphIndex: 3, heading: '2. Describe the institution.' },
      { paragraphIndex: 4, heading: 'I. GENERAL PROGRAM CHARACTERISTICS' },
      { paragraphIndex: 5, heading: 'B. Field Experience' },
      { paragraphIndex: 6, heading: '21d. Provide a copy of the current field manual', standardHint: '21', specHint: 'd' },
      { paragraphIndex: 7, heading: '21d. Provide a copy of the current field manual', standardHint: '21', specHint: 'd' },
    ], answeredState);
    expect(out.map((p) => p.paragraphIndex)).toEqual([6]);
  });

  it('NEGATIVE: a prompt that is really unanswered stays', () => {
    const out = pruneAnsweredPlaceholders([{ heading: 'B. Include a glossary of terms as they are used in the self-study' }], answeredState);
    expect(out).toHaveLength(1);
  });

  it('a new document parse REPLACES the earlier imports’ prompts instead of adding to them', () => {
    const state = buildEmptyReviewState();
    const doc = (importId: string, file: string, n: number) => ({
      importId, sourceFilename: file, sourceContentHash: importId, importedAt: new Date(), reimport: false,
      buckets: { '1.a': { standardCode: '1', specCode: 'a', narratives: [{ sectionId: `${importId}-n`, snippet: 'a' }], evidenceText: [], evidenceFiles: [] } },
      tags: [], cvs: [], evidenceDocs: [], introductions: {},
      placeholderSections: Array.from({ length: n }, (_, i) => ({ paragraphIndex: i, heading: `21${'abcdefghij'[i]}. Provide item ${i}` })),
    });
    mergeImportIntoReviewState(state, doc('imp-1', 'SELF STUDY (1).docx', 5));
    // the client autosave writes placeholders back without their source fields
    state.placeholderSections = state.placeholderSections.map((p: any) => ({ paragraphIndex: p.paragraphIndex, heading: p.heading }));
    mergeImportIntoReviewState(state, doc('imp-2', 'SELF STUDY (2).docx', 4));
    expect(state.placeholderSections).toHaveLength(4);
    expect(state.placeholderSections.every((p: any) => p.sourceImportId === 'imp-2')).toBe(true);
  });
});
