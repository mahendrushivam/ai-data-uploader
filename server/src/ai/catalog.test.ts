import { describe, expect, it } from 'vitest';
import { CATALOG, DEFAULT_TEMPERATURE, curate, isAllowed, missingCurated, parseAllowList, temperatureFor, type ListedModel } from './catalog.js';

describe('curated catalog (plan §0.2)', () => {
  it('has the agreed recommendations', () => {
    const tagged = Object.fromEntries(Object.entries(CATALOG).map(([p, list]) => [p, list.map((e) => `${e.id}:${e.tags.join('+')}`)]));
    expect(tagged).toEqual({
      gemini: ['gemini-3.5-flash:recommended', 'gemini-3.6-flash:best_quality', 'gemini-3.5-flash-lite:lowest_cost'],
      groq: ['llama-3.3-70b-versatile:recommended'],
      openrouter: ['anthropic/claude-sonnet-4:recommended'],
    });
  });

  it('Gemini 3.x models keep the provider default temperature; others use a low one', () => {
    expect(temperatureFor('gemini', 'gemini-3.6-flash')).toBeNull();
    expect(temperatureFor('gemini', 'gemini-2.5-flash')).toBe(DEFAULT_TEMPERATURE);
    expect(temperatureFor('openrouter', 'anthropic/claude-sonnet-4')).toBe(0.2);
  });
});

describe('AI_ALLOWED_MODELS', () => {
  it('unset or blank allows everything', () => {
    expect(parseAllowList(undefined)).toBeNull();
    expect(parseAllowList('  ')).toBeNull();
    expect(isAllowed(null, 'groq', 'anything')).toBe(true);
  });

  it('matches * patterns per provider; unlisted providers are not allowed', () => {
    const allow = parseAllowList('gemini:gemini-3.5-*, openrouter:anthropic/*, openrouter:openai/gpt-4o-mini');
    expect(isAllowed(allow, 'gemini', 'gemini-3.5-flash-lite')).toBe(true);
    expect(isAllowed(allow, 'gemini', 'gemini-2.5-flash')).toBe(false);
    expect(isAllowed(allow, 'openrouter', 'anthropic/claude-sonnet-4')).toBe(true);
    expect(isAllowed(allow, 'openrouter', 'openai/gpt-4o-mini')).toBe(true);
    expect(isAllowed(allow, 'openrouter', 'openai/gpt-4o-mini-2')).toBe(false);
    expect(isAllowed(allow, 'groq', 'llama-3.3-70b-versatile')).toBe(false);
    // dots and other regex characters are literal
    expect(isAllowed(parseAllowList('gemini:gemini-3.5-flash'), 'gemini', 'gemini-3x5-flash')).toBe(false);
  });

  it('explains a malformed value', () => {
    for (const bad of ['gemini', 'bard:x', 'groq:', ':x']) expect(() => parseAllowList(bad), bad).toThrow(/should look like provider:model-pattern/);
  });
});

describe('curate (live list → picker)', () => {
  const listed: ListedModel[] = [
    { id: 'zeta-model', contextWindow: 1000, outputMode: 'json_object' },
    { id: 'gemini-3.5-flash-lite', label: 'Flash-Lite (provider label)', contextWindow: 1_048_576, outputMode: 'json_schema' },
    { id: 'alpha-model', label: 'Alpha', contextWindow: null, outputMode: 'json_schema' },
    { id: 'gemini-3.5-flash', contextWindow: 1_048_576, outputMode: 'json_schema' },
    { id: 'no-json', contextWindow: null, outputMode: null },
  ];

  it('puts curated models first (in catalog order) with their tags and labels, then the rest by id', () => {
    const r = curate('gemini', listed, null);
    expect(r.models.map((m) => [m.id, m.label, m.tags])).toEqual([
      ['gemini-3.5-flash', 'Gemini 3.5 Flash', ['recommended']],
      ['gemini-3.5-flash-lite', 'Gemini 3.5 Flash-Lite', ['lowest_cost']],
      ['alpha-model', 'Alpha', []],
      ['zeta-model', 'zeta-model', []],
    ]);
    expect(r.recommended).toBe('gemini-3.5-flash');
    expect(r.hidden).toEqual({ noStructuredOutput: 1, notAllowed: 0 });
  });

  it('a curated model the provider does not list is not shown (and is reported as missing)', () => {
    expect(curate('gemini', listed, null).models.some((m) => m.id === 'gemini-3.6-flash')).toBe(false);
    expect(missingCurated('gemini', listed)).toEqual(['gemini-3.6-flash']);
  });

  it('without the recommended model, the first offered model is preselected; with nothing offered, none', () => {
    const r = curate('gemini', listed.filter((m) => m.id !== 'gemini-3.5-flash'), null);
    expect(r.recommended).toBe('gemini-3.5-flash-lite');
    expect(curate('groq', [], null)).toEqual({ models: [], recommended: null, hidden: { noStructuredOutput: 0, notAllowed: 0 } });
  });

  it('applies the allowlist and counts what it hides', () => {
    const r = curate('gemini', listed, parseAllowList('gemini:gemini-3.5-*'));
    expect(r.models.map((m) => m.id)).toEqual(['gemini-3.5-flash', 'gemini-3.5-flash-lite']);
    expect(r.hidden).toEqual({ noStructuredOutput: 1, notAllowed: 2 });
  });
});
