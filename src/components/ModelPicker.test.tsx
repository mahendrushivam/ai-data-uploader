import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { aiGroups } from '../test/data';
import { ModelPicker } from './ModelPicker';

const flash = { provider: 'gemini' as const, model: 'gemini-3.5-flash' };

describe('ModelPicker (screen 13)', () => {
  it('shows the chosen provider and model, and lists models by provider with their tags and context size', async () => {
    render(<ModelPicker groups={aiGroups()} value={flash} onChange={() => {}} />);
    const button = screen.getByRole('button', { name: 'AI model' });
    expect(button).toHaveTextContent('Gemini · gemini-3.5-flash');
    await userEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const gemini = screen.getByRole('listbox', { name: 'Gemini models' });
    expect(within(gemini).getAllByRole('option').map((o) => o.textContent)).toEqual([
      '✓gemini-3.5-flashRecommended1M ctx',
      'gemini-3.6-flashBest quality1M ctx',
      'gemini-3.5-flash-liteLowest cost1M ctx',
    ]);
    expect(within(gemini).getByRole('option', { name: /gemini-3.5-flash Recommended/ })).toHaveAttribute('aria-selected', 'true');
    expect(within(screen.getByRole('group', { name: 'Groq' })).getByText('workspace key')).toBeInTheDocument();
    expect(within(screen.getByRole('listbox', { name: 'Groq models' })).getByText('131k ctx')).toBeInTheDocument();
  });

  it('picking a model reports it and closes; Escape and a click outside close too', async () => {
    const onChange = vi.fn();
    render(<ModelPicker groups={aiGroups()} value={flash} onChange={onChange} />);
    await userEvent.click(screen.getByRole('button', { name: 'AI model' }));
    await userEvent.click(screen.getByRole('option', { name: /llama-3.3-70b-versatile/ }));
    expect(onChange).toHaveBeenCalledWith({ provider: 'groq', model: 'llama-3.3-70b-versatile' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'AI model' }));
    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'AI model' }));
    await userEvent.click(document.body);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('search and the Recommended filter narrow the list', async () => {
    render(<ModelPicker groups={aiGroups()} value={flash} onChange={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'AI model' }));
    await userEvent.type(screen.getByLabelText('Search models'), 'lite');
    expect(screen.getAllByRole('option').map((o) => o.querySelector('.mn')!.textContent)).toEqual(['gemini-3.5-flash-lite']);
    expect(within(screen.getByRole('group', { name: 'Groq' })).getByText('No matching models.')).toBeInTheDocument();
    await userEvent.clear(screen.getByLabelText('Search models'));
    await userEvent.click(screen.getByRole('button', { name: 'Recommended' }));
    expect(screen.getAllByRole('option')).toHaveLength(4); // all of these are tagged
    await userEvent.click(screen.getByRole('button', { name: 'All' }));
  });

  it('unconnected providers link to Settings; a provider error is explained; hidden models are counted', async () => {
    const groups = aiGroups({
      groq: { state: 'needs_attention', models: [], error: { code: 'auth', message: 'Groq rejected the API key.', retryAfterS: null } },
      gemini: { hidden: { noStructuredOutput: 3, notAllowed: 1 } },
    });
    render(<ModelPicker groups={groups} value={flash} onChange={() => {}} />);
    await userEvent.click(screen.getByRole('button', { name: 'AI model' }));
    expect(within(screen.getByRole('group', { name: 'OpenRouter' })).getByRole('link', { name: 'Connect in Settings →' })).toHaveAttribute('href', '#/settings/ai');
    const groq = screen.getByRole('group', { name: 'Groq' });
    expect(within(groq).getByRole('alert')).toHaveTextContent('Groq rejected the API key.');
    expect(within(groq).getByRole('link', { name: 'Update the key in Settings →' })).toBeInTheDocument();
    expect(within(groq).getByText('needs attention')).toBeInTheDocument();
    expect(screen.getByText("4 more models hidden: 3 can't return structured output, 1 not enabled on this server")).toBeInTheDocument();
  });

  it('"Make this my default" and refresh', async () => {
    const onMakeDefault = vi.fn();
    const onRefresh = vi.fn();
    render(<ModelPicker groups={aiGroups()} value={flash} onChange={() => {}} onMakeDefault={onMakeDefault} onRefresh={onRefresh} />);
    await userEvent.click(screen.getByRole('button', { name: 'AI model' }));
    await userEvent.click(screen.getByRole('button', { name: 'Updated 3 min ago ↻' }));
    expect(onRefresh).toHaveBeenCalledOnce();
    await userEvent.click(screen.getByLabelText('Make this my default'));
    await userEvent.click(screen.getByRole('option', { name: /gemini-3.6-flash/ }));
    expect(onMakeDefault).toHaveBeenCalledWith({ provider: 'gemini', model: 'gemini-3.6-flash' });
  });

  it('while loading, and with nothing chosen yet', async () => {
    const { rerender } = render(<ModelPicker groups={null} value={null} onChange={() => {}} onRefresh={() => {}} />);
    expect(screen.getByRole('button', { name: 'AI model' })).toHaveTextContent('Loading models…');
    await userEvent.click(screen.getByRole('button', { name: 'AI model' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Loading models…');
    expect(screen.getByRole('button', { name: 'Refresh ↻' })).toBeInTheDocument();
    rerender(<ModelPicker groups={aiGroups({ groq: { models: [], recommended: null } })} value={null} onChange={() => {}} />);
    expect(screen.getByRole('button', { name: 'AI model' })).toHaveTextContent('Choose a model');
    expect(within(screen.getByRole('group', { name: 'Groq' })).getByText('No models available.')).toBeInTheDocument();
  });
});
