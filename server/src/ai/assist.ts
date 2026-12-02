/**
 * The assistant pipeline (plan §4.1): prompt → model → parse → normalise → apply → check, and if the answer
 * can't be used, ONE repair round with the problems sent back (plan §3). No HTTP or database here, so the API
 * route and the smoke test (`npm run ai:smoke`) run exactly the same steps.
 */
import { parseWireAnswer, WIRE_JSON_SCHEMA } from '@datadesk/shared/aiWire';
import { buildRepairMessage, buildSystemPrompt, buildUserMessage, type ChatMessage, type CsvSample } from '@datadesk/shared/aiPrompt';
import type { AiOutputMode } from '@datadesk/shared/api';
import type { RegexCompiler } from '@datadesk/shared/rules';
import { evaluateAnswer, type ChangeProblem, type Evaluation, type TemplateShape } from '@datadesk/shared/templateChanges';
import type { GenerateResult } from './providers/adapter.js';
import type { AssistRequest } from './service.js';

export type Generate = (req: AssistRequest) => Promise<GenerateResult>;

export interface AssistInput {
  template: TemplateShape;
  request: string;
  history?: ChatMessage[];
  sample?: CsvSample;
}

export interface AssistAttempt {
  /** the model's raw text (kept in memory for the smoke report; never stored) */
  text: string;
  outputMode: AiOutputMode;
  fellBack: boolean;
  truncated: boolean;
  ms: number;
  ok: boolean;
  problems: ChangeProblem[];
}

export interface AssistUsage {
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
}

export type AssistOutcome =
  | { ok: true; repaired: boolean; reply: string; evaluation: Evaluation; attempts: AssistAttempt[]; usage: AssistUsage }
  | { ok: false; attempts: AssistAttempt[]; usage: AssistUsage; problems: ChangeProblem[] };

/** The user-facing text for an answer that failed twice (screen 17e). */
export const INVALID_OUTPUT_MESSAGE = "The model's answer didn't fit the template format, even after one automatic retry. Nothing was changed.";

function judge(text: string, truncated: boolean, base: TemplateShape, regex?: RegexCompiler): { problems: ChangeProblem[]; evaluation: (Evaluation & { ok: boolean }) | null; reply: string } {
  if (truncated) return { problems: [{ change: null, message: 'The answer was cut off (it hit the output limit). Answer more briefly.' }], evaluation: null, reply: '' };
  const parsed = parseWireAnswer(text);
  if (!parsed.ok) return { problems: [{ change: null, message: parsed.error }], evaluation: null, reply: '' };
  const evaluation = evaluateAnswer(base, parsed.answer, regex);
  return { problems: evaluation.problems, evaluation, reply: parsed.answer.reply };
}

export async function runAssist(generate: Generate, input: AssistInput, opts: { regex?: RegexCompiler; signal?: AbortSignal } = {}): Promise<AssistOutcome> {
  const userMessage = buildUserMessage(input);
  const attempts: AssistAttempt[] = [];
  const usage: AssistUsage = { inputTokens: 0, outputTokens: 0, latencyMs: 0 };
  let message = userMessage;
  let problems: ChangeProblem[] = [];

  for (let attempt = 1; attempt <= 2; attempt++) {
    const r = await generate({ system: buildSystemPrompt, user: message, schema: WIRE_JSON_SCHEMA, signal: opts.signal, name: attempt === 1 ? 'generate' : 'repair' });
    usage.inputTokens += r.usage.input ?? 0;
    usage.outputTokens += r.usage.output ?? 0;
    usage.latencyMs += r.ms;
    const j = judge(r.text, r.truncated, input.template, opts.regex);
    attempts.push({ text: r.text, outputMode: r.outputMode, fellBack: r.fellBack, truncated: r.truncated, ms: r.ms, ok: j.problems.length === 0, problems: j.problems });
    if (!j.problems.length && j.evaluation) return { ok: true, repaired: attempt === 2, reply: j.reply, evaluation: j.evaluation, attempts, usage };
    problems = j.problems;
    message = buildRepairMessage(userMessage, r.text, problems);
  }
  return { ok: false, attempts, usage, problems };
}
