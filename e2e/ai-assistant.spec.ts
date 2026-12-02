/**
 * AI template assistant end to end (plan M4–M6, A2/A4): real browser → UI → API → PostgreSQL, with the fake
 * providers (AI_FAKE, see playwright.config.ts) and the real background worker.
 */
import type { ChildProcess } from 'node:child_process';
import { expect, test } from '@playwright/test';
import { FIXTURES, SUPPORT_TICKETS, createTemplate, shot, signUp } from './support/helpers';
import { startWorker, stopWorker } from './support/worker';

let worker: ChildProcess;
test.beforeAll(async () => {
  worker = await startWorker();
});
test.afterAll(async () => stopWorker(worker));

test.beforeEach(async ({ page }) => {
  await signUp(page);
  const ai = await page.request.get('/api/ai/providers');
  test.skip(ai.status() === 404, 'The API server was started without AI_ENABLED=true (a reused dev server?)');
});

test('A2: edit a template with the assistant: preview, apply, save as the next version', async ({ page }) => {
  const t = await createTemplate(page, SUPPORT_TICKETS);
  await page.goto(`/#/templates/${t.id}`);
  await page.getByRole('tab', { name: '✦ AI assistant' }).click();
  await expect(page.getByRole('button', { name: 'AI model' })).toContainText('gemini-3.5-flash');
  await page.getByLabel('Message the assistant').fill('Add a required priority column, remove source_url and make confidence required');
  await page.getByRole('button', { name: 'Send' }).click();

  await expect(page.getByTestId('preview-banner')).toContainText('Previewing 4 suggested changes');
  await expect(page.getByTestId('diff-row-priority')).toContainText('NEW');
  await expect(page.getByTestId('diff-row-source_url')).toContainText('REMOVED');
  await expect(page.getByRole('button', { name: 'Save as v2' })).toBeDisabled();
  await shot(page, '22-ai-suggestion-preview');

  await page.getByRole('button', { name: 'Apply 4 changes' }).click();
  await expect(page.getByRole('status')).toContainText('4 changes applied to your draft');
  await expect(page.getByLabel('Column 4 name')).toHaveValue('priority');
  await shot(page, '23-ai-suggestion-applied');
  await page.getByRole('button', { name: 'Save as v2' }).click();

  const card = page.getByTestId('template-card').filter({ hasText: 'Support tickets' });
  await expect(card).toContainText('v2');
  await expect(card).toContainText('8 columns');
  const saved = (await (await page.request.get(`/api/templates/${t.id}`)).json()).template;
  expect(saved.aiAssist).toEqual({ models: [{ provider: 'gemini', model: 'gemini-3.5-flash' }], requests: 1 });
  expect(saved.columns.map((c: { key: string }) => c.key)).toEqual(['ticket_id', 'text', 'label', 'priority', 'tags', 'confidence', 'needs_review', 'created_at']);
});

test('A4: create a template with AI from a sample CSV, then upload that CSV with it', async ({ page }) => {
  await page.getByRole('link', { name: 'Templates' }).click();
  await page.getByRole('button', { name: '✦ Create with AI' }).click();
  await page.getByLabel('What will these files contain?').fill('Monthly lead export from our CRM, one row per lead.');
  await page.getByLabel('Sample CSV').setInputFiles(`${FIXTURES}/ai/crm_leads_sample.csv`);
  await expect(page.getByTestId('sent-line')).toContainText('the 9 column headers of crm_leads_sample.csv. No rows.');
  await page.getByRole('button', { name: '✦ Suggest a template' }).click();
  await expect(page.getByTestId('suggested-template')).toContainText('Crm leads sample');
  await shot(page, '24-ai-create-template');
  await page.getByRole('button', { name: 'Open in builder →' }).click();

  await expect(page.getByLabel('Template name')).toHaveValue('Crm leads sample');
  await expect(page.getByRole('tab', { name: '✦ AI assistant' })).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByText('The new template will be marked ✦ AI-assisted')).toBeVisible();
  await page.getByRole('button', { name: 'Create template' }).click();

  const card = page.getByTestId('template-card').filter({ hasText: 'Crm leads sample' });
  await expect(card).toContainText('9 columns');
  await card.getByRole('button', { name: 'Use for upload' }).click();
  await page.getByTestId('file-input').setInputFiles(`${FIXTURES}/ai/crm_leads_sample.csv`);
  await expect(page.getByTestId('precheck')).toBeVisible();
  await expect(page.getByTestId('precheck')).toContainText('no problems found');
  await page.getByLabel('Upload name').fill('September leads');
  await page.getByRole('button', { name: 'Upload & validate →' }).click();
  await expect(page.getByTestId('upload-status')).toHaveText('Passed');
});

test('Settings: a personal key is checked, saved (never shown again) and removed; sample rows switch', async ({ page }) => {
  await page.getByRole('link', { name: 'Settings' }).click();
  const openrouter = page.getByRole('region', { name: 'OpenRouter' });
  await expect(openrouter).toContainText('Connected · workspace key'); // every provider has a fake workspace key

  await openrouter.getByRole('button', { name: 'Use my own key' }).click();
  await openrouter.getByLabel('OpenRouter API key').fill('fake-invalid');
  await openrouter.getByRole('button', { name: 'Test & save' }).click();
  await expect(openrouter.getByText('OpenRouter rejected this key. Check that you copied all of it.')).toBeVisible();

  await openrouter.getByLabel('OpenRouter API key').fill('sk-or-v1-e2e-own-key-4321');
  await openrouter.getByRole('button', { name: 'Test & save' }).click();
  await expect(openrouter.getByRole('status')).toContainText('OpenRouter accepted the key. It is saved and encrypted.');
  await expect(openrouter).toContainText('Connected · your key');
  await expect(openrouter).toContainText('••••••••4321');
  expect(await page.content()).not.toContain('sk-or-v1-e2e-own-key-4321');

  await page.getByRole('switch', { name: 'Allow sample rows' }).check();
  await expect(page.getByText('Sample rows allowed.')).toBeVisible();
  await shot(page, '25-ai-settings', { fullPage: true });

  await openrouter.getByRole('button', { name: 'Remove my key' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Remove key' }).click();
  await expect(openrouter).toContainText('Connected · workspace key');
});
