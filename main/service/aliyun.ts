import { convertLanguageCode } from '../helpers/utils';
import alimt20181012 from '@alicloud/alimt20181012';
import * as $OpenApi from '@alicloud/openapi-client';
import * as $Util from '@alicloud/tea-util';
import { TRANSLATION_REQUEST_TIMEOUT } from '../translate/constants';
import { throwIfSignalCancelled } from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';

// Client instance
let client: any = null;
let clientCredentials:
  | { accessKeyId: string; accessKeySecret: string; endpoint: string }
  | undefined;

/**
 * Aliyun translation service
 * @param query Text to translate, either a string or an array of strings
 * @param proof Credentials containing apiKey (AccessKeyId) and apiSecret (AccessKeySecret)
 * @param sourceLanguage Source language code
 * @param targetLanguage Target language code
 * @returns Translation result
 */
export default async function translate(
  query: string | string[],
  proof: { apiKey: string; apiSecret: string; endpoint?: string },
  sourceLanguage: string,
  targetLanguage: string,
  options?: TranslationRequestOptions,
) {
  throwIfSignalCancelled(options?.signal);
  const {
    apiKey: accessKeyId,
    apiSecret: accessKeySecret,
    endpoint = 'mt.aliyuncs.com',
  } = proof || {};
  if (!accessKeyId || !accessKeySecret) {
    console.log('Please configure Aliyun AccessKey ID and AccessKey Secret first');
    throw new Error('missingKeyOrSecret');
  }

  // Language code conversion
  const formatSourceLanguage =
    convertLanguageCode(sourceLanguage, 'aliyun') || sourceLanguage;
  const formatTargetLanguage =
    convertLanguageCode(targetLanguage, 'aliyun') || targetLanguage;

  if (!formatSourceLanguage || !formatTargetLanguage) {
    console.log('Unsupported language');
    throw new Error('not supported language');
  }

  // Initialize client
  if (
    !client ||
    clientCredentials?.accessKeyId !== accessKeyId ||
    clientCredentials?.accessKeySecret !== accessKeySecret ||
    clientCredentials?.endpoint !== endpoint
  ) {
    client = createClient(accessKeyId, accessKeySecret, endpoint);
    clientCredentials = { accessKeyId, accessKeySecret, endpoint };
  }

  try {
    // Handle single text or text array
    if (Array.isArray(query)) {
      if (query.length === 0) {
        return [];
      }

      // Batch translation processing
      return await batchTranslate(
        client,
        query,
        formatSourceLanguage,
        formatTargetLanguage,
        options,
      );
    } else {
      // Single text translation, wrapped as batch processing
      const results = await batchTranslate(
        client,
        [query],
        formatSourceLanguage,
        formatTargetLanguage,
        options,
      );
      return results[0];
    }
  } catch (error) {
    throwIfSignalCancelled(options?.signal);
    console.error('Aliyun translation error:', error);
    throw new Error(error?.message || 'Translation failed');
  }
}

/**
 * Create Aliyun translation client
 */
function createClient(
  accessKeyId: string,
  accessKeySecret: string,
  endpoint: string,
): any {
  const config = new $OpenApi.Config({
    accessKeyId,
    accessKeySecret,
  });
  // Set service endpoint
  config.endpoint = endpoint;
  return new alimt20181012(config);
}

/**
 * Batch translation processing
 * Uses GetBatchTranslate API for batch translation
 */
async function batchTranslate(
  client: any,
  texts: string[],
  sourceLanguage: string,
  targetLanguage: string,
  options?: TranslationRequestOptions,
): Promise<string[]> {
  throwIfSignalCancelled(options?.signal);
  // Prepare input format for batch translation
  // Format: { "1": "text1", "2": "text2", ... }
  const sourceTextObj: Record<string, string> = {};
  texts.forEach((text, index) => {
    sourceTextObj[`${index}`] = text;
  });

  // Aliyun batch translation API requires a JSON string
  const sourceTextJson = JSON.stringify(sourceTextObj);

  // API request parameters
  const request = {
    formatType: 'text',
    sourceLanguage: sourceLanguage,
    targetLanguage: targetLanguage,
    scene: 'general',
    apiType: 'translate_standard', // Use general translation service
    sourceText: sourceTextJson,
  };

  // Runtime options: set read/connect timeouts to prevent hanging requests from stalling the translation pipeline (issue #269)
  const runtime = new $Util.RuntimeOptions({
    readTimeout: TRANSLATION_REQUEST_TIMEOUT,
    connectTimeout: TRANSLATION_REQUEST_TIMEOUT,
  });

  try {
    throwIfSignalCancelled(options?.signal);
    // Send batch translation request
    const response = await client.getBatchTranslateWithOptions(
      request,
      runtime,
    );
    throwIfSignalCancelled(options?.signal);

    // Process response result
    if (response?.body?.code === 200 && response?.body?.translatedList) {
      // Build result array, preserving original order
      const resultMap: Record<string, string> = {};
      for (const item of response.body.translatedList) {
        if (item.index && item.translated) {
          resultMap[item.index] = item.translated;
        }
      }

      // Return results in original order
      return texts.map((_, index) => resultMap[`${index}`] || '');
    }

    throw new Error(response?.body?.message || 'Batch translation request returned an error');
  } catch (error) {
    throwIfSignalCancelled(options?.signal);
    console.error('Aliyun batch translation error:', error);
    throw error;
  }
}
