import axios from 'axios';
import { convertLanguageCode } from '../helpers/utils';
import { TRANSLATION_REQUEST_TIMEOUT } from '../translate/constants';
import { throwIfSignalCancelled } from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';

const DOUBAO_API_URL = 'https://ark.cn-beijing.volces.com/api/v3/responses';
const DEFAULT_MODEL = 'doubao-seed-translation-250915';

export default async function translate(
  query: string | string[],
  proof: { apiKey?: string; modelName?: string },
  sourceLanguage: string,
  targetLanguage: string,
  options?: TranslationRequestOptions,
) {
  throwIfSignalCancelled(options?.signal);
  const { apiKey, modelName } = proof || {};
  if (!apiKey) {
    console.log('Please configure API KEY first');
    throw new Error('missingKeyOrSecret');
  }

  const formatSourceLanguage = convertLanguageCode(sourceLanguage, 'doubao');
  const formatTargetLanguage = convertLanguageCode(targetLanguage, 'doubao');
  if (!formatTargetLanguage) {
    console.log('Unsupported target language');
    throw new Error('not supported language');
  }

  // Support string array input
  const queryArray = Array.isArray(query) ? query : [query];
  const results: string[] = [];

  // Doubao Translation API translates one text per request, so call in a loop
  for (const text of queryArray) {
    throwIfSignalCancelled(options?.signal);
    const requestBody = {
      model: modelName || DEFAULT_MODEL,
      input: [
        {
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: text,
              translation_options: {
                source_language: formatSourceLanguage || undefined, // Omit if auto
                target_language: formatTargetLanguage,
              },
            },
          ],
        },
      ],
    };

    try {
      const res = await axios.post(DOUBAO_API_URL, requestBody, {
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        timeout: TRANSLATION_REQUEST_TIMEOUT,
        signal: options?.signal,
      });
      throwIfSignalCancelled(options?.signal);

      // Parse response
      const output = res?.data?.output;
      if (!output || output.length === 0) {
        throw new Error(res?.data?.error?.message || 'Empty translation response');
      }

      // Extract translation result from output
      const translatedText = extractTranslation(output);
      results.push(translatedText);
    } catch (error) {
      throwIfSignalCancelled(options?.signal);
      if (axios.isAxiosError(error)) {
        const errorMessage =
          error.response?.data?.error?.message ||
          error.response?.data?.message ||
          error.message;
        throw new Error(errorMessage);
      }
      throw error;
    }
  }

  // If input is an array, return an array of results
  if (Array.isArray(query)) {
    return results;
  }
  return results[0];
}

/**
 * Extract translated text from the Responses API output
 */
function extractTranslation(output: any[]): string {
  for (const item of output) {
    if (item.type === 'message' && item.content) {
      for (const content of item.content) {
        if (content.type === 'output_text' && content.text) {
          return content.text;
        }
      }
    }
  }
  throw new Error('Failed to extract translation result from response');
}
