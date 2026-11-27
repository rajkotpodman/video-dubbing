import axios from 'axios';
import { convertLanguageCode } from '../helpers/utils';
import { TRANSLATION_REQUEST_TIMEOUT } from '../translate/constants';
import { throwIfSignalCancelled } from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';

const NIUTRANS_API = 'https://api.niutrans.com/NiuTransServer/translation';

/**
 * NiuTrans text translation
 * Docs: https://niutrans.com/documents/contents/trans_text
 * Only requires an API-KEY (Console -> Personal Center), no signature needed.
 * The text translation API translates one segment per request; to ensure 1-to-1 alignment
 * with timestamps, batchSize=1 by default, and arrays are translated item-by-item returning an array of the same length.
 */
export default async function niutrans(
  query: string | string[],
  proof: { apiKey?: string },
  sourceLanguage: string,
  targetLanguage: string,
  options?: TranslationRequestOptions,
): Promise<string | string[]> {
  throwIfSignalCancelled(options?.signal);
  const { apiKey } = proof || {};
  if (!apiKey) {
    console.log('Please configure the NiuTrans API Key first');
    throw new Error('missingKeyOrSecret');
  }

  const from = convertLanguageCode(sourceLanguage, 'niutrans') || 'auto';
  const to = convertLanguageCode(targetLanguage, 'niutrans');
  if (!to) {
    console.log('Unsupported language');
    throw new Error('not supported language');
  }

  const translateOne = async (text: string): Promise<string> => {
    throwIfSignalCancelled(options?.signal);
    const body = new URLSearchParams({
      from,
      to,
      apikey: apiKey,
      src_text: text,
    });
    const res = await axios.post(NIUTRANS_API, body.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: TRANSLATION_REQUEST_TIMEOUT,
      signal: options?.signal,
    });
    throwIfSignalCancelled(options?.signal);
    const data = res?.data || {};
    if (data.error_code) {
      throw new Error(
        `${data.error_code}: ${data.error_msg || 'NiuTrans translation failed'}`,
      );
    }
    if (typeof data.tgt_text !== 'string') {
      throw new Error(data.error_msg || 'NiuTrans translation failed');
    }
    return data.tgt_text;
  };

  if (Array.isArray(query)) {
    const results: string[] = [];
    for (const text of query) {
      results.push(await translateOne(text));
    }
    return results;
  }

  return translateOne(query);
}
