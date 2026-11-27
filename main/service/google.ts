import axios from 'axios';
import { convertLanguageCode } from '../helpers/utils';
import { TRANSLATION_REQUEST_TIMEOUT } from '../translate/constants';
import { throwIfSignalCancelled } from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';

export default async function google(
  query,
  proof,
  sourceLanguage,
  targetLanguage,
  options?: TranslationRequestOptions,
) {
  throwIfSignalCancelled(options?.signal);
  const { apiKey } = proof || {};
  if (!apiKey) {
    console.log('Please configure Google Translate API Key first');
    throw new Error('missingApiKey');
  }

  // Support string array input
  const queryText = Array.isArray(query) ? query : [query];

  const formatSourceLanguage = convertLanguageCode(sourceLanguage, 'google');
  const formatTargetLanguage = convertLanguageCode(targetLanguage, 'google');
  console.log(
    formatSourceLanguage,
    formatTargetLanguage,
    'formatSourceLanguage, formatTargetLanguage',
    sourceLanguage,
    targetLanguage,
  );
  if (!formatSourceLanguage || !formatTargetLanguage) {
    console.log('Unsupported language');
    throw new Error('not supported language');
  }

  try {
    const response = await axios.post(
      `https://translation.googleapis.com/language/translate/v2?key=${apiKey}`,
      {
        q: queryText,
        source: formatSourceLanguage,
        target: formatTargetLanguage,
        format: 'text',
      },
      {
        headers: {
          'Content-Type': 'application/json',
        },
        timeout: TRANSLATION_REQUEST_TIMEOUT,
        signal: options?.signal,
      },
    );
    throwIfSignalCancelled(options?.signal);

    if (!response?.data?.data?.translations) {
      throw new Error(response?.data?.error?.message || 'Translation failed');
    }

    const translations = response.data.data.translations.map(
      (translation) => translation.translatedText,
    );

    // If input is an array, return results as an array as well
    if (Array.isArray(query)) {
      return translations;
    }
    return translations.join('\n');
  } catch (error) {
    throwIfSignalCancelled(options?.signal);
    console.log(error, 'google error');
    if (error.response) {
      // API returned an error
      const errorMsg = error.response.data?.error?.message || 'Translation request failed';
      throw new Error(errorMsg);
    } else if (error.request) {
      // Network error
      throw new Error('Network connection failed');
    } else {
      // Other error
      throw new Error(error.message || 'Unknown error');
    }
  }
}
