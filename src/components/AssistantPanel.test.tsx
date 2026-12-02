import { act, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { apiError, last, mockApi } from '../test/mockApi';
import { ID, PRIORITY_CHANGES, aiGroups, assistResponse, session, templateDetail } from '../test/data';
import { fromTemplate, type DraftTemplate } from '../lib/templateDraft';
import { AssistantPanel, type AssistantPanelProps } from './AssistantPanel';

const draft = (): DraftTemplate => fromTemplate(templateDetail());
const settings = { defaultModel: null, allowSampleRows: false };

function setup(routes: Parameters<typeof mockApi>[0] = {}, props: Partial<AssistantPanelProps> = {}) {
  const m = mockApi({
    'GET /api/ai/models': { body: { providers: aiGroups() } },
    'GET /api/ai/settings': { body: { settings } },
    'POST /api/ai/requests/:id/outcome': { status: 204 },
    ...routes,
  });
  const onPreview = vi.fn();
  const onApply = vi.fn(() => ({ applied: 3 }));
  const all: AssistantPanelProps = { session, mode: 'edit', templateId: ID(1), draft: draft(), onPreview, onApply, ...props };
  const view = render(<AssistantPanel {...all} />);
  return { m, onPreview, onApply, view, props: all };
}
const ask = async (text: string) => {
  await userEvent.type(screen.getByLabelText('Message the assistant'), text);
  await userEvent.click(screen.getByRole('button', { name: 'Send' }));
};

describe('AssistantPanel: conversation and suggestions (screens 13–15)', () => {
  it('starts with the recommended model, a welcome and suggestions that fill the message box', async () => {
    setup();
    expect(await screen.findByRole('button', { name: 'AI model' })).toHaveTextContent('Gemini · gemini-3.5-flash');
    expect(screen.getByText(/I can/)).toHaveTextContent('I can add, change or remove columns and rules in this template.');
    await userEvent.click(screen.getByRole('button', { name: 'Add a required priority column (low, medium, high)' }));
    expect(screen.getByLabelText('Message the assistant')).toHaveValue('Add a required priority column (low, medium, high)');
    expect(screen.getByText(/Sends the template definition to/)).toHaveTextContent('Sends the template definition to Gemini. No upload data.');
  });

  it('sends the request with the draft, shows the suggestion and previews it; Apply applies it and records the outcome', async () => {
    const { m, onPreview, onApply } = setup({ 'POST /api/ai/template-assist': { body: assistResponse(PRIORITY_CHANGES, undefined, { warnings: [{ change: 2, message: 'Empty confidence cells will now fail' }] }) } });
    expect(await screen.findByRole('button', { name: 'AI model' })).toHaveTextContent('Gemini · gemini-3.5-flash');
    await ask('Add a priority column and make confidence required');

    const body = m.to('POST /api/ai/template-assist')[0].body as Record<string, unknown>;
    expect(body).toMatchObject({ provider: 'gemini', model: 'gemini-3.5-flash', mode: 'edit', templateId: ID(1), message: 'Add a priority column and make confidence required', history: [] });
    expect((body.draft as { columns: { key: string }[] }).columns.map((c) => c.key)).toEqual(['ticket_id', 'label', 'confidence']);

    const card = await screen.findByTestId('suggestion');
    expect(screen.getByText('Gemini · gemini-3.5-flash · 2.1 s', { exact: false })).toBeInTheDocument();
    expect(within(card).getByText('Suggested changes · 3')).toBeInTheDocument();
    expect(within(card).getByText('✓ Passes template checks')).toBeInTheDocument();
    expect(within(card).getByText('Add column priority')).toBeInTheDocument();
    expect(within(card).getByText('⚠ Empty confidence cells will now fail')).toBeInTheDocument();
    expect(last(onPreview.mock.calls)[0]).toEqual(PRIORITY_CHANGES);

    await userEvent.click(within(card).getByRole('button', { name: 'Apply 3 changes' }));
    expect(onApply).toHaveBeenCalledWith(PRIORITY_CHANGES, ID(500));
    expect(last(onPreview.mock.calls)[0]).toBeNull();
    expect(within(card).getByText('Applied (3)')).toBeInTheDocument();
    expect(screen.getByText('· · · 3 changes applied to the draft · · ·')).toBeInTheDocument();
    expect(m.to('POST /api/ai/requests')[0]).toMatchObject({ path: `/api/ai/requests/${ID(500)}/outcome`, body: { applied: 3, discarded: 0 } });
    expect(localStorage.getItem(`datadesk.ai.model.${session.userId}`)).toBe('{"provider":"gemini","model":"gemini-3.5-flash"}');
  });

  it('unticking a new column unticks its rule, and only the ticked changes are previewed and applied', async () => {
    const { onPreview, onApply } = setup({ 'POST /api/ai/template-assist': { body: assistResponse(PRIORITY_CHANGES) } });
    await ask('x');
    await userEvent.click(await screen.findByLabelText('Include change 1: Add column priority'));
    expect(screen.getByLabelText('Include change 2: Add rule on priority')).not.toBeChecked();
    expect(last(onPreview.mock.calls)[0]).toEqual([PRIORITY_CHANGES[2]]);
    await userEvent.click(screen.getByRole('button', { name: 'Apply 1 change' }));
    expect(onApply).toHaveBeenCalledWith([PRIORITY_CHANGES[2]], ID(500));
  });

  it('Discard records that nothing was applied; a second request sends the conversation so far', async () => {
    const { m } = setup({ 'POST /api/ai/template-assist': { body: assistResponse(PRIORITY_CHANGES) } });
    await ask('First');
    await userEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(m.to('POST /api/ai/requests')[0].body).toEqual({ applied: 0, discarded: 3 });
    expect(screen.getByText('Discarded')).toBeInTheDocument();
    await ask('Second');
    await waitFor(() => expect(m.to('POST /api/ai/template-assist')).toHaveLength(2));
    expect((m.to('POST /api/ai/template-assist')[1].body as { history: unknown }).history).toEqual([
      { role: 'user', content: 'First' },
      { role: 'assistant', content: 'Here you go.' },
    ]);
  });

  it('a new message while a suggestion is pending discards it; "New chat" clears the conversation', async () => {
    const { m } = setup({ 'POST /api/ai/template-assist': { body: assistResponse(PRIORITY_CHANGES) } });
    await ask('First');
    await screen.findByTestId('suggestion');
    await ask('Something else');
    await waitFor(() => expect(m.to('POST /api/ai/requests')[0].body).toEqual({ applied: 0, discarded: 3 }));
    await waitFor(() => expect(screen.getAllByTestId('suggestion')).toHaveLength(2));
    await userEvent.click(screen.getByRole('button', { name: 'New chat' }));
    expect(screen.queryByTestId('suggestion')).toBeNull();
  });

  it('an answer with no changes is just a reply; notes and repairs are mentioned on the card', async () => {
    let n = 0;
    setup({
      'POST /api/ai/template-assist': () =>
        ++n === 1
          ? { body: assistResponse([], undefined, { reply: 'I can only change this template.' }) }
          : { body: assistResponse(PRIORITY_CHANGES, undefined, { repaired: true, notes: ['Moved a max_length rule out of the column change into its own rule change.'] }) },
    });
    await ask('Delete my uploads');
    expect(await screen.findByText('I can only change this template.')).toBeInTheDocument();
    expect(screen.queryByTestId('suggestion')).toBeNull();
    await ask('Add priority');
    expect(await screen.findByText('↻ The first answer failed a check and was corrected automatically.')).toBeInTheDocument();
    expect(screen.getByText('Adjusted: Moved a max_length rule out of the column change into its own rule change.')).toBeInTheDocument();
  });

  it('large removals need REMOVE typed before Apply (screen 17g)', async () => {
    const removeAll = templateDetail().columns.map((c) => ({ op: 'remove_column' as const, key: c.key }));
    const { onApply } = setup({ 'POST /api/ai/template-assist': { body: assistResponse(removeAll, undefined, { confirm: 'This suggestion removes 3 of 3 columns.' }) } });
    await ask('Remove everything');
    const apply = await screen.findByRole('button', { name: 'Apply 3 changes' });
    expect(screen.getByText('This suggestion removes 3 of 3 columns.')).toBeInTheDocument();
    expect(apply).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Type REMOVE to confirm'), 'remove');
    expect(apply).toBeEnabled();
    await userEvent.click(apply);
    expect(onApply).toHaveBeenCalled();
  });

  it('a suggestion that no longer fits the edited draft says which changes would be skipped (screen 17h)', async () => {
    const { view, props } = setup({ 'POST /api/ai/template-assist': { body: assistResponse(PRIORITY_CHANGES) } });
    await ask('x');
    await screen.findByTestId('suggestion');
    const edited = draft();
    edited.columns = edited.columns.filter((c) => c.name !== 'confidence'); // the user removed confidence meanwhile
    view.rerender(<AssistantPanel {...props} draft={edited} />);
    expect(screen.getByRole('alert')).toHaveTextContent('You edited the template after this suggestion. 1 of 3 changes no longer applies.');
    expect(screen.getByText('No longer applies: There is no column "confidence".')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply the other 2' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Ask again' })).toBeInTheDocument();
  });

  it('switching model mid-conversation is noted; "Make this my default" saves the setting', async () => {
    const { m } = setup({ 'PUT /api/ai/settings': (c) => ({ body: { settings: c.body } }), 'POST /api/ai/template-assist': { body: assistResponse([]) } });
    await ask('Hello');
    await screen.findByText('Here you go.');
    await userEvent.click(screen.getByRole('button', { name: 'AI model' }));
    await userEvent.click(screen.getByLabelText('Make this my default'));
    await userEvent.click(screen.getByRole('option', { name: /llama-3.3-70b-versatile/ }));
    expect(screen.getByText('· · · Switched to Groq · llama-3.3-70b-versatile · · ·')).toBeInTheDocument();
    expect(m.to('PUT /api/ai/settings')[0].body).toEqual({ allowSampleRows: false, defaultModel: { provider: 'groq', model: 'llama-3.3-70b-versatile' } });
    expect(screen.getByText(/Sends the template definition to/)).toHaveTextContent('Groq');
  });

  it('remembers the last model used, and otherwise starts with the user’s default', async () => {
    localStorage.setItem(`datadesk.ai.model.${session.userId}`, JSON.stringify({ provider: 'groq', model: 'llama-3.3-70b-versatile' }));
    setup();
    expect(await screen.findByRole('button', { name: 'AI model' })).toHaveTextContent('Groq · llama-3.3-70b-versatile');
  });

  it('starts from a conversation begun in "Create with AI"', async () => {
    setup({}, { mode: 'create', templateId: undefined, initialConversation: [{ role: 'user', text: 'CRM leads' }, { role: 'assistant', text: 'Here is a template.', by: 'Groq · llama-3.3-70b-versatile' }] });
    expect(screen.getByText('CRM leads')).toHaveClass('msg-user');
    expect(screen.getByText('Groq · llama-3.3-70b-versatile', { exact: false })).toBeInTheDocument();
  });
});

describe('AssistantPanel: states (screen 17)', () => {
  it('no provider connected: points to Settings', async () => {
    setup({ 'GET /api/ai/models': { body: { providers: aiGroups({ gemini: { state: 'not_connected', models: [], recommended: null }, groq: { state: 'not_connected', models: [], recommended: null } }) } } });
    const empty = await screen.findByTestId('assistant-empty');
    expect(empty).toHaveTextContent('The assistant needs an AI provider');
    expect(within(empty).getByRole('link', { name: 'Open AI settings' })).toHaveAttribute('href', '#/settings/ai');
  });

  it('working: shows who is drafting, and Cancel stops it', async () => {
    setup({ 'POST /api/ai/template-assist': () => new Promise(() => {}) });
    await ask('Slow one');
    const busy = await screen.findByTestId('assistant-busy');
    expect(busy).toHaveTextContent('Gemini is drafting changes… 0 s');
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    await userEvent.click(within(busy).getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByText('· · · Cancelled. · · ·')).toBeInTheDocument();
    expect(screen.queryByTestId('assistant-busy')).toBeNull();
  });

  it('rate limited by the provider: retry after the wait, or switch to another connected provider (17c)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let n = 0;
    const { m } = setup({
      'POST /api/ai/template-assist': () =>
        ++n === 1 ? { status: 429, body: { error: { code: 'ai_rate_limit', message: 'Gemini is limiting requests on this key. Try again in 2 s.', details: { retryAfterS: 2 } } } } : { body: assistResponse([]) },
    });
    await ask('Hi');
    const err = await screen.findByTestId('assistant-error');
    expect(within(err).getByRole('alert')).toHaveClass('warn');
    expect(within(err).getByRole('button', { name: 'Retry in 2 s' })).toBeDisabled();
    expect(within(err).getByRole('button', { name: 'Use Groq · llama-3.3-70b-versatile' })).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTime(2500));
    await userEvent.click(within(err).getByRole('button', { name: 'Try again' }));
    await screen.findByText('Here you go.');
    expect(m.to('POST /api/ai/template-assist').map((c) => (c.body as { message: string }).message)).toEqual(['Hi', 'Hi']);
    expect(screen.getAllByText('Hi')).toHaveLength(1); // a retry doesn't repeat the message bubble
    await userEvent.click(within(err).getByRole('button', { name: 'Use Groq · llama-3.3-70b-versatile' }));
    expect(screen.getByRole('button', { name: 'AI model' })).toHaveTextContent('Groq');
  });

  it('a rejected key links to Settings (17d); an unusable answer offers another try (17e); our own limit has no retry', async () => {
    let n = 0;
    const errors = [
      apiError(502, 'ai_auth', 'Gemini rejected the API key. It may have been revoked or mistyped.'),
      apiError(422, 'ai_invalid_output', "The model's answer didn't fit the template format, even after one automatic retry. Nothing was changed."),
      apiError(429, 'ai_request_limit', "You've used the assistant 60 times in the last 30 minutes. Try again in 12 minutes."),
    ];
    setup({ 'POST /api/ai/template-assist': () => errors[n++] });
    await ask('One');
    const auth = (await screen.findAllByTestId('assistant-error'))[0];
    expect(within(auth).getByRole('link', { name: 'Update key in Settings' })).toHaveAttribute('href', '#/settings/ai');
    await ask('Two');
    await waitFor(() => expect(screen.getAllByTestId('assistant-error')).toHaveLength(2));
    const invalid = screen.getAllByTestId('assistant-error')[1];
    expect(invalid).toHaveTextContent('You can choose another model above.');
    expect(within(invalid).getByRole('button', { name: 'Try again' })).toBeEnabled();
    await ask('Three');
    await waitFor(() => expect(screen.getAllByTestId('assistant-error')).toHaveLength(3));
    const limit = screen.getAllByTestId('assistant-error')[2];
    expect(within(limit).queryByRole('button')).toBeNull();
    expect(within(limit).getByRole('alert')).toHaveClass('warn');
  });

  it('a failure to load the models is shown', async () => {
    setup({ 'GET /api/ai/models': apiError(500, 'internal_error', 'Something went wrong. Please try again.') });
    expect(await screen.findByText('Something went wrong. Please try again.')).toBeInTheDocument();
  });

  it('Enter sends, Shift+Enter adds a line; an empty message is not sent', async () => {
    const { m } = setup({ 'POST /api/ai/template-assist': { body: assistResponse([]) } });
    expect(await screen.findByRole('button', { name: 'AI model' })).toHaveTextContent('gemini-3.5-flash');
    const box = screen.getByLabelText('Message the assistant');
    await userEvent.type(box, '   {Enter}');
    expect(m.to('POST /api/ai/template-assist')).toHaveLength(0);
    await userEvent.type(box, 'line one{Shift>}{Enter}{/Shift}line two{Enter}');
    await waitFor(() => expect(m.to('POST /api/ai/template-assist')).toHaveLength(1));
    expect((m.to('POST /api/ai/template-assist')[0].body as { message: string }).message).toBe('line one\nline two');
  });
});

describe('AssistantPanel: effects (bug found in the real-key test run)', () => {
  it('scrolls the newest message into view without returning anything from an effect, whatever scrollIntoView returns', async () => {
    // Some browsers/polyfills return a value from scrollIntoView; an expression-bodied effect would hand it to React
    // as a "cleanup", which React reports as an error.
    const scroll = vi.fn(() => Promise.resolve());
    Element.prototype.scrollIntoView = scroll as unknown as Element['scrollIntoView'];
    const errors = vi.spyOn(console, 'error');
    const onPreview = vi.fn(() => 'not a cleanup function');
    setup({ 'POST /api/ai/template-assist': { body: assistResponse(PRIORITY_CHANGES) } }, { onPreview: onPreview as unknown as AssistantPanelProps['onPreview'] });
    await ask('Add a priority column');
    await screen.findByTestId('suggestion');
    await userEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(scroll).toHaveBeenCalledWith({ block: 'nearest' });
    expect(onPreview).toHaveBeenCalled();
    expect(errors.mock.calls.flat().join(' ')).not.toMatch(/effect function must not return anything/i);
    delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
  });
});

describe('AssistantPanel: model text is data, never markup (security review, M7)', () => {
  it('HTML in a reply, a note or a warning is shown as text', async () => {
    const evil = '<img src=x onerror="window.__pwned=1"><b>bold</b>';
    setup({
      'POST /api/ai/template-assist': {
        body: assistResponse(PRIORITY_CHANGES, undefined, { reply: evil, notes: [evil], warnings: [{ change: 0, message: evil }] }),
      },
    });
    await ask('x');
    await screen.findByTestId('suggestion');
    expect(document.querySelector('img')).toBeNull();
    expect(document.querySelector('.assistant b')).toBeNull();
    expect(screen.getAllByText(evil, { exact: false }).length).toBeGreaterThanOrEqual(1);
    expect((window as { __pwned?: number }).__pwned).toBeUndefined();
  });
});
