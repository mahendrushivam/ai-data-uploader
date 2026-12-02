/**
 * Bridge between the template builder's draft and the assistant's change set (shared/templateChanges.ts).
 * The builder keeps form state (strings while typing, uids for React keys); the change set works on the
 * TemplateInput shape. Columns a suggestion doesn't touch are kept exactly as they were (including
 * half-typed values), so applying a suggestion never disturbs the user's own edits.
 */
import type { Rule } from '@datadesk/shared/rules';
import {
  applyChanges,
  changeKey,
  diffTemplates,
  type ChangeResult,
  type ColumnShape,
  type TemplateChange,
  type TemplateDiff,
  type TemplateShape,
} from '@datadesk/shared/templateChanges';
import { uid } from './id';
import { ruleToDraft, toColumnsInput, type DraftColumn, type DraftTemplate } from './templateDraft';

/** The draft as the assistant (and the API) sees it. Keys are the ones saving would use. */
export function draftToShape(d: DraftTemplate): TemplateShape {
  return {
    name: d.name,
    description: d.description,
    hasHeaderRow: d.hasHeaderRow,
    allowExtraColumns: d.allowExtraColumns,
    columns: toColumnsInput(d.columns) as ColumnShape[],
  };
}

function toDraftColumn(c: ColumnShape, prev: DraftColumn | undefined): DraftColumn {
  return {
    uid: prev?.uid ?? uid('dc_'),
    // Keep the key the column has (saved, or given by the assistant) for as long as its name is unchanged.
    savedKey: prev?.savedKey ?? c.key,
    savedName: prev?.savedName ?? c.name,
    name: c.name,
    type: c.type,
    required: c.required,
    delimiter: c.delimiter ?? ',',
    aliasesText: c.aliases.join(', '),
    rules: c.rules.map((r) => ruleToDraft(r as Rule)),
  };
}

export interface DraftApplyResult {
  draft: DraftTemplate;
  results: ChangeResult[];
  diff: TemplateDiff;
  /** keys of the columns the applied changes touched (for the ✦ markers) */
  touched: string[];
}

/** Applies a change set to the builder's draft. Skipped changes (e.g. the user renamed a column since) are reported. */
export function applyToDraft(draft: DraftTemplate, changes: TemplateChange[]): DraftApplyResult {
  const before = draftToShape(draft);
  const { template, results } = applyChanges(before, changes);
  const touched = new Set(changes.filter((_, i) => results[i].status === 'applied').map(changeKey).filter((k): k is string => k !== null));
  const previous = new Map(before.columns.map((c, i) => [c.key, draft.columns[i]]));
  const columns = template.columns.map((c) => {
    const prev = previous.get(c.key);
    return prev && !touched.has(c.key) ? prev : toDraftColumn(c, prev);
  });
  return {
    draft: {
      name: template.name,
      description: template.description ?? '',
      hasHeaderRow: template.hasHeaderRow,
      allowExtraColumns: template.allowExtraColumns,
      columns,
    },
    results,
    diff: diffTemplates(before, template),
    touched: [...touched],
  };
}
