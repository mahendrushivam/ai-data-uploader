import { afterEach, describe, expect, it } from 'vitest';
import type { TemplateChange } from '@datadesk/shared/templateChanges';
import { mockApi } from '../test/mockApi';
import { PRIORITY_CHANGES, aiGroups, assistResponse, detailShape } from '../test/data';
import { aiAvailable, chooseModel, dependencies, describeChange, describeRule, loadAiProviders, resetAiAvailability, toggleChange } from './ai';

afterEach(() => resetAiAvailability());

describe('is the AI switched on?', () => {
  it('the providers endpoint exists: yes; 404 (feature off): no; asked only once per page load', async () => {
    const m = mockApi({ 'GET /api/ai/providers': { body: { providers: [] } } });
    expect(await aiAvailable()).toBe(true);
    expect(await aiAvailable()).toBe(true);
    expect(m.calls).toHaveLength(1);
    resetAiAvailability();
    mockApi({});
    expect(await aiAvailable()).toBe(false);
    expect(await loadAiProviders()).toBeNull();
  });

  it('other errors are not mistaken for "off"', async () => {
    mockApi({ 'GET /api/ai/providers': { status: 500, body: { error: { code: 'internal_error', message: 'boom' } } } });
    await expect(loadAiProviders()).rejects.toThrow('boom');
    expect(await aiAvailable()).toBe(false); // the tab stays hidden rather than breaking the page
  });
});

describe('chooseModel', () => {
  const groups = aiGroups();
  it('the last model used ▸ the user default ▸ the first connected provider’s recommended model', () => {
    const groq = { provider: 'groq' as const, model: 'llama-3.3-70b-versatile' };
    const pro = { provider: 'gemini' as const, model: 'gemini-3.6-flash' };
    expect(chooseModel(groups, groq, pro)).toEqual(groq);
    expect(chooseModel(groups, null, pro)).toEqual(pro);
    expect(chooseModel(groups, { provider: 'gemini', model: 'retired-model' }, null)).toEqual({ provider: 'gemini', model: 'gemini-3.5-flash' });
    expect(chooseModel(groups, { provider: 'openrouter', model: 'anthropic/claude-sonnet-4' }, null)).toEqual({ provider: 'gemini', model: 'gemini-3.5-flash' }); // not connected
    expect(chooseModel([], null, null)).toBeNull();
  });
});

describe('describing a suggestion', () => {
  const res = assistResponse([
    ...PRIORITY_CHANGES,
    { op: 'update_column', key: 'ticket_id', set: { type: 'text' } },
    { op: 'remove_column', key: 'label' },
    { op: 'move_column', key: 'confidence', after: '__start__' },
    { op: 'move_column', key: 'ticket_id', after: null },
    { op: 'move_column', key: 'priority', after: 'confidence' },
    { op: 'set_rule', key: 'confidence', rule: { type: 'max', params: { value: 2 }, severity: 'warning', message: 'Too high' } },
    { op: 'remove_rule', key: 'confidence', ruleType: 'min' },
    { op: 'update_template', set: { name: 'Tickets', hasHeaderRow: false, allowExtraColumns: true } },
    { op: 'add_column', after: '__start__', column: { key: 'tags', name: 'Tags', type: 'multiselect', required: false, delimiter: ';', aliases: [], rules: [] } },
  ]);
  const texts = res.changes.map((c) => describeChange(c, res.diff));

  it('one plain line (and detail) per operation', () => {
    expect(texts.map((t) => `${t.kind} | ${t.title} | ${t.detail}`)).toEqual([
      'add | Add column priority | Single select · required · matches prio · after label',
      'add | Add rule on priority | Allowed values low, medium, high · Error',
      'mod | Change confidence | required off → on',
      'mod | Change ticket_id | type Integer → Text', // unique still fits text; confidence's Minimum is removed by another change
      'del | Remove column label | Uploads already checked with earlier versions are not affected',
      'mod | Move confidence | to the start',
      'mod | Move ticket_id | to the end',
      'mod | Move priority | after confidence',
      'mod | Change rule on confidence | Maximum 2 · Warning · "Too high"',
      'del | Remove rule from confidence | Minimum',
      'mod | Template settings | name → Tickets · header row → off · extra columns allowed → on',
      'add | Add column Tags | Multi-value list · optional · split by ; · first',
    ]);
  });

  it('a card only describes its own change, even when other changes touch the same column', () => {
    const r = assistResponse([
      { op: 'update_column', key: 'confidence', set: { required: true } },
      { op: 'update_column', key: 'confidence', set: { name: 'Confidence score' } },
      { op: 'remove_rule', key: 'confidence', ruleType: 'min' },
    ]);
    expect(r.changes.map((c) => describeChange(c, r.diff).detail)).toEqual(['required off → on', 'name confidence → Confidence score', 'Minimum']);
  });

  it('a type change mentions the rules it drops; an update without visible effect says so', () => {
    const r = assistResponse([{ op: 'update_column', key: 'confidence', set: { type: 'text' } }]);
    expect(describeChange(r.changes[0], r.diff).detail).toBe("type Number → Text · drops Minimum, Maximum (doesn't fit the new type)");
    const same = assistResponse([{ op: 'update_column', key: 'confidence', set: { required: false } }]);
    expect(describeChange(same.changes[0], same.diff).detail).toBe('no visible change');
  });

  it('rules in short form, long value lists shortened', () => {
    expect(describeRule({ type: 'regex', params: { pattern: '^TCK-\\d+$', flags: '' }, severity: 'error' })).toBe('Pattern (regex) ^TCK-\\d+$');
    expect(describeRule({ type: 'unique', params: {}, severity: 'error' })).toBe('Unique');
    expect(describeRule({ type: 'allowed_values', params: { values: ['a', 'b', 'c', 'd', 'e', 'f'] }, severity: 'error' })).toBe('Allowed values a, b, c, d +2 more');
    expect(detailShape().columns).toHaveLength(3);
  });
});

describe('ticking changes', () => {
  const changes = PRIORITY_CHANGES;
  it('a rule on a new column depends on that column', () => {
    expect([...dependencies(changes)]).toEqual([[1, 0]]);
    const rulesFirst: TemplateChange[] = [changes[1], changes[0]]; // a rule before its column isn't a dependency
    expect([...dependencies(rulesFirst)]).toEqual([]);
  });
  it('unticking the column unticks its rule; ticking the rule ticks the column again', () => {
    const off = toggleChange([true, true, true], 0, changes);
    expect(off).toEqual([false, false, true]);
    expect(toggleChange(off, 1, changes)).toEqual([true, true, true]);
    expect(toggleChange([true, true, true], 2, changes)).toEqual([true, true, false]);
  });
});
