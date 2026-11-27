import axios from 'axios';
import { TRANSLATION_JSON_SCHEMA } from '../translate/constants/schema';
import { OLLAMA_REQUEST_TIMEOUT } from '../translate/constants';
import {
  TaskCancelledError,
  throwIfSignalCancelled,
} from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';
import {
  resolveStructuredOutputMode,
  runWithStructuredOutputFallback,
  type StructuredOutputMode,
} from './structuredOutputFallback';
import {
  resolveThinkingParams,
  runWithThinkingParamFallback,
  appendNoThinkSoftSwitch,
  extractOllamaResponseMeta,
} from './thinkingControl';

interface OllamaConfig {
  id?: string;
  type?: string;
  apiUrl: string;
  modelName: string;
  prompt: string;
  systemPrompt: string;
  useJsonMode?: boolean;
  structuredOutput?: StructuredOutputMode;
  strictStructuredOutput?: boolean;
  enableThinking?: boolean;
}

function getOllamaFormat(
  mode: StructuredOutputMode,
  responseJsonSchema?: Record<string, unknown>,
) {
  // Prefer the dynamically generated per-batch schema (locks the key set, design D1/D2);
  // fall back to the static schema when omitted to preserve legacy behavior.
  if (mode === 'json_schema')
    return responseJsonSchema ?? TRANSLATION_JSON_SCHEMA;
  if (mode === 'json_object') return 'json';
  return undefined;
}

function getErrorMessage(error: any): string {
  return String(
    error?.response?.data?.error ||
      error?.response?.data?.message ||
      error?.message ||
      error,
  );
}

function isSchemaFormatUnsupportedError(error: any): boolean {
  const message = getErrorMessage(error).toLowerCase();
  return (
    message.includes('format') &&
    (message.includes('schema') ||
      message.includes('unmarshal') ||
      message.includes('unsupported') ||
      message.includes('not support') ||
      message.includes('invalid'))
  );
}

export default async function translateWithOllama(
  text: string | string[],
  config: OllamaConfig,
  _sourceLanguage?: string,
  _targetLanguage?: string,
  options?: TranslationRequestOptions,
) {
  const { apiUrl, modelName, systemPrompt } = config;
  const url = apiUrl.replace('generate', 'chat'); // Compatible with older versions of Ollama
  const structuredOutputMode = resolveStructuredOutputMode(
    config,
    'json_object',
  );
  const userPrompt = Array.isArray(text) ? text.join('\n') : text;

  try {
    throwIfSignalCancelled(options?.signal);

    const buildRequestBody = (): Record<string, any> => {
      // Enhance system prompt for JSON mode
      let enhancedSystemPrompt = systemPrompt;

      // Add JSON format instructions if JSON mode is enabled
      if (structuredOutputMode !== 'disabled') {
        if (options?.responseJsonSchema) {
          // Dynamic batch schema size grows linearly with batch size (45-item echo schema ≈ 3900 tokens);
          // embedding the full schema inline would overflow the context window and truncate source subtitles (44/45 echo corruption observed in testing).
          // Leave structural constraints to the format parameter and keep only a brief instruction in the prompt.
          enhancedSystemPrompt = `${systemPrompt}\n\nYou must return data in JSON format without any other text, explanation, or thinking process.`;
        } else {
          // Callers without a dynamic schema (such as proofreading) continue embedding the compact static schema inline
          enhancedSystemPrompt = `${systemPrompt}\n\nYou must return data in JSON format without any other text or explanation. The output should be a valid JSON object where the keys are subtitle IDs and the values are the translated content.\n\nBelow is the returned JSON Schema:\n${JSON.stringify(TRANSLATION_JSON_SCHEMA, null, 2)}`;
        }
      }

      // L2 soft switch (openspec: ai-thinking-mode-control D5):
      // Fall back to /no_think for qwen3 models after the think param is rejected by older Ollama (rejection cache hit)
      enhancedSystemPrompt = appendNoThinkSoftSwitch(
        enhancedSystemPrompt,
        config,
      );

      return {
        model: modelName,
        messages: [
          { role: 'system', content: enhancedSystemPrompt },
          { role: 'user', content: userPrompt },
        ],
        stream: false,
        // Thinking mode switch (openspec: ai-thinking-mode-control D2):
        // When off, inject top-level think: false (Ollama ≥0.9); older versions fall back by retrying without the param
        ...(resolveThinkingParams(config) || {}),
        // Align with temperature 0.3 in openai.ts: lower temperature is more stable for translation tasks.
        // num_ctx: Ollama's default context window is relatively small (2048/4096); batch translation input + echo output
        // can easily exceed it, causing source text truncation and echo corruption (44/45 misalignment observed in a 45-item batch), so widen explicitly.
        options: { temperature: 0.3, num_ctx: 8192 },
      };
    };

    const postOllama = (body: Record<string, any>) =>
      axios.post(`${url}`, body, {
        timeout: OLLAMA_REQUEST_TIMEOUT,
        signal: options?.signal,
      });

    // Degrade along the shared fallback chain: only fall back when Ollama explicitly reports format is unsupported
    const runTranslation = () =>
      runWithStructuredOutputFallback({
        startMode: structuredOutputMode,
        strict: config.strictStructuredOutput === true,
        signal: options?.signal,
        shouldFallback: (_from, error) => isSchemaFormatUnsupportedError(error),
        attempt: (mode) =>
          runWithThinkingParamFallback({
            provider: config,
            signal: options?.signal,
            onFallback: (error) =>
              console.warn(
                'Ollama rejected automatic think param; retrying the same request mode without it:',
                getErrorMessage(error),
              ),
            attempt: () => {
              const requestBody = buildRequestBody();
              const format = getOllamaFormat(mode, options?.responseJsonSchema);
              return postOllama(
                format ? { ...requestBody, format } : requestBody,
              );
            },
          }),
      });

    const response = await runTranslation();

    if (response.data && response.data.message) {
      throwIfSignalCancelled(options?.signal);
      const content = response.data.message?.content?.trim();
      // Ollama ≥0.9 puts thinking output in the separate message.thinking field
      options?.onResponseMeta?.(extractOllamaResponseMeta(response.data));
      return content;
    } else {
      throw new Error(
        response?.data?.error || 'Unexpected response from Ollama',
      );
    }
  } catch (error) {
    if (options?.signal?.aborted) throw new TaskCancelledError();
    throw error;
  }
}
