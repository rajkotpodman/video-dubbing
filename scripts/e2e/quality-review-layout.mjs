import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { _electron, expect } from '@playwright/test';
import { waitForAppPage } from './app-page.mjs';

const require = createRequire(import.meta.url);
const output = await fs.mkdtemp(
  path.join(os.tmpdir(), 'smartsub-review-layout-'),
);
const source = path.join(output, 'design-lesson.en.srt');
const target = path.join(output, 'design-lesson.zh.srt');
const sidecar = path.join(output, 'design-lesson.json');
const media = path.join(output, 'design-lesson.mp4');
const stamp = (seconds) =>
  `00:${String(Math.floor(seconds / 60)).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')},000`;
const cues = Array.from({ length: 24 }, (_, index) => ({
  id: String(index + 1),
  startMs: (index * 6 + 1) * 1000,
  endMs: (index * 6 + 3) * 1000,
  source: `Line ${index + 1}. The silhouette of your character should remain clear and readable, even when the entire shape is filled with black.`,
  target: "The character's silhouette should be clear and legible, even if the entire shape is filled with black.",
}));
await fs.writeFile(
  source,
  cues
    .map(
      (c) =>
        `${c.id}\n${stamp(c.startMs / 1000)} --> ${stamp(c.endMs / 1000)}\n${c.source}\n`,
    )
    .join('\n'),
);
await fs.writeFile(
  target,
  cues
    .map(
      (c) =>
        `${c.id}\n${stamp(c.startMs / 1000)} --> ${stamp(c.endMs / 1000)}\n${c.target}\n`,
    )
    .join('\n'),
);
await fs.writeFile(
  sidecar,
  JSON.stringify({
    version: 2,
    meta: {
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      sourceFile: source,
      sourceLanguage: 'en',
      targetLanguage: 'zh',
    },
    speakers: [],
    cues,
    missedSpeechWarnings: [
      {
        id: 'missing',
        startMs: 3000,
        endMs: 6000,
        level: 'high',
        signals: ['speechReview'],
        cueIds: [],
        suggestedText: '',
      },
    ],
  }),
);
assert.equal(
  spawnSync(
    require('ffmpeg-static'),
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x34465b:s=640x360:r=1:d=150',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=300:duration=150',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      media,
    ],
    { stdio: 'ignore' },
  ).status,
  0,
);
let app, page;
const errors = [];
try {
  app = await _electron.launch({
    args: ['.', '8888', `--user-data-dir=${path.join(output, 'profile')}`],
    env: { ...process.env, NODE_ENV: 'production' },
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(15000);
  await waitForAppPage(page);
  page.on('pageerror', (error) => errors.push(String(error)));
  await app.evaluate(({ BrowserWindow, dialog }) => {
    BrowserWindow.getAllWindows().forEach((w) => w.webContents.closeDevTools());
    dialog.showMessageBoxSync = () => 0;
  });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: 'skip', exact: true }).click();
  await page.evaluate(
    async ({ source, target, media, sidecar }) => {
      const task = await window.ipc.invoke('createProofreadTask', {
        name: 'Design lesson review',
        items: [
          {
            sourceSubtitlePath: source,
            targetSubtitlePath: target,
            videoPath: media,
            proofreadDataFile: sidecar,
            sourceLanguage: 'en',
            targetLanguage: 'zh',
          },
        ],
      });
      if (!task.success) throw new Error(JSON.stringify(task));
      await window.next.router.push(`/zh/proofread/?workItem=${task.data.id}`);
    },
    { source, target, media, sidecar },
  );
  await page.getByRole('button', { name: 'Proofreading', exact: true }).click();
  const toolbar = page.locator('[data-edit-toolbar]');
  await expect(toolbar.locator('[data-ai-toolbar]')).toHaveCount(1);
  for (const width of [1440, 1024]) {
    await page.setViewportSize({ width, height: 1000 });
    const bounds = await toolbar.boundingBox();
    assert.ok(
      bounds.height <= 52,
      `${width}: toolbar occupies one row (${bounds.height}px)`,
    );
    await expect(
      toolbar.getByRole('button', { name: 'AI Assistant', exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: path.join(output, `toolbar-${width}-dark.png`),
    });
  }
  await toolbar.getByRole('button', { name: 'AI Assistant', exact: true }).click();
  await expect(page.locator('[data-ai-actions]')).toContainText(
    'All subtitles · 24 Article',
  );
  await expect(page.locator('[data-ai-actions]')).toContainText('Accept after confirmation');
  await page.screenshot({
    path: path.join(output, 'toolbar-ai-menu.png'),
    animations: 'disabled',
  });
  await page.getByRole('button', { name: 'AI settings', exact: true }).click();
  await expect(
    page.getByRole('textbox', { name: 'Prompt word content', exact: true }),
  ).toHaveCount(0);
  await expect(page.locator('[data-ai-settings]')).toContainText('Share this service');
  await page.screenshot({
    path: path.join(output, 'ai-settings-basic.png'),
    animations: 'disabled',
  });
  await page
    .getByRole('button', { name: 'Advanced settings (Optional)', exact: true })
    .click();
  await expect(
    page.getByRole('textbox', { name: 'Prompt word content', exact: true }),
  ).toBeVisible();
  await page
    .getByRole('combobox', { name: 'Prompt word template to edit', exact: true })
    .selectOption('sourceContent:batch:shorten');
  await expect(
    page.getByRole('textbox', { name: 'Prompt word content', exact: true }),
  ).toContainText('Use fewer characters');
  await page.screenshot({
    path: path.join(output, 'ai-settings-advanced.png'),
    animations: 'disabled',
  });
  await page.getByRole('button', { name: 'Return AI Operation', exact: true }).click();
  await expect(page.locator('[data-ai-actions]')).toBeVisible();
  await page.keyboard.press('Escape');
  await toolbar.getByRole('button', { name: 'view', exact: true }).click();
  await page.getByRole('button', { name: 'Collapse panel', exact: true }).click();
  await expect(page.locator('video')).toHaveCount(0);
  await page.getByRole('button', { name: 'Expand panel', exact: true }).click();
  await expect(page.locator('video')).toBeVisible();
  await page.getByRole('button', { name: 'Expand all', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Collapse all', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Big', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Big', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await page.screenshot({
    path: path.join(output, 'toolbar-view-menu.png'),
    animations: 'disabled',
  });
  await page.getByRole('button', { name: 'in', exact: true }).click();
  await page.getByRole('button', { name: 'Collapse all', exact: true }).click();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.getByRole('button', { name: 'Toggle theme', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/light/);
  await page.screenshot({
    path: path.join(output, 'toolbar-wide-light.png'),
    animations: 'disabled',
  });
  await page.getByRole('button', { name: 'Toggle theme', exact: true }).click();
  await page.getByRole('tab', { name: /Recommended to check/ }).click();
  await expect(
    toolbar.getByRole('button', { name: 'AI settings', exact: true }),
  ).toBeVisible();
  const panel = page.locator('[data-quality-panel]');
  const list = page.getByLabel('Question list', { exact: true });
  const detail = page.locator('[data-quality-detail]');
  const content = page.locator('[data-quality-content]');
  await expect(list).toBeVisible();
  await expect(page.locator('#subtitle-src-0')).toBeVisible();
  const listBounds = await list.boundingBox();
  const contentBounds = await content.boundingBox();
  assert.ok(listBounds.height > 350, `navigation height ${listBounds.height}`);
  assert.ok(
    listBounds.x + listBounds.width <= contentBounds.x + 1,
    'list sits beside the editor',
  );
  await page.screenshot({ path: path.join(output, 'review-wide-dark.png') });
  await page.getByRole('button', { name: 'Toggle theme', exact: true }).click();
  await expect(page.locator('html')).toHaveClass(/light/);
  await expect(panel.getByText('Checking…', { exact: true })).toHaveCount(0);
  await page.screenshot({ path: path.join(output, 'review-wide-light.png') });
  await page.getByLabel('Question type', { exact: true }).selectOption('speech');
  const gapContext = page.locator('[data-quality-gap-context]');
  await expect(gapContext).toBeVisible();
  await expect(
    gapContext.locator('[data-quality-context-side=before]'),
  ).toContainText('Line 1.');
  await expect(
    gapContext.locator('[data-quality-context-side=after]'),
  ).toContainText('Line 2.');
  await expect(gapContext).toContainText('character silhouette');
  await expect(gapContext.locator('[data-quality-gap-marker]')).toContainText(
    '00:00:03.000 – 00:00:06.000',
  );
  await gapContext
    .getByRole('button', { name: 'Audition context', exact: true })
    .click();
  const video = page.locator('video');
  await expect
    .poll(() => video.evaluate((el) => el.currentTime), { timeout: 12000 })
    .toBeGreaterThan(7);
  await expect.poll(() => video.evaluate((el) => el.paused)).toBe(true);
  const contextEnd = await video.evaluate((el) => el.currentTime);
  assert.ok(
    contextEnd >= 10 && contextEnd < 10.5,
    `context playback end ${contextEnd}`,
  );
  await gapContext
    .getByRole('button', { name: 'See more context', exact: true })
    .click();
  await expect(gapContext).toContainText('Line 3.');
  await gapContext
    .getByRole('button', { name: 'Just read one sentence before and after', exact: true })
    .click();
  await gapContext.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, 'speech-context-wide.png') });
  await page.getByRole('button', { name: 'Add a subtitle', exact: true }).click();
  const original = page.getByRole('textbox', { name: 'Supplement the original text', exact: true });
  await expect(original).toBeFocused();
  await expect(page.getByLabel('start time', { exact: true })).toHaveValue(
    '00:00:03.000',
  );
  await expect(page.getByLabel('end time', { exact: true })).toHaveValue(
    '00:00:06.000',
  );
  await expect(gapContext).toBeAttached();
  await original.fill('Look at the negative space.');
  await page.getByRole('button', { name: 'Compare context', exact: true }).click();
  await expect(gapContext).toBeInViewport();
  await expect(original).toHaveValue('Look at the negative space.');
  await page
    .getByRole('textbox', { name: 'Supplementary translation (Optional)', exact: true })
    .fill('Pay attention to negative space.');
  await page
    .getByRole('button', { name: 'Insert subtitles', exact: true })
    .scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, 'insert-wide-light.png') });
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(list).not.toBeVisible();
  await expect(original).toHaveValue('Look at the negative space.');
  await gapContext.scrollIntoViewIfNeeded();
  await page.screenshot({ path: path.join(output, 'speech-context-1024.png') });
  const add = page.getByRole('button', { name: 'Insert subtitles', exact: true });
  await add.scrollIntoViewIfNeeded();
  const addBounds = await add.boundingBox();
  const scrollBounds = await content.boundingBox();
  assert.ok(
    addBounds.y >= scrollBounds.y &&
      addBounds.y + addBounds.height <=
        scrollBounds.y + scrollBounds.height + 1,
    'insert action is reachable inside the detail scroll area',
  );
  assert.equal(
    await panel.evaluate((el) => el.scrollHeight > el.clientHeight + 1),
    false,
    'panel itself does not add another scrollbar',
  );
  assert.equal(
    await detail.evaluate((el) => el.scrollHeight > el.clientHeight + 1),
    false,
    'form is not clipped in a nested scroll area',
  );
  assert.equal(
    await page.evaluate(
      () => document.documentElement.scrollWidth > innerWidth,
    ),
    false,
  );
  await page.screenshot({ path: path.join(output, 'insert-1024-light.png') });
  await page.getByRole('button', { name: /Question list/ }).click();
  await expect(list).toBeVisible();
  await page.getByLabel('Question type', { exact: true }).selectOption('all');
  assert.ok(
    (await list.boundingBox()).height > 200,
    'narrow navigation has usable height',
  );
  await page.screenshot({ path: path.join(output, 'list-1024-light.png') });
  await page.getByLabel('Question type', { exact: true }).selectOption('speech');
  await page.getByRole('button', { name: 'Return to current question', exact: true }).click();
  await expect(original).toHaveValue('Look at the negative space.');
  await page.getByLabel('start time', { exact: true }).fill('00:60:03.000');
  await add.click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Please enter a valid timecode' }),
  ).toBeVisible();
  await expect(page.getByLabel('start time', { exact: true })).toHaveAttribute(
    'aria-invalid',
    'true',
  );
  await expect(original).toHaveValue('Look at the negative space.');
  await page.getByLabel('start time', { exact: true }).fill('00:00:01.000');
  await add.click();
  await expect(
    page.getByRole('alert').filter({ hasText: 'Please enter text and valid period' }),
  ).toBeVisible();
  await expect(original).toHaveValue('Look at the negative space.');
  await page.getByLabel('start time', { exact: true }).fill('00:00:03.000');
  await add.click();
  await expect(page.locator('#subtitle-src-1')).toHaveValue(
    'Look at the negative space.',
  );
  await expect(
    detail.getByRole('button', { name: 'Restore to be checked', exact: true }),
  ).toBeVisible();

  await expect(
    detail.getByRole('button', { name: 'Flag fixed', exact: true }),
  ).toHaveCount(0);
  await expect(panel.getByText('Checking…', { exact: true })).toHaveCount(0);
  await expect(
    detail.getByRole('button', { name: 'Restore to be checked', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: /Cancel/ }).first().click();
  await expect(page.locator('#subtitle-src-1')).toHaveCount(0);
  await expect(
    detail.getByRole('button', { name: 'Confirmed', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: /Redo/ }).first().click();
  await expect(page.locator('#subtitle-src-1')).toHaveValue(
    'Look at the negative space.',
  );
  await expect(panel.getByText('Checking…', { exact: true })).toHaveCount(0);
  await expect(
    detail.getByRole('button', { name: 'Restore to be checked', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Help', exact: true }).click();
  await expect(page.getByRole('dialog')).toContainText('Tips are not necessarily errors');
  assert.deepEqual(errors, []);
  console.log(
    JSON.stringify({
      output,
      checks: [
        'single toolbar at 1024/1440, AI scopes/settings and view controls',
        'wide navigation',
        'narrow navigation',
        'bilingual insertion',
        'gap context and surrounding playback',
        'single detail scroll',
        'draft retention',
        'atomic undo/redo',
        'help',
        'light/dark',
      ],
      errors,
    }),
  );
} catch (error) {
  await page
    ?.screenshot({ path: path.join(output, 'failure.png') })
    .catch(() => {});
  console.error(output);
  throw error;
} finally {
  await app?.close();
}
