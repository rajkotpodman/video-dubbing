const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');
const ts = require('typescript');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const originalLoad = Module._load;
const extensions = {
  '.ts': require.extensions['.ts'],
  '.tsx': require.extensions['.tsx'],
};
for (const ext of Object.keys(extensions))
  require.extensions[ext] = (module, filename) => {
    module._compile(
      ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        fileName: filename,
        compilerOptions: {
          module: ts.ModuleKind.CommonJS,
          target: ts.ScriptTarget.ES2020,
          jsx: ts.JsxEmit.React,
          esModuleInterop: true,
        },
      }).outputText,
      filename,
    );
  };
Module._load = function (request, parent, isMain) {
  if (request === 'next/router')
    return {
      useRouter: () => ({
        query: { locale: 'en' },
        asPath: '/en/tasks/new',
        push() {},
      }),
    };
  if (request === 'next-i18next')
    return { useTranslation: () => ({ t: (key) => key }) };
  let resolved = request;
  if (request.startsWith('@/'))
    resolved = path.resolve(__dirname, '../renderer', request.slice(2));
  else if (/^(lib|hooks|components)\//.test(request))
    resolved = path.resolve(__dirname, '../renderer', request);
  return originalLoad.call(this, resolved, parent, isMain);
};
try {
  const {
    default: InlineConfigBar,
  } = require('../renderer/components/tasks/InlineConfigBar.tsx');
  const { TASK_TYPES } = require('../renderer/lib/taskTypes.ts');
  for (const typeDef of TASK_TYPES) {
    const html = renderToStaticMarkup(
      React.createElement(InlineConfigBar, {
        form: { setValue() {} },
        formData: {
          taskType: typeDef.taskType,
          sourceLanguage: 'en',
          targetLanguage: 'zh',
          translateProvider: '-1',
          subtitleOutputFormats: ['srt', 'txt'],
        },
        typeDef,
        systemInfo: { modelsInstalled: [], downloadingModels: [] },
        providers: [],
        asrProviders: [],
        useLocalWhisper: false,
      }),
    );
    assert.ok(
      html.includes('aria-label="subtitleOutputFormat"'),
      `${typeDef.taskType}: the shared wizard configuration exposes output formats`,
    );
    assert.ok(
      html.includes('SRT, TXT'),
      `${typeDef.taskType}: the selected formats are visible`,
    );
    // Only keep fixed-height controls in the config row: switches, summary providers, and other variable content must live in the popover,
    // otherwise enabling them squeezes the rest of the controls in the nowrap row down to a few dozen pixels.
    assert.ok(
      !html.includes('role="switch"'),
      `${typeDef.taskType}: the inline config row holds no inline switches`,
    );
    assert.equal(
      html.includes('data-testid="summary-control-trigger"'),
      Boolean(typeDef.hasTranslate),
      `${typeDef.taskType}: only translating task types expose the summary trigger`,
    );
  }
  console.log(
    'Subtitle format UI: all 3 wizard/task types expose the multi-format selector',
  );

  // "Generate summary" always has a single fixed-height status button in the config row:
  // the three states (off / needs configuration / provider name) only change the button text without expanding any inline content.
  const translateDef = TASK_TYPES.find((def) => def.hasTranslate);
  assert.ok(translateDef, 'at least one task type translates');
  const aiProvider = {
    id: 'ai-1',
    name: 'Test AI',
    type: 'unknown-ai-type',
    isAi: true,
  };
  const renderTranslate = (formData, providers = []) =>
    renderToStaticMarkup(
      React.createElement(InlineConfigBar, {
        form: { setValue() {} },
        formData: {
          taskType: translateDef.taskType,
          sourceLanguage: 'en',
          targetLanguage: 'zh',
          translateProvider: '-1',
          subtitleOutputFormats: ['srt'],
          ...formData,
        },
        typeDef: translateDef,
        systemInfo: { modelsInstalled: [], downloadingModels: [] },
        providers,
        asrProviders: [],
        useLocalWhisper: false,
      }),
    );
  const summaryTrigger = (html) =>
    html.match(
      /<button[^>]*data-testid="summary-control-trigger"[^>]*>.*?<\/button>/,
    )?.[0] ?? '';
  const summaryStates = {
    off: renderTranslate({}),
    warning: renderTranslate({ generateSummary: true }),
    ready: renderTranslate(
      { generateSummary: true, translateProvider: 'ai-1' },
      [aiProvider],
    ),
    explicit: renderTranslate(
      { generateSummary: true, summaryProvider: 'ai-1' },
      [aiProvider],
    ),
  };
  assert.ok(
    summaryTrigger(summaryStates.off).includes('configBar.summaryStateOff'),
    'summary trigger reads "off" when the summary is disabled',
  );
  assert.ok(
    summaryTrigger(summaryStates.warning).includes(
      'configBar.summaryStateWarning',
    ),
    'summary trigger warns when enabled without a usable AI service',
  );
  assert.ok(
    summaryTrigger(summaryStates.ready).includes('provider.Test AI'),
    'summary trigger shows the followed translation service',
  );
  assert.ok(
    summaryTrigger(summaryStates.explicit).includes('provider.Test AI'),
    'summary trigger shows the explicitly chosen summary service',
  );
  for (const [state, html] of Object.entries(summaryStates)) {
    assert.ok(
      !html.includes('role="switch"'),
      `summary ${state}: no inline switch`,
    );
    assert.ok(
      !html.includes('configBar.summaryProvider') &&
        !html.includes('configBar.summarySkipHint'),
      `summary ${state}: service picker and hints stay inside the popover`,
    );
  }
  console.log(
    'Summary toolbar UI: one fixed-height trigger across off / warning / on states',
  );

  // Labels and hints in the config row must not stretch or push other elements:
  // - Labels truncate on a single line (ellipsis in narrow windows so overflow no longer covers adjacent controls);
  // - The network hint for autoFree sits next to the label as ⓘ instead of full text above the control
  //   (the latter wraps into multiple lines in narrow windows and inflates the config bar height);
  // - "Go to download model" / "Go to configure translation service" CTA text truncates inside the button.
  const autoFreeProvider = {
    id: 'autoFree',
    type: 'autoFree',
    name: 'autoFree',
    isAi: false,
  };
  const toolbarHtml = {
    autoFree: renderTranslate({ translateProvider: 'autoFree' }, [
      autoFreeProvider,
    ]),
    other: renderTranslate({ translateProvider: 'ai-1' }, [aiProvider]),
    empty: renderTranslate({}),
  };
  for (const [state, html] of Object.entries(toolbarHtml)) {
    assert.ok(
      html.includes('class="truncate text-xs text-muted-foreground"'),
      `${state}: config labels truncate instead of overflowing`,
    );
    assert.ok(
      !html.includes('class="text-xs text-muted-foreground whitespace-nowrap"'),
      `${state}: no label keeps the old non-truncating nowrap style`,
    );
    assert.ok(
      !html.includes('<p class="text-[11px] text-muted-foreground">'),
      `${state}: no standalone hint paragraph above a control`,
    );
  }
  assert.ok(
    toolbarHtml.autoFree.includes('data-testid="config-item-hint"') &&
      toolbarHtml.autoFree.includes('aria-label="freeTranslationNetworkHint"'),
    'autoFree: the network hint is an info icon next to the label',
  );
  assert.ok(
    !toolbarHtml.other.includes('config-item-hint') &&
      !toolbarHtml.empty.includes('config-item-hint'),
    'other providers: no hint icon',
  );
  assert.ok(
    toolbarHtml.empty.includes(
      '<span class="truncate">goDownloadModel</span>',
    ) &&
      toolbarHtml.empty.includes(
        '<span class="truncate">goConfigureProvider</span>',
      ),
    'empty states: call-to-action text truncates inside its button',
  );
  console.log(
    'Toolbar labels: truncating labels, hint as an info icon, truncating call-to-action buttons',
  );

  // Toolbar ordered by pipeline stage: listen (speech model, video language, scenario, sentence splitting/refinement) |
  // translate (target language, translation provider, glossary, generate summary) | out (output). Each task type only shows its
  // relevant controls while keeping the relative order unchanged. The compact toolbar shares a wrappable fieldset that wraps
  // naturally when width is tight, rather than relying on a left border on the first item of each stage (which ends up in the wrong place after wrapping).
  const toolbarOrder = {
    generateAndTranslate: [
      'configBar.model',
      'configBar.sourceLanguage',
      'configBar.scenario',
      'refine.control.label',
      'configBar.targetLanguage',
      'configBar.provider',
      'configBar.glossary',
      'configBar.generateSummary',
      'configBar.output',
    ],
    generateOnly: [
      'configBar.model',
      'configBar.sourceLanguage',
      'configBar.scenario',
      'refine.control.label',
      'configBar.output',
    ],
    translateOnly: [
      'configBar.subtitleSourceLanguage',
      'configBar.targetLanguage',
      'configBar.provider',
      'configBar.glossary',
      'configBar.generateSummary',
      'configBar.output',
    ],
  };
  for (const typeDef of TASK_TYPES) {
    const html = renderToStaticMarkup(
      React.createElement(InlineConfigBar, {
        form: { setValue() {} },
        formData: {
          taskType: typeDef.taskType,
          sourceLanguage: 'en',
          targetLanguage: 'zh',
          translateProvider: '-1',
          subtitleOutputFormats: ['srt'],
        },
        typeDef,
        systemInfo: { modelsInstalled: [], downloadingModels: [] },
        providers: [],
        asrProviders: [],
        useLocalWhisper: false,
      }),
    );
    const labels = [
      ...html.matchAll(
        /<span title="([^"]+)" class="truncate text-xs text-muted-foreground">/g,
      ),
    ].map((match) => match[1]);
    assert.deepEqual(
      labels,
      toolbarOrder[typeDef.taskType],
      `${typeDef.taskType}: the toolbar runs listen → translate → out`,
    );
    assert.match(
      html,
      /<fieldset[^>]*class="[^"]*\bflex-wrap\b/,
      `${typeDef.taskType}: compact controls can wrap without clipping`,
    );
    assert.ok(
      !html.includes('title="configBar.format"') &&
        !html.includes('>configBar.format<'),
      `${typeDef.taskType}: the output control is labelled output; subtitle format is a title inside its popover`,
    );
  }
  console.log(
    'Toolbar order: listen → translate → out for all 3 task types in a wrapping compact toolbar',
  );
} finally {
  Module._load = originalLoad;
  for (const [ext, original] of Object.entries(extensions)) {
    if (original) require.extensions[ext] = original;
    else delete require.extensions[ext];
  }
}
