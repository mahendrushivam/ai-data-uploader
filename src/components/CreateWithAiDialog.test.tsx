import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { EMPTY_TEMPLATE, type TemplateChange } from '@datadesk/shared/templateChanges';
import { apiError, mockApi } from '../test/mockApi';
import { ID, aiGroups, assistResponse, session } from '../test/data';
import { peekAiHandoff } from '../lib/ai';
import { CreateWithAiDialog } from './CreateWithAiDialog';

const CSV = 'Email Address,Name,Score\nava@example.com,Ava,73\nliam@example.com,Liam,9\n';
const CREATED: TemplateChange[] = [
  { op: 'update_template', set: { name: 'CRM leads', description: 'One row per lead' } },
  { op: 'add_column', after: null, column: { key: 'email', name: 'email', type: 'email', required: true, delimiter: null, aliases: ['Email Address'], rules: [] } },
  { op: 'set_rule', key: 'email', rule: { type: 'unique', params: {}, severity: 'error' } },
  { op: 'add_column', after: null, column: { key: 'score', name: 'score', type: 'integer', required: false, delimiter: null, aliases: ['Score'], rules: [] } },
];

function setup(over: Parameters<typeof mockApi>[0] = {}, allowSampleRows = false) {
  const m = mockApi({
    'GET /api/ai/models': { body: { providers: aiGroups() } },
    'GET /api/ai/settings': { body: { settings: { defaultModel: null, allowSampleRows } } },
    'POST /api/ai/template-assist': { body: assistResponse(CREATED, EMPTY_TEMPLATE, { reply: 'A template for your CRM leads.', warnings: [{ change: null, message: 'Check the score range.' }] }) },
    'POST /api/ai/requests/:id/outcome': { status: 204 },
    ...over,
  });
  const onClose = vi.fn();
  render(<CreateWithAiDialog session={session} onClose={onClose} />);
  return { m, onClose };
}
const attach = async (csv = CSV) => {
  await userEvent.upload(screen.getByLabelText('Sample CSV'), new File([csv], 'leads.csv', { type: 'text/csv' }));
  await screen.findByTestId('sample-file');
};

describe('CreateWithAiDialog (screen 16)', () => {
  it('describes the file, reads a sample in the browser and sends only its headers', async () => {
    const { m } = setup();
    expect(await screen.findByRole('button', { name: 'AI model' })).toHaveTextContent('gemini-3.5-flash');
    await userEvent.type(screen.getByLabelText('What will these files contain?'), 'Monthly CRM export');
    await attach();
    expect(screen.getByTestId('sample-file')).toHaveTextContent('leads.csv1 KB · 3 columns · 2 rows (read in your browser)');
    expect(screen.getByTestId('sent-line')).toHaveTextContent('Sent to Gemini: your description and the 3 column headers of leads.csv. No rows.');
    expect(screen.getByLabelText(/Also send the first 20 rows/)).toBeDisabled(); // off in Settings
    expect(screen.getByRole('link', { name: 'Settings' })).toHaveAttribute('href', '#/settings/ai');

    await userEvent.click(screen.getByRole('button', { name: '✦ Suggest a template' }));
    const body = m.to('POST /api/ai/template-assist')[0].body as Record<string, unknown>;
    expect(body).toEqual({
      provider: 'gemini',
      model: 'gemini-3.5-flash',
      mode: 'create',
      draft: { name: '', description: '', hasHeaderRow: true, allowExtraColumns: true, columns: [] },
      message: 'Monthly CRM export',
      sample: { file: 'leads.csv', headers: ['Email Address', 'Name', 'Score'] },
    });

    const preview = await screen.findByTestId('suggested-template');
    expect(within(preview).getByRole('heading', { name: 'CRM leads' })).toBeInTheDocument();
    expect(within(preview).getAllByRole('row').slice(1).map((r) => r.textContent)).toEqual(['email@ Email✓Email AddressUnique', 'score123 IntegerScore–']);
    expect(within(preview).getByText('⚠ Check the score range.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '↻ Regenerate' })).toBeInTheDocument();
  });

  it('"Open in builder" hands the unsaved draft and the conversation to the builder', async () => {
    const { m } = setup();
    await userEvent.type(await screen.findByLabelText('What will these files contain?'), 'Monthly CRM export');
    await userEvent.click(screen.getByRole('button', { name: '✦ Suggest a template' }));
    await screen.findByTestId('suggested-template');
    await userEvent.click(screen.getByRole('button', { name: 'Open in builder →' }));
    expect(window.location.hash).toBe('#/templates/new');
    const h = peekAiHandoff()!;
    expect(h.draft).toMatchObject({ name: 'CRM leads', description: 'One row per lead', columns: [{ name: 'email', aliasesText: 'Email Address', rules: [{ type: 'unique' }] }, { name: 'score' }] });
    expect(h.conversation).toEqual([
      { role: 'user', text: 'Monthly CRM export' },
      { role: 'assistant', text: 'A template for your CRM leads.', by: 'Gemini · gemini-3.5-flash' },
    ]);
    expect(h.requestIds).toEqual([ID(500)]);
    expect(m.to('POST /api/ai/requests')[0].body).toEqual({ applied: 4, discarded: 0 });
  });

  it('sample rows are sent only when allowed in Settings AND ticked for this file', async () => {
    const { m } = setup({}, true);
    await attach();
    const box = screen.getByLabelText(/Also send the first 20 rows/);
    expect(box).toBeEnabled();
    await userEvent.click(box);
    expect(screen.getByTestId('sent-line')).toHaveTextContent('Also the first 2 rows.');
    await userEvent.click(screen.getByRole('button', { name: '✦ Suggest a template' }));
    await screen.findByTestId('suggested-template');
    expect((m.to('POST /api/ai/template-assist')[0].body as { sample: unknown }).sample).toEqual({
      file: 'leads.csv',
      headers: ['Email Address', 'Name', 'Score'],
      rows: [['ava@example.com', 'Ava', '73'], ['liam@example.com', 'Liam', '9']],
    });
    expect((m.to('POST /api/ai/template-assist')[0].body as { message: string }).message).toBe('Create a template for leads.csv.');
  });

  it('regenerating discards the previous suggestion; a failure is shown in the dialog', async () => {
    let n = 0;
    const { m } = setup({
      'POST /api/ai/template-assist': () => (++n === 1 ? { body: assistResponse(CREATED, EMPTY_TEMPLATE) } : apiError(502, 'ai_unavailable', "Gemini can't be reached right now. Try again in a moment.")),
    });
    await userEvent.type(await screen.findByLabelText('What will these files contain?'), 'x');
    await userEvent.click(screen.getByRole('button', { name: '✦ Suggest a template' }));
    await screen.findByTestId('suggested-template');
    await userEvent.click(screen.getByRole('button', { name: '↻ Regenerate' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Gemini can't be reached right now.");
    expect(m.to('POST /api/ai/requests')).toHaveLength(0); // the previous result stays (the retry failed)
  });

  it('refuses files it can’t use, and Remove clears the sample', async () => {
    setup();
    await userEvent.upload(await screen.findByLabelText('Sample CSV'), new File([''], 'empty.csv', { type: 'text/csv' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('That file has no header row.');
    const big = new File(['x'], 'big.csv', { type: 'text/csv' });
    Object.defineProperty(big, 'size', { value: 6 * 1024 * 1024 });
    await userEvent.upload(screen.getByLabelText('Sample CSV'), big);
    expect(await screen.findByRole('alert')).toHaveTextContent('Use a sample file of at most 5 MB.');
    await attach();
    await userEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.getByLabelText('Sample CSV')).toBeInTheDocument();
  });

  it('Cancel, the ✕ and Escape close it; with no provider connected it points to Settings', async () => {
    const { onClose } = setup({ 'GET /api/ai/models': { body: { providers: aiGroups({ gemini: { state: 'not_connected', models: [], recommended: null }, groq: { state: 'not_connected', models: [], recommended: null } }) } } });
    expect(await screen.findByRole('link', { name: 'Open AI settings' })).toHaveAttribute('href', '#/settings/ai');
    await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await userEvent.click(screen.getByRole('button', { name: 'Close' }));
    await userEvent.keyboard('{Escape}');
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(3));
    expect(screen.getByRole('button', { name: 'Open in builder →' })).toBeDisabled();
  });
});
