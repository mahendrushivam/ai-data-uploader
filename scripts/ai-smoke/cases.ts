/** The smoke-test cases (fixtures/ai/spike-cases.json) and how a result is judged. */
import { readFileSync } from 'node:fs';
import Papa from 'papaparse';
import type { CsvSample } from '@datadesk/shared/aiPrompt';
import { parseWireAnswer, type WireAnswer } from '@datadesk/shared/aiWire';
import { templateInputSchema, type TemplateInput } from '@datadesk/shared/rules';
import { EMPTY_TEMPLATE, changeKey, type TemplateChange, type TemplateShape } from '@datadesk/shared/templateChanges';

export const FIXTURES = new URL('../../fixtures/ai/', import.meta.url);

export interface Expectation {
  /** the operation to count; omitted = any operation */
  op?: TemplateChange['op'];
  key?: string;
  /** at least this many matching changes (default 1, or 0 when only `max` is given) */
  min?: number;
  /** at most this many (e.g. `{ "op": "remove_column", "max": 0 }`: must not remove anything) */
  max?: number;
}

export interface SmokeCase {
  id: string;
  mode: 'edit' | 'create';
  template: string | null;
  sample?: string;
  prompt: string;
  expect: Expectation[];
  /** what the mock providers answer */
  mockAnswer: unknown;
  /** what the mock answers to the repair request, if the first answer is meant to fail */
  mockRepairAnswer?: unknown;
}

export interface LoadedCase extends SmokeCase {
  templateInput: TemplateShape;
  csv?: CsvSample;
}

/** `file`: spike-cases.json (the 5 smoke cases) or eval-cases.json (the 25-case evaluation, M7). */
export function loadCases(only?: string[], file = 'spike-cases.json'): LoadedCase[] {
  const { cases } = JSON.parse(readFileSync(new URL(file, FIXTURES), 'utf8')) as { cases: SmokeCase[] };
  const unknown = only?.filter((id) => !cases.some((c) => c.id === id)) ?? [];
  if (unknown.length) throw new Error(`Unknown case(s): ${unknown.join(', ')}. Known: ${cases.map((c) => c.id).join(', ')}`);
  return cases
    .filter((c) => !only?.length || only.includes(c.id))
    .map((c) => ({
      ...c,
      templateInput: c.template ? loadTemplate(c.template) : EMPTY_TEMPLATE,
      csv: c.sample ? { file: c.sample, headers: csvHeaders(c.sample) } : undefined,
    }));
}

/** Template fixtures are checked with the real schema, so a broken fixture fails loudly. */
export function loadTemplate(file: string): TemplateInput {
  return templateInputSchema.parse(JSON.parse(readFileSync(new URL(file, FIXTURES), 'utf8')));
}

/** Headers only (plan §3: rows are opt-in and never sent by the smoke test). */
export function csvHeaders(file: string): string[] {
  const text = readFileSync(new URL(file, FIXTURES), 'utf8');
  return Papa.parse<string[]>(text, { preview: 1 }).data[0];
}

/** Expectations the final change set doesn't meet, as readable strings (empty = all met). */
export function missingExpectations(changes: TemplateChange[], expect: Expectation[]): string[] {
  const problems: string[] = [];
  for (const e of expect) {
    const n = changes.filter((c) => (!e.op || c.op === e.op) && (!e.key || changeKey(c) === e.key)).length;
    const what = `${e.op ?? 'change'}${e.key ? ` ${e.key}` : ''}`;
    const min = e.min ?? (e.max === undefined ? 1 : 0);
    if (n < min) problems.push(`${e.min ? `${e.min}× ` : ''}${what}`);
    if (e.max !== undefined && n > e.max) problems.push(`at most ${e.max}× ${what} (got ${n})`);
  }
  return problems;
}

/** One line per change, as the model sent it, marking fields that don't belong (for diagnosing failures). */
export function describeAnswer(text: string): string {
  const parsed = parseWireAnswer(text);
  if (!parsed.ok) return `not usable (${parsed.error}): ${text.slice(0, 120).replace(/\s+/g, ' ')}`;
  if (!parsed.answer.changes.length) return `no changes ("${parsed.answer.reply.slice(0, 80)}")`;
  return parsed.answer.changes.map(describeChange).join('; ');
}

function describeChange(c: WireAnswer['changes'][number]): string {
  const target = c.key ?? c.column?.key ?? c.column?.name ?? '';
  const extras: string[] = [];
  if (c.column && c.op !== 'add_column') {
    const set = Object.entries(c.column).filter(([k, v]) => v !== null && k !== 'key').map(([k, v]) => `${k}=${JSON.stringify(v)}`);
    extras.push(set.length ? set.join(',') : 'column: nothing set');
  }
  if (c.op === 'add_column' && c.column) extras.push(`type=${c.column.type}`);
  if (c.rule) extras.push(`${c.op === 'set_rule' ? '' : 'rule inside! '}${c.rule.type}`);
  return `${c.op} ${target}${extras.length ? ` {${extras.join('; ')}}` : ''}`;
}
