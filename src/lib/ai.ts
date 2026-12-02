/**
 * AI template assistant: API client and the small pieces of state the screens share (plan §4.6, screens 12–17).
 * Every call goes to the DataDesk API; the browser never talks to an AI provider (CSP connect-src 'self').
 */
import { useEffect, useState } from 'react';
import type {
  AiModelGroup,
  AiProviderId,
  AiProviderInfo,
  AiSettings,
  AiUsage,
  TemplateAssistRequest,
  TemplateAssistResponse,
} from '@datadesk/shared/api';
import { RULE_LABELS, RULES_FOR_TYPE } from '@datadesk/shared/rules';
import type { ColumnDiff, RuleShape, TemplateChange, TemplateDiff } from '@datadesk/shared/templateChanges';
import { api, ApiError } from './api';
import { TYPE_DEFS } from './columnTypes';
import type { DraftTemplate } from './templateDraft';

export type { AiModelGroup, AiProviderId, AiProviderInfo, AiSettings, AiUsage, TemplateAssistResponse };
export interface ModelChoice {
  provider: AiProviderId;
  model: string;
}

// ---------------------------------------------------------------- API

/** The user's providers, or null when the AI features are switched off on this server (the endpoints don't exist). */
export async function loadAiProviders(): Promise<AiProviderInfo[] | null> {
  try {
    return (await api<{ providers: AiProviderInfo[] }>('/ai/providers')).providers;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404) return null;
    throw e;
  }
}
export const getAiModels = (refresh = false) => api<{ providers: AiModelGroup[] }>(`/ai/models${refresh ? '?refresh=1' : ''}`).then((r) => r.providers);
export const assistTemplate = (body: TemplateAssistRequest, signal?: AbortSignal) =>
  api<TemplateAssistResponse>('/ai/template-assist', { method: 'POST', body, signal });
/** Best effort: it only feeds usage numbers, so a failure is ignored. */
export const recordAiOutcome = (requestId: string, applied: number, discarded: number) =>
  api<void>(`/ai/requests/${requestId}/outcome`, { method: 'POST', body: { applied, discarded } }).catch(() => undefined);
export const saveAiKey = (provider: AiProviderId, apiKey: string) =>
  api<{ provider: AiProviderInfo; sameAsBefore: boolean }>(`/ai/providers/${provider}/key`, { method: 'PUT', body: { apiKey } });
export const deleteAiKey = (provider: AiProviderId) => api<void>(`/ai/providers/${provider}/key`, { method: 'DELETE' });
export const testAiKey = (provider: AiProviderId) =>
  api<{ provider: AiProviderInfo; check: { ok: boolean; message: string } }>(`/ai/providers/${provider}/test`, { method: 'POST' });
export const getAiSettings = () => api<{ settings: AiSettings }>('/ai/settings').then((r) => r.settings);
export const saveAiSettings = (s: AiSettings) => api<{ settings: AiSettings }>('/ai/settings', { method: 'PUT', body: s }).then((r) => r.settings);
export const getAiUsage = () => api<{ usage: AiUsage }>('/ai/usage').then((r) => r.usage);

// ---------------------------------------------------------------- is the feature on? (cached for the session)

let availability: Promise<boolean> | null = null;
/** Whether the server has the AI features switched on. Asked once; the answer doesn't change while the page is open. */
export function aiAvailable(): Promise<boolean> {
  availability ??= loadAiProviders().then((p) => p !== null, () => false);
  return availability;
}
/** For tests: forget the cached answer. */
export const resetAiAvailability = () => {
  availability = null;
};
/** null while asking, then true/false. */
export function useAiAvailable(): boolean | null {
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    aiAvailable().then((v) => live && setOn(v));
    return () => {
      live = false;
    };
  }, []);
  return on;
}

// ---------------------------------------------------------------- which model to start with

const rememberKey = (userId: string) => `datadesk.ai.model.${userId}`;
export function rememberModel(userId: string, m: ModelChoice) {
  try {
    localStorage.setItem(rememberKey(userId), JSON.stringify(m));
  } catch {
    /* private mode: not remembered */
  }
}
export function rememberedModel(userId: string): ModelChoice | null {
  try {
    const v = JSON.parse(localStorage.getItem(rememberKey(userId)) ?? 'null');
    return v && typeof v.provider === 'string' && typeof v.model === 'string' ? v : null;
  } catch {
    return null;
  }
}

const offered = (groups: AiModelGroup[], m: ModelChoice | null) => m !== null && groups.some((g) => g.id === m.provider && g.models.some((x) => x.id === m.model));

/** The last model used ▸ the user's default (Settings) ▸ the first connected provider's recommended model. */
export function chooseModel(groups: AiModelGroup[], remembered: ModelChoice | null, preferred: ModelChoice | null): ModelChoice | null {
  if (offered(groups, remembered)) return remembered;
  if (offered(groups, preferred)) return preferred;
  const g = groups.find((x) => x.recommended);
  return g ? { provider: g.id, model: g.recommended! } : null;
}

export const PROVIDER_LABELS: Record<AiProviderId, { name: string; mark: string; blurb: string }> = {
  gemini: { name: 'Gemini', mark: 'G', blurb: 'Google AI Studio API key' },
  groq: { name: 'Groq', mark: 'Gq', blurb: 'Very fast open-weight models' },
  openrouter: { name: 'OpenRouter', mark: 'OR', blurb: 'One key for models from many vendors' },
};

// ---------------------------------------------------------------- "Create with AI" → builder hand-off

export interface ChatTurn {
  role: 'user' | 'assistant';
  text: string;
  /** assistant turns: which model wrote it */
  by?: string;
}
export interface AiHandoff {
  draft: DraftTemplate;
  conversation: ChatTurn[];
  requestIds: string[];
}
let handoff: AiHandoff | null = null;
/** The create dialog leaves its draft here; the new-template builder reads it, then clears it (once mounted). */
export const setAiHandoff = (h: AiHandoff) => {
  handoff = h;
};
/** Read without clearing: React may run a state initialiser twice (StrictMode), so clearing happens in an effect. */
export const peekAiHandoff = (): AiHandoff | null => handoff;
export const clearAiHandoff = () => {
  handoff = null;
};

// ---------------------------------------------------------------- describing a suggestion (change cards)

const typeLabel = (t: string) => TYPE_DEFS[t as keyof typeof TYPE_DEFS]?.label ?? t;

/** "a, b, c +4 more" */
const shortList = (values: string[], max = 4) => (values.length <= max ? values.join(', ') : `${values.slice(0, max).join(', ')} +${values.length - max} more`);

export function describeRule(r: RuleShape): string {
  const p = r.params as Record<string, unknown>;
  const detail =
    r.type === 'regex'
      ? String(p.pattern)
      : r.type === 'allowed_values'
        ? shortList(p.values as string[])
        : r.type === 'unique'
          ? ''
          : String(p.value);
  return `${RULE_LABELS[r.type]}${detail ? ` ${detail}` : ''}`;
}

const show = (v: unknown) => (Array.isArray(v) ? v.join(', ') || 'none' : typeof v === 'boolean' ? (v ? 'on' : 'off') : v === null ? 'none' : typeof v === 'string' ? typeLabel(v) : String(v));

export interface ChangeText {
  kind: 'add' | 'mod' | 'del';
  title: string;
  detail: string;
}

/** One line (plus detail) per change for the suggestion card (screen 14). */
export function describeChange(c: TemplateChange, diff: TemplateDiff): ChangeText {
  const col = (key: string): ColumnDiff | undefined => diff.columns.find((d) => d.key === key);
  switch (c.op) {
    case 'add_column': {
      const parts = [typeLabel(c.column.type), c.column.required ? 'required' : 'optional'];
      if (c.column.type === 'multiselect') parts.push(`split by ${c.column.delimiter}`);
      if (c.column.aliases.length) parts.push(`matches ${c.column.aliases.join(', ')}`);
      if (c.after) parts.push(c.after === '__start__' ? 'first' : `after ${c.after}`);
      return { kind: 'add', title: `Add column ${c.column.name}`, detail: parts.join(' · ') };
    }
    case 'update_column': {
      const d = col(c.key);
      // Only what THIS change sets (the diff covers the whole suggestion, e.g. a rename by another change).
      const fields = (d?.fields ?? []).filter((f) => f.field in c.set).map((f) => `${f.field} ${show(f.before)} → ${show(f.after)}`);
      // Rules dropped because they don't fit the new type (not ones removed by other changes).
      const newType = c.set.type;
      const dropped = newType ? (d?.rules ?? []).filter((r) => r.status === 'removed' && !RULES_FOR_TYPE[newType].includes(r.type)).map((r) => RULE_LABELS[r.type]) : [];
      return {
        kind: 'mod',
        title: `Change ${c.key}`,
        detail: [fields.join(' · ') || 'no visible change', dropped.length ? `drops ${dropped.join(', ')} (doesn't fit the new type)` : ''].filter(Boolean).join(' · '),
      };
    }
    case 'remove_column':
      return { kind: 'del', title: `Remove column ${c.key}`, detail: 'Uploads already checked with earlier versions are not affected' };
    case 'move_column':
      return { kind: 'mod', title: `Move ${c.key}`, detail: c.after === null ? 'to the end' : c.after === '__start__' ? 'to the start' : `after ${c.after}` };
    case 'set_rule': {
      const existed = col(c.key)?.rules.some((r) => r.type === c.rule.type && r.status === 'changed');
      return {
        kind: existed ? 'mod' : 'add',
        title: `${existed ? 'Change' : 'Add'} rule on ${c.key}`,
        detail: `${describeRule(c.rule)} · ${c.rule.severity === 'warning' ? 'Warning' : 'Error'}${c.rule.message ? ` · "${c.rule.message}"` : ''}`,
      };
    }
    case 'remove_rule':
      return { kind: 'del', title: `Remove rule from ${c.key}`, detail: RULE_LABELS[c.ruleType] };
    case 'update_template': {
      const parts = Object.entries(c.set).map(([k, v]) => `${k === 'hasHeaderRow' ? 'header row' : k === 'allowExtraColumns' ? 'extra columns allowed' : k} → ${show(v)}`);
      return { kind: 'mod', title: 'Template settings', detail: parts.join(' · ') };
    }
  }
}

/**
 * Which changes must be ticked or unticked together: a change that targets a column added by another change
 * depends on it (unticking the column unticks its rules; ticking a rule ticks its column).
 */
export function dependencies(changes: TemplateChange[]): Map<number, number> {
  const addedAt = new Map<string, number>();
  changes.forEach((c, i) => c.op === 'add_column' && addedAt.set(c.column.key, i));
  const dependsOn = new Map<number, number>();
  changes.forEach((c, i) => {
    if (c.op === 'add_column' || c.op === 'update_template') return;
    const parent = addedAt.get(c.key);
    if (parent !== undefined && parent < i) dependsOn.set(i, parent);
  });
  return dependsOn;
}

export function toggleChange(selected: boolean[], i: number, changes: TemplateChange[]): boolean[] {
  const deps = dependencies(changes);
  const next = [...selected];
  next[i] = !next[i];
  if (next[i] && deps.has(i)) next[deps.get(i)!] = true; // a rule needs its new column
  if (!next[i]) deps.forEach((parent, child) => parent === i && (next[child] = false)); // a column takes its rules along
  return next;
}
