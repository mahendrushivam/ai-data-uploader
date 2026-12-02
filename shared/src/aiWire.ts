/**
 * The AI "wire" format: the JSON a model is asked to return for the template assistant (plan §4.2, §4.3).
 *
 * It is deliberately flat and provider-friendly: one object shape for every change, every field always present,
 * `null` for "not used", no unions. Gemini, Groq and OpenRouter support different subsets of JSON Schema, and
 * OpenAI-style strict mode requires every property to be listed in `required`. Whatever a provider promises,
 * the answer is always parsed again with zod here.
 *
 * This file: the wire schema and a lenient parser. templateChanges.ts turns a parsed answer into strict changes,
 * applies them and checks the result with the full template schema.
 */
import { z } from 'zod';
import { COLUMN_TYPES, MULTI_DELIMITERS, RULE_TYPES, toColumnKey } from './rules';

/** Name of the function a tools-mode model must call (OpenRouter models such as Claude Sonnet 4). */
export const TOOL_NAME = 'propose_template_changes';

export const CHANGE_OPS = [
  'add_column',
  'update_column',
  'remove_column',
  'move_column',
  'set_rule',
  'remove_rule',
  'update_template',
] as const;
export type ChangeOp = (typeof CHANGE_OPS)[number];

/** `after` value meaning "put it first". `null` means "put it last" (add) or "at the end" (move). */
export const AT_START = '__start__';

/** Limits on one answer (plan §3). */
export const MAX_CHANGES_PER_ANSWER = 100;
export const MAX_WARNINGS_PER_ANSWER = 20;
export const MAX_REPLY_CHARS = 4000;

// ---------------------------------------------------------------- JSON Schema sent to providers

type JsonSchema = Record<string, unknown>;

const nullable = (type: string, extra: JsonSchema = {}): JsonSchema => ({ type: [type, 'null'], ...extra });
const nullableEnum = (values: readonly string[], description?: string): JsonSchema => ({
  type: ['string', 'null'],
  enum: [...values, null],
  ...(description ? { description } : {}),
});
const strictObject = (properties: Record<string, JsonSchema>, extra: JsonSchema = {}): JsonSchema => ({
  type: 'object',
  additionalProperties: false,
  required: Object.keys(properties),
  properties,
  ...extra,
});

const columnProps = {
  key: nullable('string', { description: 'snake_case key, e.g. "ticket_id". add_column only; ignored by update_column.' }),
  name: nullable('string', { description: 'Column name shown to users. null = unchanged.' }),
  type: nullableEnum(COLUMN_TYPES, 'Column type. null = unchanged.'),
  required: nullable('boolean', { description: 'Whether every row needs a value. null = unchanged.' }),
  delimiter: nullableEnum(MULTI_DELIMITERS, 'Separator for multiselect columns only; null for other types.'),
  aliases: nullable('array', { items: { type: 'string' }, description: 'Other header spellings that match this column. null = unchanged.' }),
};

const ruleProps = {
  type: { type: 'string', enum: [...RULE_TYPES] },
  severity: { type: 'string', enum: ['error', 'warning'] },
  message: nullable('string', { description: 'Optional custom message shown when the rule fails.' }),
  value: nullable('string', { description: 'min, max, min_length, max_length: the limit as text, e.g. "0.6", "500", "2024-01-31".' }),
  pattern: nullable('string', { description: 'regex only: the regular expression.' }),
  ignore_case: nullable('boolean', { description: 'regex only.' }),
  values: nullable('array', { items: { type: 'string' }, description: 'allowed_values only: the allowed values.' }),
  case_sensitive: nullable('boolean', { description: 'allowed_values only.' }),
};

const templateProps = {
  name: nullable('string'),
  description: nullable('string'),
  has_header_row: nullable('boolean'),
  allow_extra_columns: nullable('boolean', { description: 'true = ignore file columns that are not in the template.' }),
};

export const WIRE_JSON_SCHEMA: JsonSchema = strictObject({
  reply: { type: 'string', description: 'One or two short plain-text sentences for the user.' },
  changes: {
    type: 'array',
    description: 'Operations applied in order. Empty when nothing should change.',
    items: strictObject({
      op: { type: 'string', enum: [...CHANGE_OPS] },
      key: nullable('string', { description: 'Key of the column this change targets (not used by add_column and update_template).' }),
      after: nullable('string', { description: `add_column / move_column: key to place it after, "${AT_START}" for first, null for last.` }),
      column: { ...strictObject(columnProps), type: ['object', 'null'] },
      rule: { ...strictObject(ruleProps), type: ['object', 'null'] },
      rule_type: nullableEnum(RULE_TYPES, 'remove_rule only: the rule type to remove.'),
      template: { ...strictObject(templateProps), type: ['object', 'null'] },
    }),
  },
  warnings: {
    type: 'array',
    description: 'Side effects the user should know about.',
    items: strictObject({
      change: nullable('integer', { description: 'Index of the related change, or null.' }),
      message: { type: 'string' },
    }),
  },
});

// ---------------------------------------------------------------- zod (lenient: missing optional fields become null)

/** Models in plain JSON mode often leave out null fields even when told not to, so absent = null. */
const opt = <T extends z.ZodTypeAny>(schema: T) => schema.nullish().transform((v): z.output<T> | null => v ?? null);
const text = (max: number) => z.string().max(max);

export const wireColumnSchema = z.object({
  key: opt(text(63)),
  name: opt(text(100)),
  type: opt(z.enum(COLUMN_TYPES)),
  required: opt(z.boolean()),
  delimiter: opt(z.enum(MULTI_DELIMITERS)),
  aliases: opt(z.array(text(100)).max(20)),
});

export const wireRuleSchema = z.object({
  type: z.enum(RULE_TYPES),
  severity: z.enum(['error', 'warning']).nullish().transform((s) => s ?? 'error'),
  message: opt(text(300)),
  value: opt(z.union([text(100), z.number()]).transform(String)),
  pattern: opt(text(500)),
  ignore_case: opt(z.boolean()),
  values: opt(z.array(text(200)).max(500)),
  case_sensitive: opt(z.boolean()),
});

export const wireTemplateSchema = z.object({
  name: opt(text(100)),
  description: opt(text(1000)),
  has_header_row: opt(z.boolean()),
  allow_extra_columns: opt(z.boolean()),
});

export const wireChangeSchema = z.object({
  op: z.enum(CHANGE_OPS),
  key: opt(text(63)),
  after: opt(text(63)),
  column: opt(wireColumnSchema),
  rule: opt(wireRuleSchema),
  rule_type: opt(z.enum(RULE_TYPES)),
  template: opt(wireTemplateSchema),
});

export const wireAnswerSchema = z.object({
  reply: text(MAX_REPLY_CHARS),
  changes: z.array(wireChangeSchema).max(MAX_CHANGES_PER_ANSWER).default([]),
  warnings: z
    .array(z.object({ change: opt(z.number().int().min(0)), message: text(300) }))
    .max(MAX_WARNINGS_PER_ANSWER)
    .default([]),
});

export type WireAnswer = z.output<typeof wireAnswerSchema>;
export type WireChange = WireAnswer['changes'][number];

/**
 * Model text → wire answer. Accepts a ```json fenced block (common in plain JSON mode) and surrounding
 * whitespace; anything else that isn't one JSON object is rejected with a short reason.
 */
export function parseWireAnswer(raw: string): { ok: true; answer: WireAnswer } | { ok: false; error: string } {
  const trimmed = raw.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  let data: unknown;
  try {
    data = JSON.parse(fenced ? fenced[1] : trimmed);
  } catch {
    return { ok: false, error: 'The answer is not valid JSON.' };
  }
  const parsed = wireAnswerSchema.safeParse(data);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { ok: false, error: `The answer doesn't match the format at "${first.path.join('.') || '(root)'}": ${first.message}` };
  }
  return { ok: true, answer: parsed.data };
}

// ---------------------------------------------------------------- helpers

/** Key an add_column change creates (its own key, or one derived from the name, like the builder does). */
export function addedKey(change: WireChange, taken: Iterable<string>): string | null {
  if (change.column?.key) return change.column.key;
  return change.column?.name ? toColumnKey(change.column.name, new Set(taken)) : null;
}
