import axios from 'axios';
import { TRANSLATION_REQUEST_TIMEOUT } from '../translate/constants';
import { throwIfSignalCancelled } from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';

interface AzureTranslateResponse {
  translations: {
    text: string;
    to: string;
  }[];
}

interface AzureTranslateRequest {
  text: string;
}

const azureTranslator = async (
  texts: string | string[],
  proof: {
    apiKey: string;
    apiSecret: string;
  },
  sourceLanguage?: string,
  targetLanguage?: string,
  options?: TranslationRequestOptions,
): Promise<string | string[]> => {
  try {
    throwIfSignalCancelled(options?.signal);
    const endpoint = 'https://api.cognitive.microsofttranslator.com';
    const route = '/translate';

    // Build request parameters
    const params = new URLSearchParams({
      'api-version': '3.0',
      from: sourceLanguage || 'auto',
      to: targetLanguage || 'en',
    });

    // Build request body
    const requestBody: AzureTranslateRequest[] = Array.isArray(texts)
      ? texts.map((text) => ({ text }))
      : [{ text: texts as string }];

    // Send request
    const response = await axios({
      baseURL: endpoint,
      url: route,
      method: 'post',
      headers: {
        'Ocp-Apim-Subscription-Key': proof.apiKey,
        'Ocp-Apim-Subscription-Region': proof.apiSecret,
        'Content-type': 'application/json',
      },
      params: params,
      data: requestBody,
      responseType: 'json',
      timeout: TRANSLATION_REQUEST_TIMEOUT,
      signal: options?.signal,
    });
    console.log(response, 'response');
    throwIfSignalCancelled(options?.signal);

    // Process response
    const results = response.data as AzureTranslateResponse[];
    const translations = results.map((result) => result.translations[0].text);

    // Return matching format based on input type
    return Array.isArray(texts) ? translations : translations[0];
  } catch (error) {
    throwIfSignalCancelled(options?.signal);
    console.log(error, 'error');
    if (axios.isAxiosError(error)) {
      const message = error.response?.data?.error?.message || error.message;
      throw new Error(`Azure translation service error: ${message}`);
    }
    throw error;
  }
};

export default azureTranslator;
