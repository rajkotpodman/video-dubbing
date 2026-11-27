import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { _electron, expect } from '@playwright/test';

const evidence = await fs.mkdtemp(
  path.join(os.tmpdir(), 'smartsub-parameter-e2e-'),
);
const profile = path.join(evidence, 'profile');
let app;
let page;
let locked;
try {
  app = await _electron.launch({
    args: [
      '.',
      process.env.VIDEO_DUBBING_RENDERER_PORT || '8888',
      `--user-data-dir=${profile}`,
    ],
    env: { ...process.env, NODE_ENV: 'development' },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  await page.waitForURL(/^http:\/\/localhost:\d+/);
  await app.evaluate(({ BrowserWindow, dialog }) => {
    BrowserWindow.getAllWindows().forEach((window) => {
      window.webContents.closeDevTools();
      window.setSize(1024, 700);
    });
    dialog.showMessageBoxSync = () => 0;
  });
  await page.getByRole('button', { name: 'skip', exact: true }).click();
  await page.evaluate(async () => {
    window.ipc.send('setTranslationProviders', [
      {
        id: 'openai',
        type: 'openai',
        name: 'Parameter test',
        isAi: true,
        apiKey: '',
        apiUrl: 'http://127.0.0.1:9',
        modelName: 'test',
      },
    ]);
    await window.ipc.invoke('getTranslationProviders');
    const result = await window.ipc.invoke('config-manager:save', 'openai', {
      headerParameters: {},
      bodyParameters: { temperature: 0.7 },
      configVersion: '1.2.0',
      lastModified: 1,
    });
    if (result?.success !== true)
      throw new Error(result?.error || 'seed failed');
    await window.next.router.push('/zh/translation/');
  });
  await page.getByText('Parameter test', { exact: true }).first().click();
  await page.getByRole('button', { name: 'Configuration parameters', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: /Custom parameter configuration/ });
  await dialog.getByRole('tab', { name: /Request body/ }).click();
  const input = dialog
    .getByRole('row')
    .filter({ has: page.getByText('temperature', { exact: true }) })
    .getByRole('textbox');
  await expect(input).toHaveValue('0.7');
  for (const directory of [profile, `${profile}-dev`]) {
    const candidate = path.join(directory, 'parameter-configs');
    if (
      await fs
        .stat(path.join(candidate, 'configurations.json'))
        .catch(() => false)
    )
      locked = candidate;
  }
  assert.ok(locked);
  const file = path.join(locked, 'configurations.json');
  const original = await fs.readFile(file, 'utf8');
  await fs.chmod(locked, 0o555);
  await input.fill('0.2');
  await input.press('Tab');
  await expect(dialog.getByRole('alert')).toContainText('Not saved yet');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole('alert')).toContainText('Not saved yet');
  assert.equal(await fs.readFile(file, 'utf8'), original);
  assert.equal(
    (
      await page.evaluate(() =>
        window.ipc.invoke('config-manager:get', 'openai'),
      )
    ).bodyParameters.temperature,
    0.7,
  );
  await page.screenshot({ path: path.join(evidence, 'save-failed.png') });
  await fs.chmod(locked, 0o755);
  await dialog.getByRole('button', { name: 'Try again', exact: true }).click();
  await expect(dialog.getByText('saved', { exact: true })).toBeVisible();
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await page.getByRole('button', { name: 'Configuration parameters', exact: true }).click();
  await dialog.getByRole('tab', { name: /Request body/ }).click();
  await expect(input).toHaveValue('0.2');
  await input.fill('0.4');
  await dialog.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(dialog).not.toBeVisible();
  assert.equal(
    JSON.parse(await fs.readFile(file, 'utf8')).openai.config.bodyParameters
      .temperature,
    0.4,
  );
  await page.reload();
  await page.getByRole('button', { name: 'Configuration parameters', exact: true }).click();
  await dialog.getByRole('tab', { name: /Request body/ }).click();
  await expect(input).toHaveValue('0.4');
  await input.fill('0.5');
  await input.press('Escape');
  await expect(dialog).not.toBeVisible();
  assert.equal(
    JSON.parse(await fs.readFile(file, 'utf8')).openai.config.bodyParameters
      .temperature,
    0.5,
  );
  await page.getByRole('button', { name: 'Configuration parameters', exact: true }).click();
  await dialog.getByRole('tab', { name: /Request body/ }).click();
  const body = dialog.getByRole('tabpanel');
  await body.locator('input[data-draft-field="key"]').fill('max_tokens');
  await body.locator('input[data-draft-field="key"]').press('Escape');
  await expect(dialog).toBeVisible();
  await expect(
    dialog.getByText('Please enter parameter values before saving.', { exact: true }),
  ).toBeVisible();
  await dialog.getByRole('tab', { name: /Request header/ }).click();
  await dialog.getByRole('tab', { name: /Request body/ }).click();
  await expect(body.locator('input[data-draft-field="key"]')).toHaveValue(
    'max_tokens',
  );
  await body.locator('input[data-draft-field="value"]').fill('500');
  await body.locator('input[data-draft-field="value"]').press('Escape');
  await expect(dialog).not.toBeVisible();
  assert.equal(
    JSON.parse(await fs.readFile(file, 'utf8')).openai.config.bodyParameters
      .max_tokens,
    500,
  );
  await page.getByRole('button', { name: 'Configuration parameters', exact: true }).click();
  await dialog.getByRole('tab', { name: /Request body/ }).click();
  await fs.chmod(locked, 0o555);
  await input.fill('0.6');
  await page.evaluate(async () => {
    try {
      await window.next.router.push('/zh/home/');
    } catch {}
  });
  const guard = page.getByRole('alertdialog');
  await expect(guard).toBeVisible();
  await guard.getByRole('button', { name: /save.*leave/ }).click();
  await expect(guard).toBeVisible();
  await expect(page).toHaveURL(/translation/);
  await fs.chmod(locked, 0o755);
  await guard.getByRole('button', { name: /save.*leave/ }).click();
  await expect(page).toHaveURL(/home/);
  assert.equal(
    JSON.parse(await fs.readFile(file, 'utf8')).openai.config.bodyParameters
      .temperature,
    0.6,
  );
  await page.evaluate(() => window.next.router.push('/zh/translation/'));
  await page.getByRole('button', { name: 'Configuration parameters', exact: true }).click();
  await dialog.getByRole('tab', { name: /Request body/ }).click();
  await page.screenshot({ path: path.join(evidence, 'saved-reloaded.png') });
  console.log(`Parameter UI persistence passed: ${evidence}`);
} catch (error) {
  if (page)
    await page
      .screenshot({ path: path.join(evidence, 'failure.png') })
      .catch(() => {});
  console.error(`Evidence: ${evidence}`);
  throw error;
} finally {
  if (locked) await fs.chmod(locked, 0o755).catch(() => {});
  if (app) await app.close();
}
