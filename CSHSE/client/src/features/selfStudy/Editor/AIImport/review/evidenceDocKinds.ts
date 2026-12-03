/**
 * Kennesaw 2026-12-03 — "I uploaded the CVs twice but CVs shows 0." Bulk-uploaded
 * files all arrive as docSubKind 'paper'; a faculty CV is recognised here from
 * the file itself so Review lists it under CVs (and not under Papers).
 */
export type DocLike = {
  docSubKind?: string;
  title?: string;
  fileName?: string;
  sourceFilename?: string;
  extractedText?: string;
  summary?: string;
};

const CV_TEXT_RE = /\bcurriculum\s+vitae?\b/i;
// Stems matched at WORD STARTS ("policy", "citiCompletion…"), plus a few whole
// words — never inside a word: "Datta", "Termini", "Mapp", "Example" are names.
const NOT_A_NAME_STEM_RE =
  /\d|\b(?:syllab|course|lecture|rubric|quiz|report|survey|minute|polic|handbook|manual|chart|table|matrix|assessment|evaluation|program|standard|appendix|paper|ppt|week|module|agenda|letter|catalog|student|faculty|advisory|board|enrollment|internship|seminar|presentation|guide|template|summar|overview|schedule|certificat|transcript|citi|outcome|education|alumni|gender|academic|demographic|graduat|retention|transfer|debate|activit|completion)/i;
const NOT_A_NAME_WORD_RE = /\b(?:exams?|data|plans?|forms?|maps?|links?|samples?|units?|list|term|and|of|the|for|in|on|to|by|with|at)\b/i;
const NOT_A_NAME_RE = { test: (s: string) => NOT_A_NAME_STEM_RE.test(s) || NOT_A_NAME_WORD_RE.test(s) };

/** The file's own name without "APPENDIX XII " / extension / "(2)" noise. */
export function docBaseName(d: DocLike): string {
  const raw = d.title || d.fileName || d.sourceFilename || '';
  return raw
    .replace(/\.[a-z0-9]{2,5}$/i, '')
    .replace(/^\s*appendix\s+[ivxlc\d]+[\s.:–-]*/i, '')
    .replace(/\(\d+\)\s*$/, '')
    .replace(/\b(dr|prof)\.?\s+/i, '')
    .trim();
}

/** "KIMBERLY R. VEIRA", "Oluwayomi K. Paseda", "GREEN SMITH" — 2–4 name words. */
export function looksLikePersonName(s: string): boolean {
  if (!s || NOT_A_NAME_RE.test(s)) return false;
  const words = s.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 4) return false;
  return words.every((w) => /^[A-Za-z][A-Za-z'’-]*\.?$/.test(w) || /^[A-Z]\.$/.test(w));
}

export function isCvDoc(d: DocLike): boolean {
  if (d.docSubKind === 'syllabus') return false;
  const text = (d.extractedText || d.summary || '').slice(0, 4000);
  if (CV_TEXT_RE.test(text.slice(0, 1500))) return true;
  const name = docBaseName(d);
  if (!looksLikePersonName(name)) return false;
  // A person-named file: a CV when its text opens with that person (or has no
  // readable text at all — a scanned CV).
  if (!text.trim()) return true;
  const head = text.slice(0, 400).toLowerCase().replace(/\s+/g, ' ');
  const surname = name.split(/\s+/).filter((w) => w.replace(/\./g, '').length > 1).pop() || '';
  return !!surname && head.includes(surname.toLowerCase().replace(/[’']/g, "'").split('-')[0]);
}
