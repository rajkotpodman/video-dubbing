/// <reference path="./test-globals.d.ts" />

import axios from 'axios';
import {
  buildQwenMtRequestBody,
  resolveQwenMtApiUrl,
  resolveQwenMtLanguage,
} from '../main/service/qwenMt';
import qwenMtTranslator from '../main/service/qwenMt';
import type { ResolvedGlossaryEntry } from '../types/glossary';

let passed = 0;
let failed = 0;

function eq(actual: unknown, expected: unknown, name: string): void {
  const actualJson = JSON.stringify(actual);
  const expectedJson = JSON.stringify(expected);
  if (actualJson === expectedJson) {
    passed++;
  } else {
    failed++;
    console.error(
      `✗ ${name}\n    expected: ${expectedJson}\n    actual:   ${actualJson}`,
    );
  }
}

function glossaryEntry(source: string, target: string): ResolvedGlossaryEntry {
  return {
    id: source,
    source,
    target,
    createdAt: 0,
    updatedAt: 0,
    glossaryId: 'test',
    glossaryName: 'Test vocabulary',
    glossaryOrder: 0,
    entryOrder: 0,
  };
}

async function run(): Promise<void> {
  eq(
    resolveQwenMtApiUrl('https://dashscope.aliyuncs.com/compatible-mode/v1/'),
    'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions',
    'API Address completion chat/completions',
  );
  eq(
    resolveQwenMtApiUrl('https://example.com/v1/chat/completions'),
    'https://example.com/v1/chat/completions',
    'complete API Addresses are not spliced repeatedly',
  );
  eq(resolveQwenMtLanguage('zh', true), 'Chinese', 'Simplified Chinese mapping');
  eq(
    resolveQwenMtLanguage('zh-Hant', false),
    'Traditional Chinese',
    'Traditional Chinese mapping',
  );
  eq(resolveQwenMtLanguage('no', false), 'Norwegian Bokmål', 'norwegian map');
  eq(resolveQwenMtLanguage('auto', true), 'auto', 'Source language support automatic detection');
  eq(resolveQwenMtLanguage('auto', false), null, 'Target language does not accept auto-detection');
  eq(resolveQwenMtLanguage('mn', false), null, 'Unsupported Mongolian language rejected');

  eq(
    buildQwenMtRequestBody('hello', 'qwen-mt-flash', 'Chinese', 'English', [
      { source: 'Wonderful curtain', target: 'SmartSub' },
    ]),
    {
      model: 'qwen-mt-flash',
      messages: [{ role: 'user', content: 'hello' }],
      translation_options: {
        source_lang: 'Chinese',
        target_lang: 'English',
        terms: [{ source: 'Wonderful curtain', target: 'SmartSub' }],
      },
    },
    'The request body contains only a single user Messages and translation_options',
  );

  const originalPost = axios.post;
  const calls: Array<{ url: string; body: any; config: any }> = [];
  (axios as any).post = async (url: string, body: any, config: any) => {
    calls.push({ url, body, config });
    return {
      data: {
        choices: [
          {
            message: {
              role: 'assistant',
              content: `translation: ${body.messages[0].content}`,
            },
          },
        ],
      },
    };
  };

  try {
    const result = await qwenMtTranslator(
      ['Welcome to Miaomu', 'Normal subtitles'],
      {
        apiKey: 'test-key',
        apiUrl: 'https://example.com/v1',
        modelName: 'qwen-mt-plus',
      },
      'zh',
      'en',
      {
        glossaryEntries: [
          glossaryEntry('Wonderful curtain', 'SmartSub'),
          glossaryEntry('miss', 'unused'),
        ],
      },
    );

    eq(result, ['translation: Welcome to Miaomu', 'translation: Normal subtitles'], 'Keep array result order');
    eq(calls.length, 2, 'Each subtitle initiates a request');
    eq(
      calls[0].body.messages,
      [{ role: 'user', content: 'Welcome to Miaomu' }],
      'There is only one request user news',
    );
    eq(
      calls[0].body.translation_options,
      {
        source_lang: 'Chinese',
        target_lang: 'English',
        terms: [{ source: 'Wonderful curtain', target: 'SmartSub' }],
      },
      'Only native terms hit by the current subtitle are delivered',
    );
    eq(
      calls[1].body.translation_options,
      {
        source_lang: 'Chinese',
        target_lang: 'English',
      },
      'Omit when no entry is hit terms',
    );
    eq(
      Object.prototype.hasOwnProperty.call(calls[0].body, 'response_format'),
      false,
      'Do not send response_format',
    );
    eq(
      Object.prototype.hasOwnProperty.call(calls[0].body, 'enable_thinking'),
      false,
      'Do not send enable_thinking',
    );
    eq(
      calls[0].config.headers.Authorization,
      'Bearer test-key',
      'Use Bearer API Key',
    );

    const requestCountBeforeEmptySubtitles = calls.length;
    const emptyResults = await qwenMtTranslator(
      ['', '   '],
      {
        apiKey: 'test-key',
        apiUrl: 'https://example.com/v1',
        modelName: 'qwen-mt-plus',
      },
      'zh',
      'en',
    );
    eq(emptyResults, ['', '   '], 'Blank subtitles are returned as is');
    eq(
      calls.length,
      requestCountBeforeEmptySubtitles,
      'Blank subtitles are not sent API Request',
    );
  } finally {
    (axios as any).post = originalPost;
  }

  console.log(`Qwen-MT tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
