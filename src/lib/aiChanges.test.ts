import { describe, expect, it } from 'vitest';
import type { TemplateChange } from '@datadesk/shared/templateChanges';
import { applyToDraft, draftToShape } from './aiChanges';
import { newColumn, newRule, validateDraft, type DraftTemplate } from './templateDraft';

const draft = (): DraftTemplate => ({
  name: 'Support tickets',
  description: 'Weekly export',
  hasHeaderRow: true,
  allowExtraColumns: true,
  columns: [
    { ...newColumn('ticket_id', 'integer'), uid: 'u1', savedKey: 'ticket_id', savedName: 'ticket_id', required: true, aliasesText: 'Ticket #, id', rules: [newRule('unique')] },
    // the user is half-way through typing a rule value: it must survive untouched
    { ...newColumn('confidence', 'number'), uid: 'u2', savedKey: 'confidence', savedName: 'confidence', rules: [{ ...newRule('min'), value: '0.' }] },
    { ...newColumn('source_url', 'url'), uid: 'u3', savedKey: 'source_url', savedName: 'source_url' },
  ],
});

describe('draftToShape', () => {
  it('gives the assistant the keys saving would use and the rules as the API sees them', () => {
    const s = draftToShape(draft());
    expect(s.columns.map((c) => c.key)).toEqual(['ticket_id', 'confidence', 'source_url']);
    expect(s.columns[0]).toMatchObject({ aliases: ['Ticket #', 'id'], rules: [{ type: 'unique', params: {}, severity: 'error' }] });
  });
});

describe('applyToDraft', () => {
  const changes: TemplateChange[] = [
    { op: 'add_column', after: 'ticket_id', column: { key: 'priority', name: 'Priority', type: 'select', required: true, delimiter: null, aliases: ['prio'], rules: [] } },
    { op: 'set_rule', key: 'priority', rule: { type: 'allowed_values', params: { values: ['low', 'high'], case_sensitive: false }, severity: 'error' } },
    { op: 'remove_column', key: 'source_url' },
    { op: 'update_column', key: 'ticket_id', set: { type: 'text' } },
  ];

  it('applies the suggestion, keeps untouched columns exactly (same object, half-typed values), and reports what it touched', () => {
    const before = draft();
    const r = applyToDraft(before, changes);
    expect(r.results.map((x) => x.status)).toEqual(['applied', 'applied', 'applied', 'applied']);
    expect(r.draft.columns.map((c) => c.name)).toEqual(['ticket_id', 'Priority', 'confidence']);
    expect(r.draft.columns[2]).toBe(before.columns[1]); // untouched: the very same object
    expect(r.draft.columns[0]).toMatchObject({ uid: 'u1', savedKey: 'ticket_id', type: 'text', aliasesText: 'Ticket #, id', rules: [{ type: 'unique' }] });
    expect(r.draft.columns[1]).toMatchObject({ name: 'Priority', required: true, aliasesText: 'prio', rules: [{ type: 'allowed_values', valuesText: 'low\nhigh' }] });
    expect(r.touched.sort()).toEqual(['priority', 'source_url', 'ticket_id']);
    expect(r.diff.counts).toEqual({ added: 1, removed: 1, changed: 1 });
  });

  it('a new column keeps the key the assistant gave it while its name is unchanged (so later changes find it)', () => {
    const r = applyToDraft(draft(), changes);
    expect(draftToShape(r.draft).columns.map((c) => c.key)).toEqual(['ticket_id', 'priority', 'confidence']);
    const renamed = { ...r.draft, columns: r.draft.columns.map((c) => (c.name === 'Priority' ? { ...c, name: 'Urgency' } : c)) };
    expect(draftToShape(renamed).columns[1].key).toBe('urgency');
  });

  it('re-applying to a draft the user edited since: changes that no longer fit are skipped, the rest apply', () => {
    const edited = draft();
    edited.columns = edited.columns.filter((c) => c.name !== 'source_url');
    const r = applyToDraft(edited, changes);
    expect(r.results.map((x) => x.status)).toEqual(['applied', 'applied', 'skipped', 'applied']);
    expect(r.results[2]).toEqual({ status: 'skipped', reason: 'There is no column "source_url".' });
  });

  it('the result is a normal draft that the builder validates and saves as usual', () => {
    const r = applyToDraft({ ...draft(), columns: draft().columns.filter((c) => c.name !== 'confidence') }, changes);
    const checked = validateDraft(r.draft);
    expect(checked.ok).toBe(true);
    expect(checked.ok && checked.input.columns.map((c) => [c.key, c.type])).toEqual([
      ['ticket_id', 'text'],
      ['priority', 'select'],
    ]);
  });

  it('template-level changes', () => {
    const r = applyToDraft(draft(), [{ op: 'update_template', set: { name: 'Tickets', description: undefined, allowExtraColumns: false } }]);
    expect(r.draft).toMatchObject({ name: 'Tickets', description: '', allowExtraColumns: false });
  });
});
