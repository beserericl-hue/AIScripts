/**
 * Kennesaw 2026-12-07 — "Import reminder — appendix reference" system notes
 * must never be written into the editor / Compare source as document text.
 */
import { describe, it, expect } from 'vitest';
import { isImportReminderItem, stripImportReminderHtml } from '../../src/services/importReminder';

const REMINDER = {
  sectionId: 'job123:apx:1a2b3c4d',
  heading: 'Import reminder — appendix reference',
  snippet: '\u{1F4CE} See Appendix IX\n(Reminder: import this appendix document as supporting evidence.)',
};

describe('isImportReminderItem', () => {
  it('POSITIVE: recognised by sectionId, heading or reminder text', () => {
    expect(isImportReminderItem(REMINDER)).toBe(true);
    expect(isImportReminderItem({ sectionId: 'job:apx:0001' })).toBe(true);
    expect(isImportReminderItem({ sectionId: 'x', heading: 'Import reminder - appendix reference' })).toBe(true);
    expect(isImportReminderItem({ sectionId: 'x', snippet: REMINDER.snippet })).toBe(true);
  });

  it('NEGATIVE: ordinary evidence text — even one using the word "Reminder" — is not a reminder', () => {
    expect(isImportReminderItem({ sectionId: 'job:4.b:ev1', heading: 'Policy', snippet: 'Reminder: students submit logs weekly.' })).toBe(false);
    expect(isImportReminderItem({ sectionId: 'job:tbl:1', heading: 'Table: Enrollment', snippet: 'Year 2023 2024' })).toBe(false);
    expect(isImportReminderItem(null)).toBe(false);
  });
});

describe('stripImportReminderHtml', () => {
  it('POSITIVE: removes a previously materialized reminder paragraph, keeps the rest', () => {
    const html = `<p>Faculty handbook excerpt.</p>\n\n<p>\u{1F4CE} See Appendix IX\n(Reminder: import this appendix document as supporting evidence.)</p>\n\n<p>Advising policy.</p>`;
    const out = stripImportReminderHtml(html);
    expect(out).not.toMatch(/Reminder: import/);
    expect(out).toContain('<p>Faculty handbook excerpt.</p>');
    expect(out).toContain('<p>Advising policy.</p>');
  });

  it('NEGATIVE: HTML without a reminder is returned unchanged', () => {
    const html = '<p>Reminder: the practicum log is due in week ten.</p><ul><li>a</li></ul>';
    expect(stripImportReminderHtml(html)).toBe(html);
    expect(stripImportReminderHtml('')).toBe('');
  });
});
