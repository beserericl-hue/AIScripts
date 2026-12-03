import { describe, expect, it } from 'vitest';
import { isCvDoc, looksLikePersonName, docBaseName } from './evidenceDocKinds';

describe('isCvDoc (Kennesaw CV files uploaded as papers)', () => {
  it('POSITIVE: person-named appendix files whose text opens with that person are CVs', () => {
    expect(isCvDoc({ title: 'APPENDIX VI KIMBERLY R. VEIRA', extractedText: 'KIMBERLY R. VEIRA, LCSW  Atlanta, Georgia' })).toBe(true);
    expect(isCvDoc({ title: 'APPENDIX VI EMILY LANEY.docx', extractedText: 'Emily  Laney,  LMSW   Talented  nonprofit  executive' })).toBe(true);
    expect(isCvDoc({ title: 'APPENDIX VI Dr. SIDRAH KHAN', extractedText: 'Sidrah Aslam Khan Clinical Assistant Professor' })).toBe(true);
    expect(isCvDoc({ title: 'APPENDIX VI Hans A. Skott-Myhre', extractedText: '' })).toBe(true);
    expect(isCvDoc({ title: 'Some file', extractedText: 'CURRICULUM  VITAE  DARLENE RODRIGUEZ' })).toBe(true);
    // names that CONTAIN a non-name word are still names
    expect(isCvDoc({ title: 'APPENDIX VI JORDAN T. EXAMPLE', extractedText: 'Jordan T. Example, Ph.D., LMSW' })).toBe(true);
    expect(isCvDoc({ title: 'APPENDIX VI Priya Datta', extractedText: 'Priya Datta, MSW' })).toBe(true);
    expect(isCvDoc({ title: 'APPENDIX VI Riley Sample', extractedText: 'CURRICULUM VITAE Riley Sample, MSW' })).toBe(true);
  });
  it('NEGATIVE (Kennesaw files): activities and CITI certificates are not CVs', () => {
    expect(isCvDoc({ title: 'APPENDIX XII POLICY debate activity', extractedText: 'POLICY & ADVOCACY – IN-CLASS LEGISLATIVE DEBATE' })).toBe(false);
    expect(isCvDoc({ title: 'APPENDIX XX citiCompletionReport Rani Shine', extractedText: 'COLLABORATIVE INSTITUTIONAL TRAINING INITIATIVE' })).toBe(false);
  });
  it('NEGATIVE: course files, syllabi, data and rubrics are not CVs', () => {
    expect(isCvDoc({ title: 'APPENDIX XVI HS 3110 Movie Critique rubric', extractedText: 'Rubric' })).toBe(false);
    expect(isCvDoc({ title: 'APPENDIX XX KSU-HHS3500-F2026Syllabus-DXR', docSubKind: 'syllabus' })).toBe(false);
    expect(isCvDoc({ title: '1 KENNESAW CAMPUS MAP', extractedText: '/two.lat M /one.lat' })).toBe(false);
    expect(isCvDoc({ title: 'Advisory Board Minutes', extractedText: 'Minutes of the advisory board' })).toBe(false);
    expect(isCvDoc({ title: 'APPENDIX III Jane Smith', extractedText: 'Letter of support from the agency director' })).toBe(false);
    expect(isCvDoc({ title: 'Academic Term and Gender', extractedText: 'Enrollment by Academic Term and Gender' })).toBe(false);
    expect(isCvDoc({ title: 'Education Outcomes HS Alumni (1)', extractedText: 'Education Outcomes Alumni Pathways' })).toBe(false);
    expect(isCvDoc({ title: 'APPENDIX XX citiCompletionCertificate Rani Shine', extractedText: '1601 SW 80th Terrace' })).toBe(false);
  });
  it('helpers', () => {
    expect(docBaseName({ title: 'APPENDIX VI EMILY LANEY.docx' })).toBe('EMILY LANEY');
    expect(looksLikePersonName('Oluwayomi K. Paseda')).toBe(true);
    expect(looksLikePersonName('Enrollment Data 2025')).toBe(false);
  });
});
