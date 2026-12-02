import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { apiError, mockApi } from '../test/mockApi';
import { aiGroups, aiProvider, aiUsage, session } from '../test/data';
import { AiSettingsPage } from './AiSettingsPage';

const PROVIDERS = [
  aiProvider('gemini', { state: 'user_key', keySource: 'user', last4: '9f2c', checkedAt: new Date(Date.now() - 120_000).toISOString() }),
  aiProvider('groq'),
  aiProvider('openrouter', { state: 'not_connected', keySource: null, workspaceKey: false }),
];

function setup(over: Parameters<typeof mockApi>[0] = {}) {
  const m = mockApi({
    'GET /api/ai/providers': { body: { providers: PROVIDERS } },
    'GET /api/ai/models': { body: { providers: aiGroups() } },
    'GET /api/ai/settings': { body: { settings: { defaultModel: null, allowSampleRows: false } } },
    'PUT /api/ai/settings': (c) => ({ body: { settings: c.body } }),
    'GET /api/ai/usage': { body: { usage: aiUsage() } },
    ...over,
  });
  render(<AiSettingsPage session={session} onLogout={() => {}} />);
  return m;
}
const card = (name: string) => screen.findByRole('region', { name });

describe('AiSettingsPage (screen 12)', () => {
  it('shows each provider’s connection: your key (last 4 only), workspace key, not connected', async () => {
    setup();
    const gemini = await card('Gemini');
    expect(within(gemini).getByText('Connected · your key')).toBeInTheDocument();
    expect(gemini).toHaveTextContent('Your key ••••••••9f2c · checked 2 min ago');
    expect(within(gemini).getByRole('button', { name: 'Replace key' })).toBeInTheDocument();
    const groq = await card('Groq');
    expect(within(groq).getByText('Connected · workspace key')).toBeInTheDocument();
    expect(within(groq).getByRole('button', { name: 'Use my own key' })).toBeInTheDocument();
    expect(within(groq).queryByRole('button', { name: 'Remove my key' })).toBeNull();
    const openrouter = await card('OpenRouter');
    expect(within(openrouter).getByText('Not connected')).toBeInTheDocument();
    expect(within(openrouter).getByLabelText('OpenRouter API key')).toHaveAttribute('type', 'password');
  });

  it('saves a key after the server has checked it; re-saving the same key is recognised', async () => {
    let n = 0;
    const m = setup({
      'PUT /api/ai/providers/:provider/key': () => ({
        body: { provider: aiProvider('openrouter', { state: 'user_key', keySource: 'user', last4: '4321', workspaceKey: false }), sameAsBefore: n++ > 0 },
      }),
    });
    const openrouter = await card('OpenRouter');
    const input = within(openrouter).getByLabelText('OpenRouter API key');
    expect(within(openrouter).getByRole('button', { name: 'Test & save' })).toBeDisabled();
    await userEvent.type(input, 'sk-or-v1-my-own-key-4321');
    await userEvent.click(within(openrouter).getByRole('button', { name: 'Test & save' }));
    expect(m.to('PUT /api/ai/providers/openrouter/key')[0].body).toEqual({ apiKey: 'sk-or-v1-my-own-key-4321' });
    expect(await within(openrouter).findByRole('status')).toHaveTextContent('OpenRouter accepted the key. It is saved and encrypted.');
    expect(openrouter).toHaveTextContent('Your key ••••••••4321');
    expect(within(openrouter).queryByLabelText('OpenRouter API key')).toBeNull(); // the key is never shown again

    await userEvent.click(within(openrouter).getByRole('button', { name: 'Replace key' }));
    await userEvent.type(within(openrouter).getByLabelText('OpenRouter API key'), 'sk-or-v1-my-own-key-4321');
    await userEvent.click(within(openrouter).getByRole('button', { name: 'Test & save' }));
    expect(await within(openrouter).findByRole('status')).toHaveTextContent('This key was already saved. It has been checked again.');
  });

  it('a rejected key is explained at the field; other failures below the card', async () => {
    let n = 0;
    setup({
      'PUT /api/ai/providers/:provider/key': () =>
        n++ === 0
          ? apiError(400, 'ai_key_rejected', 'OpenRouter rejected this key.', { apiKey: 'OpenRouter rejected this key. Check that you copied all of it.' })
          : apiError(502, 'ai_network', "The key couldn't be checked: OpenRouter can't be reached right now. It was not saved."),
    });
    const openrouter = await card('OpenRouter');
    await userEvent.type(within(openrouter).getByLabelText('OpenRouter API key'), 'bad-key-12345');
    await userEvent.click(within(openrouter).getByRole('button', { name: 'Test & save' }));
    expect(await within(openrouter).findByText('OpenRouter rejected this key. Check that you copied all of it.')).toBeInTheDocument();
    expect(within(openrouter).getByLabelText('OpenRouter API key')).toHaveAttribute('aria-invalid', 'true');
    await userEvent.type(within(openrouter).getByLabelText('OpenRouter API key'), 'x');
    expect(within(openrouter).queryByText(/rejected this key/)).toBeNull();
    await userEvent.click(within(openrouter).getByRole('button', { name: 'Test & save' }));
    expect(await within(openrouter).findByRole('status')).toHaveTextContent("The key couldn't be checked");
  });

  it('removing a key asks first, then falls back to the workspace key', async () => {
    let removed = false;
    const m = setup({
      'DELETE /api/ai/providers/:provider/key': () => ((removed = true), { status: 204 }),
      'GET /api/ai/providers': () => ({ body: { providers: removed ? [aiProvider('gemini'), PROVIDERS[1], PROVIDERS[2]] : PROVIDERS } }),
    });
    const gemini = await card('Gemini');
    await userEvent.click(within(gemini).getByRole('button', { name: 'Remove my key' }));
    const dialog = screen.getByRole('alertdialog', { name: 'Remove your Gemini key?' });
    expect(dialog).toHaveTextContent('The assistant will use the workspace key set by your administrator instead.');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(m.to('DELETE')).toHaveLength(0);
    await userEvent.click(within(gemini).getByRole('button', { name: 'Remove my key' }));
    await userEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove key' }));
    await waitFor(() => expect(within(gemini).getByText('Connected · workspace key')).toBeInTheDocument());
    expect(m.to('DELETE /api/ai/providers/gemini/key')).toHaveLength(1);
  });

  it('Test connection shows the result; a rejected key is flagged', async () => {
    setup({
      'POST /api/ai/providers/:provider/test': (_c, p) =>
        p.provider === 'groq'
          ? { body: { provider: aiProvider('groq'), check: { ok: true, message: 'Groq accepted the key.' } } }
          : { body: { provider: { ...PROVIDERS[0], state: 'needs_attention' }, check: { ok: false, message: 'Gemini rejected the API key. It may have been revoked or mistyped.' } } },
    });
    const groq = await card('Groq');
    await userEvent.click(within(groq).getByRole('button', { name: 'Test connection' }));
    expect(await within(groq).findByRole('status')).toHaveTextContent('Groq accepted the key.');
    const gemini = await card('Gemini');
    await userEvent.click(within(gemini).getByRole('button', { name: 'Test connection' }));
    expect(await within(gemini).findByRole('status')).toHaveClass('error');
    expect(within(gemini).getByText('Needs attention')).toBeInTheDocument();
    expect(gemini).toHaveTextContent('Gemini rejected your key, or it can no longer be read. Replace it, or remove it to use the workspace key.');
  });

  it('the assistant default and the sample-rows switch are saved', async () => {
    const m = setup();
    await card('Gemini');
    expect(screen.getByText(/Not set: the assistant starts with the recommended model/)).toBeInTheDocument();
    await userEvent.click(await screen.findByRole('button', { name: 'Default AI model' }));
    await userEvent.click(screen.getByRole('option', { name: /gemini-3.6-flash/ }));
    expect(m.to('PUT /api/ai/settings')[0].body).toEqual({ defaultModel: { provider: 'gemini', model: 'gemini-3.6-flash' }, allowSampleRows: false });
    expect(await screen.findByText('Default model saved.')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Use the recommended model instead' }));
    await waitFor(() => expect(m.to('PUT /api/ai/settings')[1].body).toEqual({ defaultModel: null, allowSampleRows: false }));

    const toggle = screen.getByRole('switch', { name: 'Allow sample rows' });
    expect(toggle).not.toBeChecked();
    await userEvent.click(toggle);
    await waitFor(() => expect(m.to('PUT /api/ai/settings')[2].body).toEqual({ defaultModel: null, allowSampleRows: true }));
    expect(await screen.findByText('Sample rows allowed.')).toBeInTheDocument();
  });

  it('usage this month and the current limit', async () => {
    setup();
    const usage = await screen.findByTestId('usage');
    expect(usage).toHaveTextContent('Limit 60 per 30 min · 3 used now');
    expect(usage).toHaveTextContent('42 requests (38 changes applied, 4 discarded)');
    expect(usage).toHaveTextContent('Gemini 27');
    expect(usage).toHaveTextContent('Groq 15');
  });

  it('explains when the feature is off, when personal keys are off, and load failures', async () => {
    mockApi({});
    const { unmount } = render(<AiSettingsPage session={session} onLogout={() => {}} />);
    expect(await screen.findByTestId('ai-off')).toHaveTextContent('The AI assistant is turned off on this DataDesk server.');
    unmount();

    setup({ 'GET /api/ai/providers': { body: { providers: PROVIDERS.map((p) => ({ ...p, userKeysEnabled: false, keySource: p.keySource === 'user' ? null : p.keySource })) } } });
    const openrouter = await card('OpenRouter');
    expect(openrouter).toHaveTextContent("Not available: no workspace key is set, and personal keys aren't enabled on this server.");
    expect(within(openrouter).queryByLabelText('OpenRouter API key')).toBeNull();
    expect(within(await card('Groq')).queryByRole('button', { name: 'Use my own key' })).toBeNull();
  });

  it('shows a load failure', async () => {
    setup({ 'GET /api/ai/providers': apiError(500, 'internal_error', 'Something went wrong. Please try again.') });
    expect(await screen.findByText('Something went wrong. Please try again.')).toBeInTheDocument();
  });
});
