/**
 * The template assistant's change set (plan §4.3).
 *
 *   wire answer ─normalizeWire─▶ ─toChanges─▶ TemplateChange[] ─applyChanges─▶ template ─checkTemplate─▶ new errors
 *                                                                            └─diffTemplates─▶ what the UI highlights
 *
 * Pure and shared: the server uses it to accept or repair a model's answer (M3); the browser uses it to preview
 * and to re-apply a suggestion to the user's current draft (M4). `evaluateAnswer` runs the whole pipeline.
 */
import { AT_START, addedKey, type WireAnswer, type WireChange } from './aiWire';
import {
  MULTI_DELIMITERS,
  RULE_LABELS,
  RULES_FOR_TYPE,
  templateInputSchema,
  type RegexCompiler,
  type RuleType,
  type Severity,
} from './rules';
import type { ColumnType } from './types';

export type Delimiter = (typeof MULTI_DELIMITERS)[number];

/** A rule as the builder holds it: the saved shape, but parameters may still be invalid. */
export interface RuleShape {
  type: RuleType;
  params: Record<string, unknown>;
  severity: Severity;
  message?: string;
}

export interface ColumnShape {
  key: string;
  name: string;
  type: ColumnType;
  required: boolean;
  delimiter: Delimiter | null;
  aliases: string[];
  rules: RuleShape[];
}

/** A template in the API's TemplateInput shape that may not be valid yet (the builder's draft, or an empty one). */
export interface TemplateShape {
  name: string;
  description?: string;
  hasHeaderRow: boolean;
  allowExtraColumns: boolean;
  columns: ColumnShape[];
}

export type ColumnFields = Partial<Pick<ColumnShape, 'name' | 'type' | 'required' | 'delimiter' | 'aliases'>>;
export type TemplateFields = Partial<Pick<TemplateShape, 'name' | 'description' | 'hasHeaderRow' | 'allowExtraColumns'>>;

export type TemplateChange =
  | { op: 'add_column'; column: ColumnShape; after: string | null }
  | { op: 'update_column'; key: string; set: ColumnFields }
  | { op: 'remove_column'; key: string }
  | { op: 'move_column'; key: string; after: string | null }
  | { op: 'set_rule'; key: string; rule: RuleShape }
  | { op: 'remove_rule'; key: string; ruleType: RuleType }
  | { op: 'update_template'; set: TemplateFields };

/** Something wrong with one change (or the answer as a whole: change = null). */
export interface ChangeProblem {
  change: number | null;
  message: string;
}

export const EMPTY_TEMPLATE: TemplateShape = { name: '', hasHeaderRow: true, allowExtraColumns: true, columns: [] };

/** The column a change targets (add_column: the new column's key). */
export const changeKey = (c: TemplateChange): string | null =>
  c.op === 'add_column' ? c.column.key : c.op === 'update_template' ? null : c.key;

// ================================================================ 1. normalise common model mistakes

const blankColumn = (c: WireChange['column']) =>
  !c || [c.name, c.type, c.required, c.delimiter, c.aliases].every((v) => v === null);

/**
 * Fixes two mistakes models make with the flat wire format, without changing what was asked for:
 *  - a rule put inside add_column / update_column → its own set_rule change after it;
 *  - remove_column K followed by add_column K (same key or name) → update_column K, so the column keeps its
 *    aliases, rules and position (re-creating it would silently drop them).
 * Warnings are re-pointed at the new change numbers. Returns a note for each fix (shown to the user).
 */
export function normalizeWire(answer: WireAnswer, columns: { key: string; name: string }[]): { answer: WireAnswer; notes: string[] } {
  const notes: string[] = [];
  const names = new Map(columns.map((c) => [c.key, c.name.trim().toLowerCase()]));
  const ruleNote = (type: string) => `Moved a ${type} rule out of the column change into its own rule change.`;

  // Pair each "remove K" with a later "add K" (same key, or the removed column's name).
  const pairs = new Map<number, number>(); // add index → remove index
  answer.changes.forEach((c, i) => {
    if (c.op !== 'add_column' || !c.column?.name) return;
    const key = c.column.key ?? addedKey(c, []);
    const name = c.column.name.trim().toLowerCase();
    const removeAt = answer.changes.findIndex(
      (r, j) =>
        j < i && r.op === 'remove_column' && r.key !== null && names.has(r.key) && (r.key === key || names.get(r.key) === name) && ![...pairs.values()].includes(j),
    );
    if (removeAt !== -1) pairs.set(i, removeAt);
  });
  const pairedRemoves = new Set(pairs.values());

  const out: WireChange[] = [];
  const indexMap = new Map<number, number>();
  // Keys taken so far, exactly as toChanges derives them, so a split-off rule targets the right new column.
  const taken = new Set(columns.map((c) => c.key));
  answer.changes.forEach((c, i) => {
    if (pairedRemoves.has(i)) return; // folded into the update below
    indexMap.set(i, out.length);

    if (pairs.has(i)) {
      const removeAt = pairs.get(i)!;
      const key = answer.changes[removeAt].key!;
      indexMap.set(removeAt, out.length);
      const col = c.column!;
      out.push({ ...blank('update_column'), key, column: { ...col, key: null, aliases: col.aliases?.length ? col.aliases : null } });
      if (c.after !== null) out.push({ ...blank('move_column'), key, after: c.after });
      notes.push(`Changed ${key} in place instead of removing and re-adding it, so it keeps its aliases, rules and position.`);
      if (c.rule) {
        out.push({ ...blank('set_rule'), key, rule: c.rule });
        notes.push(ruleNote(c.rule.type));
      }
      return;
    }

    if (c.op === 'remove_column' && c.key) taken.delete(c.key);
    if (c.op === 'add_column') {
      const key = addedKey(c, taken);
      if (key) taken.add(key);
      if (c.rule && key) {
        out.push({ ...c, column: { ...c.column!, key }, rule: null }, { ...blank('set_rule'), key, rule: c.rule });
        notes.push(ruleNote(c.rule.type));
        return;
      }
    }
    if (c.op === 'update_column' && c.rule) {
      if (!blankColumn(c.column)) out.push({ ...c, rule: null });
      out.push({ ...blank('set_rule'), key: c.key, rule: c.rule });
      notes.push(ruleNote(c.rule.type));
      return;
    }
    out.push(c);
  });

  const warnings = answer.warnings.map((w) => ({ ...w, change: w.change === null ? null : (indexMap.get(w.change) ?? w.change) }));
  return { answer: { ...answer, changes: out, warnings }, notes };
}

const blank = (op: WireChange['op']): WireChange => ({ op, key: null, after: null, column: null, rule: null, rule_type: null, template: null });

// ================================================================ 2. wire → strict changes

const numberOrText = (v: string | null): number | string => {
  const t = (v ?? '').trim();
  const n = Number(t);
  return t !== '' && Number.isFinite(n) ? n : t;
};

/** A wire rule for a column of the given type. Unparsable values are kept so validation reports them in place. */
export function wireRuleToRule(r: NonNullable<WireChange['rule']>, type: ColumnType): RuleShape {
  const common = { severity: r.severity, ...(r.message ? { message: r.message } : {}) };
  switch (r.type) {
    case 'min':
    case 'max':
      return { type: r.type, params: { value: type === 'date' ? (r.value ?? '').trim() : numberOrText(r.value) }, ...common };
    case 'min_length':
    case 'max_length':
      return { type: r.type, params: { value: numberOrText(r.value) }, ...common };
    case 'regex':
      return { type: 'regex', params: { pattern: r.pattern ?? '', flags: r.ignore_case ? 'i' : '' }, ...common };
    case 'allowed_values':
      return { type: 'allowed_values', params: { values: r.values ?? [], case_sensitive: r.case_sensitive ?? false }, ...common };
    case 'unique':
      return { type: 'unique', params: {}, ...common };
  }
}

/**
 * Converts (already normalised) wire changes to strict changes. Follows the column types through the answer,
 * because a rule's value depends on the type at that point (dates stay text, numbers become numbers).
 * Changes that are incomplete become problems and are left out.
 */
export function toChanges(answer: WireAnswer, base: TemplateShape): { changes: TemplateChange[]; sources: number[]; problems: ChangeProblem[] } {
  const types = new Map(base.columns.map((c) => [c.key, c.type]));
  const changes: TemplateChange[] = [];
  const sources: number[] = []; // wire index of each strict change
  const problems: ChangeProblem[] = [];
  const push = (i: number, c: TemplateChange) => (changes.push(c), sources.push(i));

  answer.changes.forEach((c, i) => {
    const problem = (message: string) => problems.push({ change: i, message });
    if (c.op !== 'add_column' && c.op !== 'update_template' && !c.key) return problem(`${c.op} needs the key of a column.`);
    switch (c.op) {
      case 'add_column': {
        const col = c.column;
        if (!col?.name || !col.type) return problem('add_column needs a column with a name and a type.');
        const key = addedKey(c, types.keys())!;
        types.set(key, col.type);
        return push(i, {
          op: 'add_column',
          after: c.after,
          column: {
            key,
            name: col.name,
            type: col.type,
            required: col.required ?? false,
            delimiter: col.type === 'multiselect' ? (col.delimiter ?? ',') : null,
            aliases: col.aliases ?? [],
            rules: [],
          },
        });
      }
      case 'update_column': {
        const col = c.column;
        const set: ColumnFields = {};
        if (col?.name !== null && col?.name !== undefined) set.name = col.name;
        if (col?.type) set.type = col.type;
        if (col?.required !== null && col?.required !== undefined) set.required = col.required;
        if (col?.delimiter) set.delimiter = col.delimiter;
        if (col?.aliases) set.aliases = col.aliases;
        if (!Object.keys(set).length) return problem('update_column has nothing to change.');
        if (set.type) types.set(c.key!, set.type);
        return push(i, { op: 'update_column', key: c.key!, set });
      }
      case 'remove_column':
        types.delete(c.key!);
        return push(i, { op: 'remove_column', key: c.key! });
      case 'move_column':
        return push(i, { op: 'move_column', key: c.key!, after: c.after });
      case 'set_rule':
        if (!c.rule) return problem('set_rule needs a rule.');
        return push(i, { op: 'set_rule', key: c.key!, rule: wireRuleToRule(c.rule, types.get(c.key!) ?? 'text') });
      case 'remove_rule':
        if (!c.rule_type) return problem('remove_rule needs a rule_type.');
        return push(i, { op: 'remove_rule', key: c.key!, ruleType: c.rule_type });
      case 'update_template': {
        const t = c.template;
        const set: TemplateFields = {};
        if (t?.name !== null && t?.name !== undefined) set.name = t.name;
        if (t?.description !== null && t?.description !== undefined) set.description = t.description;
        if (t?.has_header_row !== null && t?.has_header_row !== undefined) set.hasHeaderRow = t.has_header_row;
        if (t?.allow_extra_columns !== null && t?.allow_extra_columns !== undefined) set.allowExtraColumns = t.allow_extra_columns;
        if (!Object.keys(set).length) return problem('update_template has nothing to change.');
        return push(i, { op: 'update_template', set });
      }
    }
  });
  return { changes, sources, problems };
}

// ================================================================ 3. apply

export type ChangeResult = { status: 'applied'; droppedRules?: RuleType[] } | { status: 'skipped'; reason: string };

const clone = (t: TemplateShape): TemplateShape => ({
  ...t,
  columns: t.columns.map((c) => ({ ...c, aliases: [...c.aliases], rules: c.rules.map((r) => ({ ...r, params: { ...r.params } })) })),
});

/**
 * Applies changes in order to a copy of the template. A change that can't apply (unknown column, a rule that
 * doesn't fit the column type, a duplicate name…) is skipped with a reason and the rest still apply, so the
 * browser can re-apply a suggestion to a draft the user has edited since (screen 17h).
 */
export function applyChanges(template: TemplateShape, changes: TemplateChange[]): { template: TemplateShape; results: ChangeResult[] } {
  const t = clone(template);
  const results: ChangeResult[] = [];
  const find = (key: string) => t.columns.findIndex((c) => c.key === key);
  const nameTaken = (name: string, except?: string) =>
    t.columns.some((c) => c.key !== except && c.name.trim().toLowerCase() === name.trim().toLowerCase());
  /** index to insert at for `after`, or null if `after` names no column */
  const insertAt = (after: string | null): number | null => {
    if (after === null) return t.columns.length;
    if (after === AT_START) return 0;
    const i = find(after);
    return i === -1 ? null : i + 1;
  };

  for (const c of changes) {
    const skip = (reason: string) => results.push({ status: 'skipped', reason });
    if (c.op === 'update_template') {
      Object.assign(t, c.set);
      results.push({ status: 'applied' });
      continue;
    }
    if (c.op === 'add_column') {
      if (find(c.column.key) !== -1) {
        skip(`A column "${c.column.key}" already exists.`);
        continue;
      }
      if (nameTaken(c.column.name)) {
        skip(`A column named "${c.column.name}" already exists.`);
        continue;
      }
      const at = insertAt(c.after);
      if (at === null) {
        skip(`There is no column "${c.after}" to place it after.`);
        continue;
      }
      t.columns.splice(at, 0, { ...c.column, aliases: [...c.column.aliases], rules: [...c.column.rules] });
      results.push({ status: 'applied' });
      continue;
    }

    const i = find(c.key);
    if (i === -1) {
      skip(`There is no column "${c.key}".`);
      continue;
    }
    const col = t.columns[i];
    switch (c.op) {
      case 'update_column': {
        if (c.set.name !== undefined && nameTaken(c.set.name, col.key)) {
          skip(`A column named "${c.set.name}" already exists.`);
          continue;
        }
        const dropped: RuleType[] = [];
        if (c.set.type && c.set.type !== col.type) {
          // Same as the builder's withType: rules that don't fit the new type are dropped.
          col.rules = col.rules.filter((r) => RULES_FOR_TYPE[c.set.type!].includes(r.type) || (dropped.push(r.type), false));
          col.delimiter = c.set.type === 'multiselect' ? (c.set.delimiter ?? col.delimiter ?? ',') : null;
          col.type = c.set.type;
        }
        if (c.set.name !== undefined) col.name = c.set.name;
        if (c.set.required !== undefined) col.required = c.set.required;
        if (c.set.aliases !== undefined) col.aliases = [...c.set.aliases];
        if (c.set.delimiter && col.type === 'multiselect') col.delimiter = c.set.delimiter;
        results.push(dropped.length ? { status: 'applied', droppedRules: dropped } : { status: 'applied' });
        continue;
      }
      case 'remove_column':
        t.columns.splice(i, 1);
        results.push({ status: 'applied' });
        continue;
      case 'move_column': {
        if (c.after === c.key) {
          skip("A column can't be placed after itself.");
          continue;
        }
        t.columns.splice(i, 1);
        const at = insertAt(c.after);
        if (at === null) {
          t.columns.splice(i, 0, col);
          skip(`There is no column "${c.after}" to place it after.`);
          continue;
        }
        t.columns.splice(at, 0, col);
        results.push({ status: 'applied' });
        continue;
      }
      case 'set_rule': {
        if (!RULES_FOR_TYPE[col.type].includes(c.rule.type)) {
          skip(`"${RULE_LABELS[c.rule.type]}" can't be used on a ${col.type} column.`);
          continue;
        }
        const existing = col.rules.findIndex((r) => r.type === c.rule.type);
        if (existing === -1) col.rules.push({ ...c.rule, params: { ...c.rule.params } });
        else col.rules[existing] = { ...c.rule, params: { ...c.rule.params } };
        results.push({ status: 'applied' });
        continue;
      }
      case 'remove_rule': {
        const existing = col.rules.findIndex((r) => r.type === c.ruleType);
        if (existing === -1) {
          skip(`Column "${col.key}" has no "${RULE_LABELS[c.ruleType]}" rule.`);
          continue;
        }
        col.rules.splice(existing, 1);
        results.push({ status: 'applied' });
        continue;
      }
    }
  }
  return { template: t, results };
}

// ================================================================ 4. check the result

export interface TemplateError {
  /** schema path, e.g. "columns.2.rules.0.params.value" */
  path: string;
  /** the column the error belongs to (null for template-level errors) */
  key: string | null;
  message: string;
}

/** All validation errors of a template shape: the shared schema, plus (server) patterns that must compile with RE2. */
export function templateErrors(t: TemplateShape, regex?: RegexCompiler): TemplateError[] {
  const errors: TemplateError[] = [];
  const keyAt = (path: (string | number)[]) => (path[0] === 'columns' && typeof path[1] === 'number' ? (t.columns[path[1]]?.key ?? null) : null);
  const parsed = templateInputSchema.safeParse(t);
  if (!parsed.success) {
    // One message per field: the last one, which comes from the more specific cross-field check (e.g. "Enter a
    // number." on a number column rather than the generic union message).
    const byPath = new Map<string, TemplateError>();
    for (const issue of parsed.error.issues) byPath.set(issue.path.join('.'), { path: issue.path.join('.'), key: keyAt(issue.path), message: issue.message });
    errors.push(...byPath.values());
  }
  if (regex) {
    t.columns.forEach((c, i) =>
      c.rules.forEach((r, j) => {
        if (r.type !== 'regex' || typeof r.params.pattern !== 'string') return;
        try {
          regex(r.params.pattern, typeof r.params.flags === 'string' ? r.params.flags : '');
        } catch {
          errors.push({
            path: `columns.${i}.rules.${j}.params.pattern`,
            key: c.key,
            message: 'This pattern uses a feature that is not supported (for example lookahead or backreferences).',
          });
        }
      }),
    );
  }
  return errors;
}

/** Identity of an error that survives columns moving around: column key + path inside the column (rules by type). */
function signature(t: TemplateShape, e: TemplateError): string {
  const parts = e.path.split('.');
  if (parts[0] !== 'columns' || e.key === null) return `template|${e.path}|${e.message}`;
  const col = t.columns[Number(parts[1])];
  const inner = parts.slice(2);
  if (inner[0] === 'rules' && col?.rules[Number(inner[1])]) inner[1] = col.rules[Number(inner[1])].type;
  return `${e.key}|${inner.join('.')}|${e.message}`;
}

/** Errors the change set introduced (errors the draft already had are counted, not blamed on the AI). */
export function checkTemplate(before: TemplateShape, after: TemplateShape, regex?: RegexCompiler) {
  const old = new Set(templateErrors(before, regex).map((e) => signature(before, e)));
  const all = templateErrors(after, regex);
  const newErrors = all.filter((e) => !old.has(signature(after, e)));
  return { newErrors, existingErrors: all.length - newErrors.length };
}

// ================================================================ 5. diff for the UI

export type FieldChange = { field: 'name' | 'type' | 'required' | 'delimiter' | 'aliases'; before: unknown; after: unknown };
export type RuleChange = { type: RuleType; status: 'added' | 'changed' | 'removed'; before?: RuleShape; after?: RuleShape };

export interface ColumnDiff {
  key: string;
  status: 'added' | 'removed' | 'changed' | 'unchanged';
  /** the column as it is after the change (as it was, for removed columns) */
  column: ColumnShape;
  fields: FieldChange[];
  rules: RuleChange[];
  moved: boolean;
}

export interface TemplateDiff {
  template: { field: keyof TemplateFields; before: unknown; after: unknown }[];
  /** every column in the new order; removed columns appear where they used to be */
  columns: ColumnDiff[];
  counts: { added: number; removed: number; changed: number };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Columns whose relative order changed: everything outside the longest run kept in the same order. */
function movedKeys(beforeKeys: string[], afterKeys: string[]): Set<string> {
  const common = afterKeys.filter((k) => beforeKeys.includes(k));
  const seq = common.map((k) => beforeKeys.indexOf(k));
  // O(n²) longest increasing subsequence (templates have at most 200 columns)
  const len = seq.map(() => 1);
  const prev = seq.map(() => -1);
  for (let i = 0; i < seq.length; i++)
    for (let j = 0; j < i; j++)
      if (seq[j] < seq[i] && len[j] + 1 > len[i]) {
        len[i] = len[j] + 1;
        prev[i] = j;
      }
  const keep = new Set<string>();
  let i = len.indexOf(Math.max(0, ...len));
  while (i >= 0) {
    keep.add(common[i]);
    i = prev[i];
  }
  return new Set(common.filter((k) => !keep.has(k)));
}

export function diffTemplates(before: TemplateShape, after: TemplateShape): TemplateDiff {
  const template = (['name', 'description', 'hasHeaderRow', 'allowExtraColumns'] as const)
    .filter((f) => !same(before[f] ?? '', after[f] ?? ''))
    .map((f) => ({ field: f, before: before[f], after: after[f] }));
  const beforeByKey = new Map(before.columns.map((c) => [c.key, c]));
  const afterKeys = new Set(after.columns.map((c) => c.key));
  const moved = movedKeys(
    before.columns.map((c) => c.key),
    after.columns.map((c) => c.key),
  );

  const diffColumn = (c: ColumnShape): ColumnDiff => {
    const old = beforeByKey.get(c.key);
    if (!old) return { key: c.key, status: 'added', column: c, fields: [], rules: c.rules.map((r) => ({ type: r.type, status: 'added', after: r })), moved: false };
    const fields = (['name', 'type', 'required', 'delimiter', 'aliases'] as const)
      .filter((f) => !same(old[f], c[f]))
      .map((f) => ({ field: f, before: old[f], after: c[f] }));
    const rules: RuleChange[] = [];
    for (const r of c.rules) {
      const o = old.rules.find((x) => x.type === r.type);
      if (!o) rules.push({ type: r.type, status: 'added', after: r });
      else if (!same(o, r)) rules.push({ type: r.type, status: 'changed', before: o, after: r });
    }
    for (const o of old.rules) if (!c.rules.some((r) => r.type === o.type)) rules.push({ type: o.type, status: 'removed', before: o });
    const isMoved = moved.has(c.key);
    return { key: c.key, status: fields.length || rules.length || isMoved ? 'changed' : 'unchanged', column: c, fields, rules, moved: isMoved };
  };

  const columns: ColumnDiff[] = after.columns.map(diffColumn);
  // Removed columns go back where they were: after the nearest earlier column that still exists.
  before.columns.forEach((c, i) => {
    if (afterKeys.has(c.key)) return;
    const removed: ColumnDiff = { key: c.key, status: 'removed', column: c, fields: [], rules: [], moved: false };
    let anchor = -1;
    for (let j = i - 1; j >= 0 && anchor === -1; j--) anchor = columns.findIndex((d) => d.key === before.columns[j].key);
    columns.splice(anchor + 1, 0, removed);
  });
  const count = (s: ColumnDiff['status']) => columns.filter((d) => d.status === s).length;
  return { template, columns, counts: { added: count('added'), removed: count('removed'), changed: count('changed') } };
}

// ================================================================ 6. guard for destructive suggestions

/** Limits for suggestions that need a typed confirmation before they can be applied (screen 17g). */
export const GUARD = { removedShare: 0.5, maxChangesToExisting: 20 };

export function needsConfirmation(before: TemplateShape, changes: TemplateChange[]): string | null {
  const existing = new Set(before.columns.map((c) => c.key));
  const removed = changes.filter((c) => c.op === 'remove_column' && existing.has(c.key)).length;
  if (removed >= 2 && removed > before.columns.length * GUARD.removedShare) {
    return `This suggestion removes ${removed} of ${before.columns.length} columns.`;
  }
  const touching = changes.filter((c) => {
    const k = changeKey(c);
    return c.op !== 'add_column' && k !== null && existing.has(k);
  }).length;
  if (touching > GUARD.maxChangesToExisting) return `This suggestion makes ${touching} changes to existing columns.`;
  return null;
}

// ================================================================ 7. the whole pipeline

export interface Evaluation {
  /** the answer after normalisation (what a repair prompt shows back to the model) */
  answer: WireAnswer;
  notes: string[];
  changes: TemplateChange[];
  results: ChangeResult[];
  template: TemplateShape;
  /** why the answer can't be used as is: incomplete or skipped changes, and validation errors it introduced */
  problems: ChangeProblem[];
  /** validation errors the draft already had (not the AI's fault) */
  existingErrors: number;
  diff: TemplateDiff;
  /** set when the user must confirm before applying (large or destructive) */
  confirm: string | null;
  /** model warnings, pointing at strict change numbers */
  warnings: { change: number | null; message: string }[];
}

/**
 * Runs a model's answer against a template: normalise, convert, apply, check. `ok` (no problems) means the
 * suggestion can be shown as "passes template checks". Problem change numbers refer to `answer.changes`.
 */
export function evaluateAnswer(base: TemplateShape, raw: WireAnswer, regex?: RegexCompiler): Evaluation & { ok: boolean } {
  const { answer, notes } = normalizeWire(raw, base.columns);
  const { changes, sources, problems } = toChanges(answer, base);
  const { template, results } = applyChanges(base, changes);
  results.forEach((r, i) => {
    if (r.status === 'skipped') problems.push({ change: sources[i], message: r.reason });
  });
  const { newErrors, existingErrors } = checkTemplate(base, template, regex);
  for (const e of newErrors) {
    // blame the last change that touched the column (or the template)
    let blamed: number | null = null;
    changes.forEach((c, i) => {
      if (results[i].status === 'applied' && changeKey(c) === e.key) blamed = sources[i];
    });
    problems.push({ change: blamed, message: e.key ? `${e.key}: ${e.message}` : e.message });
  }
  const strictIndex = (wire: number | null) => (wire === null ? null : sources.indexOf(wire) === -1 ? null : sources.indexOf(wire));
  problems.sort((a, b) => (a.change ?? -1) - (b.change ?? -1));
  return {
    ok: problems.length === 0,
    answer,
    notes,
    changes,
    results,
    template,
    problems,
    existingErrors,
    diff: diffTemplates(base, template),
    confirm: needsConfirmation(base, changes),
    warnings: answer.warnings.map((w) => ({ change: strictIndex(w.change), message: w.message })),
  };
}
