import crypto from 'crypto';
import axios from 'axios';
import { convertLanguageCode } from '../helpers/utils';
import { TRANSLATION_REQUEST_TIMEOUT } from '../translate/constants';
import { throwIfSignalCancelled } from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';

export default async function baidu(
  query,
  proof,
  sourceLanguage,
  targetLanguage,
  options?: TranslationRequestOptions,
) {
  throwIfSignalCancelled(options?.signal);
  const { apiKey: appid, apiSecret: key } = proof || {};
  if (!appid || !key) {
    console.log('Please configure API KEY and API SECRET first');
    throw new Error('missingKeyOrSecret');
  }

  // Support string array input
  const queryText = Array.isArray(query) ? query.join('\n') : query;

  const formatSourceLanguage = convertLanguageCode(sourceLanguage, 'baidu');
  const formatTargetLanguage = convertLanguageCode(targetLanguage, 'baidu');
  if (!formatSourceLanguage || !formatTargetLanguage) {
    console.log('Unsupported language');
    throw new Error('not supported language');
  }
  const salt = new Date().getTime();
  const str1 = appid + queryText + salt + key;
  const sign = crypto.createHash('md5').update(str1).digest('hex');
  const data = {
    q: queryText,
    appid,
    salt,
    from: formatSourceLanguage,
    to: formatTargetLanguage,
    sign,
  };
  const res = await axios.post(
    'https://fanyi-api.baidu.com/api/trans/vip/translate',
    data,
    {
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      timeout: TRANSLATION_REQUEST_TIMEOUT,
      signal: options?.signal,
    },
  );
  throwIfSignalCancelled(options?.signal);
  if (!res?.data?.trans_result) {
    throw new Error(res?.data?.error_msg || 'Unknown error');
  }

  // If input is an array, return results as an array as well
  if (Array.isArray(query)) {
    return res.data.trans_result.map((item) => item.dst);
  }
  return res.data.trans_result.map((item) => item.dst).join('\n');
}
