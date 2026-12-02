import { describe, expect, it } from 'vitest';
import { wireAnswerSchema, type WireAnswer } from './aiWire';
import {
  EMPTY_TEMPLATE,
  applyChanges,
  checkTemplate,
  diffTemplates,
  evaluateAnswer,
  needsConfirmation,
  normalizeWire,
  templateErrors,
  toChanges,
  wireRuleToRule,
  type TemplateChange,
  type TemplateShape,
} from './templateChanges';

/** Support tickets v2, as in db/seeds/dev_seed.sql and fixtures/ai/support_tickets_v2.template.json. */
const TICKETS: TemplateShape = {
  name: 'Support tickets',
  description: 'Weekly export of labelled support tickets for the ML review queue.',
  hasHeaderRow: true,
  allowExtraColumns: true,
  columns: [
    { key: 'ticket_id', name: 'ticket_id', type: 'integer', required: true, delimiter: null, aliases: ['Ticket #', 'ticket id', 'id'], rules: [{ type: 'unique', params: {}, severity: 'error' }] },
    { key: 'text', name: 'text', type: 'text', required: true, delimiter: null, aliases: ['message', 'body'], rules: [{ type: 'max_length', params: { value: 500 }, severity: 'error' }] },
    { key: 'label', name: 'label', type: 'select', required: true, delimiter: null, aliases: ['category'], rules: [{ type: 'allowed_values', params: { values: ['bug', 'praise', 'billing', 'question', 'feature_request'], case_sensitive: false }, severity: 'error' }] },
    { key: 'tags', name: 'tags', type: 'multiselect', required: false, delimiter: ',', aliases: [], rules: [] },
    { key: 'confidence', name: 'confidence', type: 'number', required: false, delimiter: null, aliases: ['score'], rules: [{ type: 'max', params: { value: 1 }, severity: 'error' }, { type: 'min', params: { value: 0.6 }, severity: 'warning', message: 'Low confidence: double-check the label' }] },
    { key: 'needs_review', name: 'needs_review', type: 'boolean', required: false, delimiter: null, aliases: [], rules: [] },
    { key: 'created_at', name: 'created_at', type: 'date', required: true, delimiter: null, aliases: ['created', 'date'], rules: [] },
    { key: 'source_url', name: 'source_url', type: 'url', required: false, delimiter: null, aliases: ['url', 'link'], rules: [] },
  ],
};

const wire = (...changes: object[]): WireAnswer => wireAnswerSchema.parse({ reply: 'ok', changes, warnings: [] });
const evaluate = (...changes: object[]) => evaluateAnswer(TICKETS, wire(...changes));
const col = (t: TemplateShape, key: string) => t.columns.find((c) => c.key === key)!;
const keys = (t: TemplateShape) => t.columns.map((c) => c.key);

describe('the fixture template is valid', () => {
  it('has no validation errors', () => expect(templateErrors(TICKETS)).toEqual([]));
});

// ---------------------------------------------------------------- the two failures from the M0 real run

describe('regressions from the real run (M0)', () => {
  it('update_column_and_rule: a rule put inside update_column becomes its own set_rule', () => {
    // What the model most likely sent: the max-length rule inside an otherwise empty update_column on text.
    const e = evaluate(
      { op: 'update_column', key: 'confidence', column: { required: true } },
      { op: 'update_column', key: 'text', column: {}, rule: { type: 'max_length', value: '1000' } },
    );
    expect(e.ok).toBe(true);
    expect(e.changes.map((c) => `${c.op} ${'key' in c ? c.key : ''}`)).toEqual(['update_column confidence', 'set_rule text']);
    expect(col(e.template, 'text').rules).toEqual([{ type: 'max_length', params: { value: 1000 }, severity: 'error' }]);
    expect(col(e.template, 'confidence').required).toBe(true);
    expect(e.notes).toEqual(['Moved a max_length rule out of the column change into its own rule change.']);
  });

  it('…and a rule inside an update_column that also changes fields: both are kept', () => {
    const e = evaluate({ op: 'update_column', key: 'text', column: { required: false }, rule: { type: 'max_length', value: '1000' } });
    expect(e.changes.map((c) => c.op)).toEqual(['update_column', 'set_rule']);
    expect(col(e.template, 'text')).toMatchObject({ required: false, rules: [{ type: 'max_length', params: { value: 1000 } }] });
  });

  it('type_change_with_rule: remove + re-add of ticket_id becomes a type change that keeps aliases, unique and position', () => {
    const e = evaluate(
      { op: 'remove_column', key: 'ticket_id' },
      { op: 'add_column', column: { key: 'ticket_id', name: 'ticket_id', type: 'text', required: true } },
      { op: 'set_rule', key: 'ticket_id', rule: { type: 'regex', pattern: '^TCK-\\d{4,}$' } },
    );
    expect(e.ok).toBe(true);
    expect(e.changes.map((c) => c.op)).toEqual(['update_column', 'set_rule']);
    expect(keys(e.template)[0]).toBe('ticket_id');
    expect(col(e.template, 'ticket_id')).toMatchObject({
      type: 'text',
      aliases: ['Ticket #', 'ticket id', 'id'],
      rules: [{ type: 'unique' }, { type: 'regex', params: { pattern: '^TCK-\\d{4,}$', flags: '' } }],
    });
    expect(e.notes[0]).toBe('Changed ticket_id in place instead of removing and re-adding it, so it keeps its aliases, rules and position.');
  });

  it('…also when the re-added column only matches by name, carries a rule, or is placed somewhere', () => {
    const e = evaluate(
      { op: 'remove_column', key: 'source_url' },
      { op: 'add_column', after: 'ticket_id', column: { name: 'SOURCE_URL', type: 'text', aliases: ['origin'] }, rule: { type: 'max_length', value: '2000' } },
    );
    expect(e.changes.map((c) => c.op)).toEqual(['update_column', 'move_column', 'set_rule']);
    expect(keys(e.template).slice(0, 2)).toEqual(['ticket_id', 'source_url']);
    expect(col(e.template, 'source_url')).toMatchObject({ name: 'SOURCE_URL', type: 'text', aliases: ['origin'], rules: [{ type: 'max_length' }] });
  });

  it('a real replacement of one column by a different one is left alone', () => {
    const e = evaluate({ op: 'remove_column', key: 'source_url' }, { op: 'add_column', column: { name: 'priority', type: 'select' } });
    expect(e.changes.map((c) => c.op)).toEqual(['remove_column', 'add_column']);
    expect(e.notes).toEqual([]);
  });
});

// ---------------------------------------------------------------- normalizeWire details

describe('normalizeWire', () => {
  it('splits a rule off a new column and points it at the key the column will get', () => {
    const { answer, notes } = normalizeWire(wire({ op: 'add_column', column: { name: 'Label', type: 'select' }, rule: { type: 'allowed_values', values: ['a'] } }), TICKETS.columns);
    // "label" is taken, so the derived key is label_2 (same as toChanges would derive)
    expect(answer.changes.map((c) => [c.op, c.op === 'add_column' ? c.column!.key : c.key])).toEqual([['add_column', 'label_2'], ['set_rule', 'label_2']]);
    expect(notes).toHaveLength(1);
  });

  it('keeps warnings pointing at the right (moved) changes', () => {
    const raw = wireAnswerSchema.parse({
      reply: '',
      changes: [
        { op: 'remove_column', key: 'ticket_id' },
        { op: 'add_column', column: { key: 'ticket_id', name: 'ticket_id', type: 'text' } },
        { op: 'update_column', key: 'text', column: {}, rule: { type: 'max_length', value: '9' } },
      ],
      warnings: [{ change: 0, message: 'about the removal' }, { change: 2, message: 'about the rule' }, { change: null, message: 'general' }],
    });
    const { answer } = normalizeWire(raw, TICKETS.columns);
    expect(answer.changes.map((c) => c.op)).toEqual(['update_column', 'set_rule']);
    expect(answer.warnings).toEqual([
      { change: 0, message: 'about the removal' },
      { change: 1, message: 'about the rule' },
      { change: null, message: 'general' },
    ]);
  });

  it('leaves a correct answer exactly as it is', () => {
    const a = wire({ op: 'set_rule', key: 'text', rule: { type: 'min_length', value: '1' } }, { op: 'remove_column', key: 'tags' });
    expect(normalizeWire(a, TICKETS.columns)).toEqual({ answer: a, notes: [] });
  });
});

// ---------------------------------------------------------------- conversion

describe('toChanges / wireRuleToRule', () => {
  it('converts rule values by the column type at that point (dates stay text, numbers become numbers)', () => {
    const r = (type: string, extra: object) => wireAnswerSchema.parse({ reply: '', changes: [{ op: 'set_rule', key: 'x', rule: { type, ...extra } }] }).changes[0].rule!;
    expect(wireRuleToRule(r('min', { value: ' 0.6 ' }), 'number').params).toEqual({ value: 0.6 });
    expect(wireRuleToRule(r('max', { value: '2024-01-31' }), 'date').params).toEqual({ value: '2024-01-31' });
    expect(wireRuleToRule(r('max_length', { value: 'lots' }), 'text').params).toEqual({ value: 'lots' }); // kept, reported by validation
    expect(wireRuleToRule(r('regex', { pattern: 'x', ignore_case: true }), 'text').params).toEqual({ pattern: 'x', flags: 'i' });
    expect(wireRuleToRule(r('allowed_values', { values: ['a'] }), 'text').params).toEqual({ values: ['a'], case_sensitive: false });
    expect(wireRuleToRule(r('unique', { severity: 'warning', message: 'dup' }), 'text')).toEqual({ type: 'unique', params: {}, severity: 'warning', message: 'dup' });
  });

  it('follows type changes made earlier in the same answer', () => {
    const { changes } = toChanges(
      wire({ op: 'update_column', key: 'confidence', column: { type: 'date' } }, { op: 'set_rule', key: 'confidence', rule: { type: 'min', value: '2024-01-01' } }),
      TICKETS,
    );
    expect(changes[1]).toMatchObject({ op: 'set_rule', rule: { params: { value: '2024-01-01' } } });
  });

  it('fills defaults for new columns and reports incomplete changes', () => {
    const { changes, problems, sources } = toChanges(
      wire(
        { op: 'add_column', column: { name: 'Topics', type: 'multiselect' } },
        { op: 'add_column', column: { name: 'x' } },
        { op: 'set_rule', key: 'text' },
        { op: 'remove_rule', key: 'text' },
        { op: 'update_template', template: {} },
        { op: 'move_column' },
        { op: 'update_template', template: { name: 'T', description: 'D', has_header_row: false, allow_extra_columns: false } },
      ),
      TICKETS,
    );
    expect(changes[0]).toEqual({ op: 'add_column', after: null, column: { key: 'topics', name: 'Topics', type: 'multiselect', required: false, delimiter: ',', aliases: [], rules: [] } });
    expect(changes[1]).toEqual({ op: 'update_template', set: { name: 'T', description: 'D', hasHeaderRow: false, allowExtraColumns: false } });
    expect(sources).toEqual([0, 6]);
    expect(problems).toEqual([
      { change: 1, message: 'add_column needs a column with a name and a type.' },
      { change: 2, message: 'set_rule needs a rule.' },
      { change: 3, message: 'remove_rule needs a rule_type.' },
      { change: 4, message: 'update_template has nothing to change.' },
      { change: 5, message: 'move_column needs the key of a column.' },
    ]);
  });
});

// ---------------------------------------------------------------- apply: the 7 operations

describe('applyChanges', () => {
  const apply = (...changes: TemplateChange[]) => applyChanges(TICKETS, changes);

  it('add_column: at the end, after a column, or first', () => {
    const c = { key: 'priority', name: 'priority', type: 'select' as const, required: true, delimiter: null, aliases: [], rules: [] };
    expect(keys(apply({ op: 'add_column', column: c, after: null }).template).at(-1)).toBe('priority');
    expect(keys(apply({ op: 'add_column', column: c, after: 'label' }).template).indexOf('priority')).toBe(3);
    expect(keys(apply({ op: 'add_column', column: c, after: '__start__' }).template)[0]).toBe('priority');
    expect(apply({ op: 'add_column', column: c, after: 'nope' }).results).toEqual([{ status: 'skipped', reason: 'There is no column "nope" to place it after.' }]);
    expect(apply({ op: 'add_column', column: { ...c, key: 'text' }, after: null }).results[0]).toMatchObject({ status: 'skipped', reason: 'A column "text" already exists.' });
    expect(apply({ op: 'add_column', column: { ...c, name: 'TEXT' }, after: null }).results[0]).toMatchObject({ reason: 'A column named "TEXT" already exists.' });
  });

  it('update_column: fields; a type change drops rules that no longer fit and sets the delimiter', () => {
    const r = apply({ op: 'update_column', key: 'confidence', set: { type: 'text', name: 'Confidence', required: true, aliases: [] } });
    expect(r.results).toEqual([{ status: 'applied', droppedRules: ['max', 'min'] }]);
    expect(col(r.template, 'confidence')).toMatchObject({ type: 'text', name: 'Confidence', required: true, aliases: [], rules: [] });
    expect(col(apply({ op: 'update_column', key: 'text', set: { type: 'multiselect' } }).template, 'text')).toMatchObject({ delimiter: ',', rules: [] });
    expect(col(apply({ op: 'update_column', key: 'text', set: { type: 'multiselect', delimiter: '|' } }).template, 'text').delimiter).toBe('|');
    expect(col(apply({ op: 'update_column', key: 'tags', set: { type: 'text' } }).template, 'tags').delimiter).toBeNull();
    expect(col(apply({ op: 'update_column', key: 'tags', set: { delimiter: ';' } }).template, 'tags').delimiter).toBe(';');
    expect(col(apply({ op: 'update_column', key: 'text', set: { delimiter: ';' } }).template, 'text').delimiter).toBeNull();
    expect(apply({ op: 'update_column', key: 'tags', set: { name: 'Label' } }).results[0]).toMatchObject({ status: 'skipped' });
    expect(apply({ op: 'update_column', key: 'text', set: { type: 'text' } }).results[0]).toEqual({ status: 'applied' });
  });

  it('remove_column and move_column', () => {
    expect(keys(apply({ op: 'remove_column', key: 'tags' }).template)).not.toContain('tags');
    expect(keys(apply({ op: 'move_column', key: 'source_url', after: '__start__' }).template)[0]).toBe('source_url');
    expect(keys(apply({ op: 'move_column', key: 'ticket_id', after: null }).template).at(-1)).toBe('ticket_id');
    expect(keys(apply({ op: 'move_column', key: 'ticket_id', after: 'label' }).template).slice(0, 3)).toEqual(['text', 'label', 'ticket_id']);
    const self = apply({ op: 'move_column', key: 'tags', after: 'tags' });
    expect(self.results[0]).toMatchObject({ status: 'skipped', reason: "A column can't be placed after itself." });
    const gone = apply({ op: 'move_column', key: 'tags', after: 'nope' });
    expect([gone.results[0].status, keys(gone.template)]).toEqual(['skipped', keys(TICKETS)]); // put back where it was
  });

  it('set_rule adds or replaces one rule per type, only where it fits; remove_rule removes it', () => {
    const add = apply({ op: 'set_rule', key: 'text', rule: { type: 'min_length', params: { value: 3 }, severity: 'warning' } });
    expect(col(add.template, 'text').rules.map((r) => r.type)).toEqual(['max_length', 'min_length']);
    const replace = apply({ op: 'set_rule', key: 'text', rule: { type: 'max_length', params: { value: 1000 }, severity: 'error' } });
    expect(col(replace.template, 'text').rules).toEqual([{ type: 'max_length', params: { value: 1000 }, severity: 'error' }]);
    expect(apply({ op: 'set_rule', key: 'ticket_id', rule: { type: 'regex', params: { pattern: 'x', flags: '' }, severity: 'error' } }).results[0]).toEqual({
      status: 'skipped',
      reason: '"Pattern (regex)" can\'t be used on a integer column.',
    });
    expect(col(apply({ op: 'remove_rule', key: 'confidence', ruleType: 'min' }).template, 'confidence').rules.map((r) => r.type)).toEqual(['max']);
    expect(apply({ op: 'remove_rule', key: 'tags', ruleType: 'unique' }).results[0]).toMatchObject({ reason: 'Column "tags" has no "Unique" rule.' });
  });

  it('update_template, unknown columns, and the original is never modified', () => {
    const before = JSON.stringify(TICKETS);
    const r = apply(
      { op: 'update_template', set: { name: 'Tickets', allowExtraColumns: false } },
      { op: 'remove_column', key: 'nope' },
      { op: 'set_rule', key: 'text', rule: { type: 'unique', params: {}, severity: 'error' } },
    );
    expect(r.template).toMatchObject({ name: 'Tickets', allowExtraColumns: false });
    expect(r.results.map((x) => x.status)).toEqual(['applied', 'skipped', 'applied']);
    expect(JSON.stringify(TICKETS)).toBe(before);
  });

  it('a rule on a column added earlier in the same change set; moving after a removed column is skipped', () => {
    const r = apply(
      { op: 'add_column', column: { key: 'priority', name: 'priority', type: 'select', required: true, delimiter: null, aliases: [], rules: [] }, after: null },
      { op: 'set_rule', key: 'priority', rule: { type: 'allowed_values', params: { values: ['low', 'high'], case_sensitive: false }, severity: 'error' } },
      { op: 'remove_column', key: 'tags' },
      { op: 'move_column', key: 'priority', after: 'tags' },
    );
    expect(r.results.map((x) => x.status)).toEqual(['applied', 'applied', 'applied', 'skipped']);
    expect(col(r.template, 'priority').rules).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- checking

describe('checkTemplate / templateErrors', () => {
  it('reports only errors the changes introduced, even when columns moved', () => {
    const broken: TemplateShape = { ...TICKETS, columns: [{ ...TICKETS.columns[0], name: '' }, ...TICKETS.columns.slice(1)] };
    const after = applyChanges(broken, [
      { op: 'move_column', key: 'ticket_id', after: null },
      { op: 'set_rule', key: 'text', rule: { type: 'min_length', params: { value: 'abc' }, severity: 'error' } },
    ]).template;
    const r = checkTemplate(broken, after);
    expect(r.existingErrors).toBe(1); // the empty name, now at another position
    expect(r.newErrors).toEqual([{ path: 'columns.0.rules.1.params.value', key: 'text', message: 'Enter a number.' }]);
  });

  it('checks patterns with the compiler it is given (RE2 on the server)', () => {
    const t = applyChanges(TICKETS, [{ op: 'set_rule', key: 'text', rule: { type: 'regex', params: { pattern: '(?=x)', flags: '' }, severity: 'error' } }]).template;
    expect(templateErrors(t)).toEqual([]); // fine for the browser's RegExp
    const noLookahead = (p: string) => {
      if (p.includes('(?=')) throw new Error('unsupported');
      return { test: () => true };
    };
    expect(templateErrors(t, noLookahead)).toEqual([
      { path: 'columns.1.rules.1.params.pattern', key: 'text', message: 'This pattern uses a feature that is not supported (for example lookahead or backreferences).' },
    ]);
  });

  it('template-level errors have no column', () => {
    expect(templateErrors(EMPTY_TEMPLATE).map((e) => [e.path, e.key])).toEqual([['name', null], ['columns', null]]);
  });
});

// ---------------------------------------------------------------- diff

describe('diffTemplates', () => {
  it('screen 14: priority added after label, confidence changed, source_url removed in place', () => {
    const e = evaluate(
      { op: 'add_column', after: 'label', column: { name: 'priority', type: 'select', required: true, aliases: ['prio'] } },
      { op: 'set_rule', key: 'priority', rule: { type: 'allowed_values', values: ['low', 'medium', 'high'] } },
      { op: 'remove_column', key: 'source_url' },
      { op: 'update_column', key: 'confidence', column: { required: true } },
    );
    expect(e.diff.columns.map((d) => `${d.key}:${d.status}`)).toEqual([
      'ticket_id:unchanged', 'text:unchanged', 'label:unchanged', 'priority:added', 'tags:unchanged',
      'confidence:changed', 'needs_review:unchanged', 'created_at:unchanged', 'source_url:removed',
    ]);
    expect(e.diff.columns.find((d) => d.key === 'confidence')!.fields).toEqual([{ field: 'required', before: false, after: true }]);
    expect(e.diff.columns.find((d) => d.key === 'priority')!.rules).toMatchObject([{ type: 'allowed_values', status: 'added' }]);
    expect(e.diff.counts).toEqual({ added: 1, removed: 1, changed: 1 });
  });

  it('rule changes, template fields, and only the moved column counts as moved', () => {
    const after = applyChanges(TICKETS, [
      { op: 'move_column', key: 'source_url', after: '__start__' },
      { op: 'set_rule', key: 'text', rule: { type: 'max_length', params: { value: 1000 }, severity: 'error' } },
      { op: 'remove_rule', key: 'confidence', ruleType: 'min' },
      { op: 'update_template', set: { name: 'Tickets' } },
    ]).template;
    const d = diffTemplates(TICKETS, after);
    expect(d.template).toEqual([{ field: 'name', before: 'Support tickets', after: 'Tickets' }]);
    expect(d.columns.filter((c) => c.moved).map((c) => c.key)).toEqual(['source_url']);
    expect(d.columns.find((c) => c.key === 'text')!.rules).toMatchObject([{ type: 'max_length', status: 'changed', before: { params: { value: 500 } }, after: { params: { value: 1000 } } }]);
    expect(d.columns.find((c) => c.key === 'confidence')!.rules).toMatchObject([{ type: 'min', status: 'removed' }]);
  });

  it('a removed first column stays first', () => {
    const d = diffTemplates(TICKETS, applyChanges(TICKETS, [{ op: 'remove_column', key: 'ticket_id' }]).template);
    expect(d.columns[0]).toMatchObject({ key: 'ticket_id', status: 'removed' });
  });
});

// ---------------------------------------------------------------- guard

describe('needsConfirmation (screen 17g)', () => {
  const removeAll = (n: number): TemplateChange[] => TICKETS.columns.slice(0, n).map((c) => ({ op: 'remove_column', key: c.key }));
  it('more than half of the columns removed', () => {
    expect(needsConfirmation(TICKETS, removeAll(4))).toBeNull();
    expect(needsConfirmation(TICKETS, removeAll(5))).toBe('This suggestion removes 5 of 8 columns.');
    const two: TemplateShape = { ...TICKETS, columns: TICKETS.columns.slice(0, 2) };
    expect(needsConfirmation(two, removeAll(1))).toBeNull(); // a single removal never needs it
  });
  it('more than 20 changes to existing columns; creating a template never needs it', () => {
    const many: TemplateChange[] = Array.from({ length: 21 }, (_, i) => ({ op: 'update_column', key: TICKETS.columns[i % 8].key, set: { required: true } }));
    expect(needsConfirmation(TICKETS, many)).toBe('This suggestion makes 21 changes to existing columns.');
    const create: TemplateChange[] = Array.from({ length: 30 }, (_, i) => ({ op: 'add_column', after: null, column: { key: `c${i}`, name: `c${i}`, type: 'text', required: false, delimiter: null, aliases: [], rules: [] } }));
    expect(needsConfirmation(EMPTY_TEMPLATE, create)).toBeNull();
  });
});

// ---------------------------------------------------------------- evaluateAnswer

describe('evaluateAnswer', () => {
  it('an answer with no changes (outside what it can do) is fine', () => {
    expect(evaluate()).toMatchObject({ ok: true, changes: [], problems: [], confirm: null });
  });

  it('blames problems on the change that caused them, by the model’s numbering', () => {
    const e = evaluate(
      { op: 'set_rule', key: 'text', rule: { type: 'min_length', value: '2' } },
      { op: 'set_rule', key: 'ticket_id', rule: { type: 'regex', pattern: 'x' } },
      { op: 'update_column', key: 'nope', column: { required: true } },
      { op: 'set_rule', key: 'confidence', rule: { type: 'max', value: 'one' } },
      { op: 'update_template', template: { name: ' ' } },
    );
    expect(e.ok).toBe(false);
    expect(e.problems).toEqual([
      { change: 1, message: '"Pattern (regex)" can\'t be used on a integer column.' },
      { change: 2, message: 'There is no column "nope".' },
      { change: 3, message: 'confidence: Enter a number.' }, // one message per field
      { change: 4, message: 'Template name is required.' }, // blamed on the update_template change
    ]);
  });

  it('creates a template from nothing (the create_from_headers shape)', () => {
    const e = evaluateAnswer(
      EMPTY_TEMPLATE,
      wire(
        { op: 'update_template', template: { name: 'CRM leads' } },
        { op: 'add_column', column: { name: 'email', type: 'email', required: true, aliases: ['Email Address'] } },
        { op: 'set_rule', key: 'email', rule: { type: 'unique' } },
        { op: 'add_column', column: { name: 'tags', type: 'multiselect', delimiter: ';' } },
      ),
    );
    expect(e.ok).toBe(true);
    expect(e.template).toMatchObject({ name: 'CRM leads', columns: [{ key: 'email', rules: [{ type: 'unique' }] }, { key: 'tags', delimiter: ';' }] });
    expect(e.diff.counts).toEqual({ added: 2, removed: 0, changed: 0 });
  });

  it('maps model warnings to the strict change numbers', () => {
    const raw = wireAnswerSchema.parse({
      reply: '',
      changes: [{ op: 'set_rule', key: 'text' }, { op: 'remove_column', key: 'tags' }],
      warnings: [{ change: 1, message: 'tags gone' }, { change: 0, message: 'about a dropped change' }],
    });
    expect(evaluateAnswer(TICKETS, raw).warnings).toEqual([{ change: 0, message: 'tags gone' }, { change: null, message: 'about a dropped change' }]);
  });

  it('asks for confirmation on large removals', () => {
    const e = evaluate(...TICKETS.columns.slice(0, 6).map((c) => ({ op: 'remove_column', key: c.key })));
    expect(e.confirm).toBe('This suggestion removes 6 of 8 columns.');
  });
});
