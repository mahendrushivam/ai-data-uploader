import { describe, expect, it } from 'vitest';
import { COLUMN_TYPES, MULTI_DELIMITERS, RULE_TYPES } from './rules';
import { CHANGE_OPS, TOOL_NAME, WIRE_JSON_SCHEMA, addedKey, parseWireAnswer, wireAnswerSchema } from './aiWire';

// ---------------------------------------------------------------- JSON Schema

type Node = Record<string, unknown>;
function objectsIn(node: unknown, path = '$', out: [string, Node][] = []): [string, Node][] {
  if (!node || typeof node !== 'object') return out;
  const n = node as Node;
  const types = ([] as unknown[]).concat(n.type);
  if (types.includes('object')) out.push([path, n]);
  for (const [k, v] of Object.entries((n.properties as Node) ?? {})) objectsIn(v, `${path}.${k}`, out);
  if (n.items) objectsIn(n.items, `${path}[]`, out);
  return out;
}

describe('WIRE_JSON_SCHEMA', () => {
  it('is strict-mode compatible: every object lists all its properties as required and allows no others', () => {
    const objects = objectsIn(WIRE_JSON_SCHEMA);
    expect(objects.map(([p]) => p)).toEqual(['$', '$.changes[]', '$.changes[].column', '$.changes[].rule', '$.changes[].template', '$.warnings[]']);
    for (const [path, o] of objects) {
      expect(o.additionalProperties, path).toBe(false);
      expect(o.required, path).toEqual(Object.keys(o.properties as Node));
    }
  });

  it('names the tools-mode function', () => expect(TOOL_NAME).toBe('propose_template_changes'));

  it('takes its enums from the shared rule catalogue, so it cannot drift from the builder', () => {
    const change = (WIRE_JSON_SCHEMA.properties as Node).changes as Node;
    const props = (change.items as Node).properties as Record<string, Node>;
    expect(props.op.enum).toEqual([...CHANGE_OPS]);
    expect(((props.column.properties as Record<string, Node>).type).enum).toEqual([...COLUMN_TYPES, null]);
    expect(((props.column.properties as Record<string, Node>).delimiter).enum).toEqual([...MULTI_DELIMITERS, null]);
    expect(((props.rule.properties as Record<string, Node>).type).enum).toEqual([...RULE_TYPES]);
    expect(props.rule_type.enum).toEqual([...RULE_TYPES, null]);
  });

  it('has no unions other than "T or null" (providers support different subsets of JSON Schema)', () => {
    const json = JSON.stringify(WIRE_JSON_SCHEMA);
    for (const keyword of ['anyOf', 'oneOf', 'allOf', '$ref', 'const']) expect(json).not.toContain(`"${keyword}"`);
    const walk = (n: unknown): void => {
      if (!n || typeof n !== 'object') return;
      const t = (n as Node).type;
      if (Array.isArray(t)) expect(t).toHaveLength(2), expect(t[1]).toBe('null');
      Object.values(n as Node).forEach(walk);
    };
    walk(WIRE_JSON_SCHEMA);
  });
});

// ---------------------------------------------------------------- parsing

describe('parseWireAnswer', () => {
  const full = {
    reply: 'Removed source_url.',
    changes: [{ op: 'remove_column', key: 'source_url', after: null, column: null, rule: null, rule_type: null, template: null }],
    warnings: [{ change: 0, message: 'Old uploads keep v2.' }],
  };

  it('accepts a complete strict-mode answer', () => {
    const r = parseWireAnswer(JSON.stringify(full));
    expect(r).toEqual({ ok: true, answer: full });
  });

  it('accepts a ```json fenced block and surrounding whitespace (plain JSON mode)', () => {
    expect(parseWireAnswer('\n```json\n' + JSON.stringify(full) + '\n```\n').ok).toBe(true);
    expect(parseWireAnswer('```\n' + JSON.stringify(full) + '```').ok).toBe(true);
  });

  it('treats missing optional fields as null and missing lists as empty', () => {
    const r = parseWireAnswer('{"reply":"x","changes":[{"op":"remove_column","key":"tags"}]}');
    expect(r.ok && r.answer).toEqual({
      reply: 'x',
      changes: [{ op: 'remove_column', key: 'tags', after: null, column: null, rule: null, rule_type: null, template: null }],
      warnings: [],
    });
  });

  it('defaults rule severity to error and turns numeric limits into text', () => {
    const r = parseWireAnswer(JSON.stringify({ reply: '', changes: [{ op: 'set_rule', key: 'confidence', rule: { type: 'min', value: 0.6 } }] }));
    expect(r.ok && r.answer.changes[0].rule).toMatchObject({ type: 'min', severity: 'error', value: '0.6' });
  });

  it('rejects text that is not JSON, and says where a shape problem is', () => {
    expect(parseWireAnswer('Sure! Here are the changes: …')).toEqual({ ok: false, error: 'The answer is not valid JSON.' });
    const bad = parseWireAnswer('{"reply":"x","changes":[{"op":"delete_everything"}]}');
    expect(bad.ok).toBe(false);
    expect(!bad.ok && bad.error).toMatch(/^The answer doesn't match the format at "changes\.0\.op"/);
    expect(parseWireAnswer('{"changes":[]}')).toMatchObject({ ok: false, error: expect.stringContaining('"reply"') });
    expect(parseWireAnswer('[]')).toMatchObject({ ok: false, error: expect.stringContaining('(root)') });
  });

  it('enforces the per-answer limits', () => {
    const many = { reply: '', changes: Array.from({ length: 101 }, () => ({ op: 'remove_column', key: 'tags' })) };
    expect(parseWireAnswer(JSON.stringify(many)).ok).toBe(false);
    expect(parseWireAnswer(JSON.stringify({ reply: 'x'.repeat(4001) })).ok).toBe(false);
  });
});

// ---------------------------------------------------------------- helpers

describe('addedKey', () => {
  it('uses the key the model gave, or derives one from the name like the builder does', () => {
    const change = (column: object) => wireAnswerSchema.parse({ reply: '', changes: [{ op: 'add_column', column }] }).changes[0];
    expect(addedKey(change({ key: 'prio', name: 'Priority' }), [])).toBe('prio');
    expect(addedKey(change({ name: 'Lead Score' }), [])).toBe('lead_score');
    expect(addedKey(change({ name: 'Lead Score' }), ['lead_score'])).toBe('lead_score_2');
    expect(addedKey(change({}), [])).toBeNull();
  });
});
