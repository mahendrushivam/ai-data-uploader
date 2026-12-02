/** Response shapes of the DataDesk API, shared by the server and the web app. */
import type { TemplateColumn } from './rules';
import type { TemplateChange, TemplateDiff, TemplateShape } from './templateChanges';

export interface TemplateSummary {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  version: number;
  columnCount: number;
  ruleCount: number;
  uploadCount: number;
  /** First few columns, for the template cards */
  columns: { name: string; type: TemplateColumn['type']; required: boolean }[];
  createdAt: string;
  updatedAt: string;
}

export interface TemplateDetail {
  id: string;
  name: string;
  description: string | null;
  isDefault: boolean;
  version: number;
  versionId: string;
  hasHeaderRow: boolean;
  allowExtraColumns: boolean;
  columns: TemplateColumn[];
  /** set when the AI assistant helped write this version (which models, how many requests) */
  aiAssist?: { models: { provider: AiProviderId; model: string }[]; requests: number } | null;
  createdAt: string;
  updatedAt: string;
}

export type UploadStatus = 'queued' | 'validating' | 'passed' | 'passed_with_warnings' | 'failed_validation' | 'error';

export interface UploadSummary {
  id: string;
  name: string;
  status: UploadStatus;
  statusMessage: string | null;
  originalFilename: string;
  sizeBytes: number;
  /** null = uploaded without a template */
  template: { id: string; name: string; version: number } | null;
  totalRows: number | null;
  errorCount: number;
  warningCount: number;
  createdAt: string;
  /** when a worker started checking it (for "checking for 3 s" while validating) */
  validationStartedAt: string | null;
}

/** Status filter of the listing: a single status, or both in-progress states together. */
export type UploadStatusFilter = UploadStatus | 'in_progress';

export interface UploadList {
  uploads: UploadSummary[];
  /** counts per status for the current template/search filter (ignoring the status filter), for the chips */
  counts: Record<UploadStatus, number> & { all: number };
  /** templates that appear in the user's uploads (including archived ones), for the template filter */
  templates: { id: string; name: string; archived: boolean }[];
  /** true when more uploads match than are returned (newest first) */
  truncated: boolean;
}

export interface UploadRow {
  row: number;
  data: Record<string, string | string[]>;
  issues: { column: string | null; severity: 'error' | 'warning'; message: string }[];
}

/** Upload result page: the summary plus what's needed to show and explain the issues. */
export interface UploadDetail extends UploadSummary {
  invalidRowCount: number;
  issuesTruncated: boolean;
  /** exact counts per column and rule (even when stored issues were capped) */
  summary: { column: string | null; rule: string; severity: 'error' | 'warning'; count: number }[];
  /** the columns this upload was checked against, in order (from its snapshot) */
  columns: { key: string; name: string; type: TemplateColumn['type']; delimiter: string | null; required: boolean; sourceHeader: string | null }[];
  validationFinishedAt: string | null;
  /** data rows that have at least one issue (error or warning), for the Data tab's filter */
  rowsWithIssues: number;
}

export interface UploadIssue {
  row: number | null;
  column: string | null;
  rule: string;
  severity: 'error' | 'warning';
  message: string;
  value: string | null;
}

// ---------------------------------------------------------------- AI providers and models (docs/AI_ASSISTANT_PLAN.md)

export type AiProviderId = 'gemini' | 'groq' | 'openrouter';

/** How a provider is connected: a workspace key from the server's environment, the user's own key (M6), or none. */
export type AiProviderState = 'workspace_key' | 'user_key' | 'not_connected' | 'needs_attention';

/** Curated tags (server/src/ai/catalog.ts). */
export type AiModelTag = 'recommended' | 'best_quality' | 'lowest_cost';

/** How the model is asked for JSON: enforced schema, JSON-only mode, or a forced tool call. */
export type AiOutputMode = 'json_schema' | 'json_object' | 'tools';

/** Provider errors, normalised so the UI can explain them (mockup screen 17). */
export type AiErrorCode =
  | 'auth'
  | 'no_credits'
  | 'rate_limit'
  | 'model_not_found'
  | 'unsupported_format'
  | 'filtered'
  | 'bad_request'
  | 'unavailable'
  | 'timeout'
  | 'network'
  | 'not_connected'
  | 'model_not_allowed'
  | 'unexpected';

export interface AiProviderStatus {
  id: AiProviderId;
  name: string;
  state: AiProviderState;
}

export interface AiModel {
  id: string;
  label: string;
  contextWindow: number | null;
  outputMode: AiOutputMode;
  tags: AiModelTag[];
}

export interface AiModelGroup extends AiProviderStatus {
  /** curated models first (recommended, best quality, lowest cost), then the rest by id */
  models: AiModel[];
  /** the model to preselect: the curated "recommended" one if the provider lists it, else the first */
  recommended: string | null;
  /** listed by the provider but not offered, and why */
  hidden: { noStructuredOutput: number; notAllowed: number };
  /** set when the list could not be loaded (e.g. the key was rejected) */
  error: { code: AiErrorCode; message: string; retryAfterS: number | null } | null;
  /** when this list was fetched from the provider (lists are cached for a few minutes) */
  updatedAt: string | null;
}

/** POST /api/ai/template-assist: a suggestion that passed the template checks (possibly after one repair). */
export interface TemplateAssistResponse {
  /** reference for POST /api/ai/requests/:id/outcome and for `aiRequestIds` when saving the template */
  requestId: string;
  provider: AiProviderId;
  model: string;
  reply: string;
  /** apply these to the draft (shared applyChanges / applyToDraft) */
  changes: TemplateChange[];
  /** fixes DataDesk made to the model's answer (e.g. a rule moved into its own change) */
  notes: string[];
  /** side effects the model pointed out; `change` is an index into `changes` */
  warnings: { change: number | null; message: string }[];
  /** set when the user must confirm before applying (large or destructive) */
  confirm: string | null;
  diff: TemplateDiff;
  /** validation errors the draft already had before the suggestion */
  existingErrors: number;
  /** the first answer failed the checks and the model corrected it */
  repaired: boolean;
  /** sample rows actually sent (0 unless the user allowed it, decision §3) */
  sampleRowsSent: number;
  usage: { inputTokens: number; outputTokens: number; latencyMs: number };
}

/** GET /api/ai/providers: one provider as the signed-in user sees it (screen 12). Keys themselves are never sent. */
export interface AiProviderInfo extends AiProviderStatus {
  /** where the key in use comes from */
  keySource: 'user' | 'workspace' | null;
  /** last 4 characters of the user's own key */
  last4: string | null;
  /** when the user's key was last checked */
  checkedAt: string | null;
  /** the server has a workspace key for this provider (used when the user has none) */
  workspaceKey: boolean;
  /** the server can store users' own keys (AI_KEYS_SECRET is set) */
  userKeysEnabled: boolean;
}

/** GET/PUT /api/ai/settings */
export interface AiSettings {
  /** the model the assistant starts with; null = the first connected provider's recommended model */
  defaultModel: { provider: AiProviderId; model: string } | null;
  /** CSV sample rows may be sent to the provider (still asked per file); off by default */
  allowSampleRows: boolean;
}

/** GET /api/ai/usage (screen 12) */
export interface AiUsage {
  month: {
    requests: number;
    applied: number;
    discarded: number;
    inputTokens: number;
    outputTokens: number;
    byProvider: { provider: AiProviderId; requests: number }[];
  };
  /** our own limit (decision C4) and how much of it is used right now */
  limit: { max: number; windowMinutes: number; used: number };
}

/** POST /api/ai/template-assist request body (validated on the server with zod). */
export interface TemplateAssistRequest {
  provider: AiProviderId;
  model: string;
  mode: 'edit' | 'create';
  /** the saved template being edited (omitted for a new one) */
  templateId?: string;
  draft: TemplateShape;
  message: string;
  /** earlier messages of this conversation, at most 10 (plan §4.4) */
  history?: { role: 'user' | 'assistant'; content: string }[];
  /** a sample CSV: headers, and rows only if the user allowed it (the server checks again) */
  sample?: { file: string; headers: string[]; rows?: string[][] };
}
