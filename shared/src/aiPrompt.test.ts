import { describe, expect, it } from 'vitest';
import { parseWireAnswer, WIRE_JSON_SCHEMA } from './aiWire';
import { MAX_HISTORY, buildRepairMessage, buildSystemPrompt, buildUserMessage } from './aiPrompt';
import { COLUMN_TYPES, RULES_FOR_TYPE } from './rules';
import { EMPTY_TEMPLATE, evaluateAnswer, type TemplateShape } from './templateChanges';

describe('buildSystemPrompt', () => {
  it('is unchanged unless someone means to change it (review the snapshot diff)', () => {
    expect(buildSystemPrompt('json_schema')).toMatchSnapshot();
  });

  it('is built from the shared rule catalogue', () => {
    const p = buildSystemPrompt('json_schema');
    for (const t of COLUMN_TYPES) expect(p).toContain(`  - ${t}: ${RULES_FOR_TYPE[t].join(', ') || '(no rules)'}`);
  });

  it('spells out the two mistakes seen in the real run', () => {
    const p = buildSystemPrompt('json_schema');
    expect(p).toContain('Every rule is its own set_rule change. Never put a rule inside add_column or update_column');
    expect(p).toContain('Never remove a column and add it again: that loses its aliases, rules and position.');
    expect(p).toContain('first change the type with update_column, then add the rule with set_rule.');
  });

  it('its worked example is itself a valid answer (and uses a template the tests do not)', () => {
    const line = buildSystemPrompt('json_schema').split('\n').find((l) => l.startsWith('Answer: '))!;
    const parsed = parseWireAnswer(line.slice('Answer: '.length));
    expect(parsed.ok).toBe(true);
    const orders: TemplateShape = {
      ...EMPTY_TEMPLATE,
      name: 'Orders',
      columns: [
        { key: 'order_id', name: 'order_id', type: 'integer', required: true, delimiter: null, aliases: [], rules: [] },
        { key: 'status', name: 'status', type: 'select', required: false, delimiter: null, aliases: [], rules: [] },
        { key: 'notes', name: 'notes', type: 'text', required: false, delimiter: null, aliases: [], rules: [] },
      ],
    };
    expect(parsed.ok && evaluateAnswer(orders, parsed.answer)).toMatchObject({ ok: true, notes: [] });
  });

  it('varies only the first instruction by output mode; json_object mode spells out the schema', () => {
    expect(buildSystemPrompt('tools')).toContain('Answer ONLY by calling the function propose_template_changes');
    expect(buildSystemPrompt('json_schema')).not.toContain('JSON Schema:');
    expect(buildSystemPrompt('json_object')).toContain(JSON.stringify(WIRE_JSON_SCHEMA));
  });
});

describe('buildUserMessage', () => {
  const t: TemplateShape = { ...EMPTY_TEMPLATE, name: 'T', columns: [{ key: 'a', name: 'A', type: 'text', required: false, delimiter: null, aliases: [], rules: [] }] };

  it('template, request; no sample or conversation unless given', () => {
    const m = buildUserMessage({ template: t, request: 'Add b' });
    expect(m.startsWith('<template>\n{')).toBe(true);
    expect(m.endsWith('</template>\nRequest: Add b')).toBe(true);
    expect(JSON.parse(m.slice('<template>\n'.length, m.indexOf('\n</template>')))).toEqual({
      name: 'T',
      description: '',
      hasHeaderRow: true,
      allowExtraColumns: true,
      columns: [{ key: 'a', name: 'A', type: 'text', required: false, delimiter: null, aliases: [], rules: [] }],
    });
  });

  it('CSV headers only unless rows are given; values are CSV-quoted', () => {
    expect(buildUserMessage({ template: t, request: 'x', sample: { file: 'a"b.csv', headers: ['Name', 'Tags, list'] } })).toContain(
      '<csv_sample file="a\'b.csv" rows_included="0">\nName,"Tags, list"\n</csv_sample>',
    );
    expect(buildUserMessage({ template: t, request: 'x', sample: { file: 'f.csv', headers: ['a'], rows: [['say "hi"']] } })).toContain('rows_included="1">\na\n"say ""hi"""\n</csv_sample>');
  });

  it(`sends at most the last ${MAX_HISTORY} messages of the conversation`, () => {
    const history = Array.from({ length: 12 }, (_, i) => ({ role: (i % 2 ? 'assistant' : 'user') as 'user' | 'assistant', content: `m${i}` }));
    const m = buildUserMessage({ template: t, request: 'x', history });
    expect(m).toContain('<conversation>\nuser: m2\nassistant: m3');
    expect(m).not.toContain('m1\n');
    expect(m).toContain('assistant: m11\n</conversation>\nRequest: x');
  });
});

describe('buildRepairMessage', () => {
  it('repeats the request with the previous answer and numbered problems', () => {
    const m = buildRepairMessage('REQUEST', '{"reply":"x"}', [{ change: 1, message: 'bad rule' }, { change: null, message: 'general' }]);
    expect(m).toBe(
      'REQUEST\n\n<previous_answer>\n{"reply":"x"}\n</previous_answer>\nYour previous answer could not be used:\n- change 1: bad rule\n- answer: general\nAnswer again with the complete, corrected JSON object (all changes, not only the fixed ones).',
    );
  });
});
