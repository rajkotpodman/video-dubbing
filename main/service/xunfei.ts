import crypto from 'crypto';
import axios from 'axios';
import { convertLanguageCode } from '../helpers/utils';
import { TRANSLATION_REQUEST_TIMEOUT } from '../translate/constants';
import { throwIfSignalCancelled } from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';

const HOST = 'ntrans.xfyun.cn';
const REQUEST_LINE = 'POST /v2/ots HTTP/1.1';
const API_URL = `https://${HOST}/v2/ots`;

/**
 * iFlytek Machine Translation (niutrans edition /v2/ots)
 * Docs: https://www.xfyun.cn/doc/nlp/niutrans/API.html
 * Auth: HMAC-SHA256 signature over host/date/request-line/digest using APIKey/APISecret.
 * Translates one text per request (default batchSize=1), returning an equal-length array when given an array.
 */
export default async function xunfei(
  query: string | string[],
  proof: { appId?: string; apiKey?: string; apiSecret?: string },
  sourceLanguage: string,
  targetLanguage: string,
  options?: TranslationRequestOptions,
): Promise<string | string[]> {
  throwIfSignalCancelled(options?.signal);
  const { appId, apiKey, apiSecret } = proof || {};
  if (!appId || !apiKey || !apiSecret) {
    console.log('Please configure iFlytek APPID, APIKey, and APISecret first');
    throw new Error('missingKeyOrSecret');
  }

  const from = convertLanguageCode(sourceLanguage, 'xunfei') || 'auto';
  const to = convertLanguageCode(targetLanguage, 'xunfei');
  if (!to) {
    console.log('Unsupported language');
    throw new Error('not supported language');
  }

  const translateOne = async (text: string): Promise<string> => {
    throwIfSignalCancelled(options?.signal);
    const body = JSON.stringify({
      common: { app_id: appId },
      business: { from, to },
      data: { text: Buffer.from(text, 'utf-8').toString('base64') },
    });

    const date = new Date().toUTCString();
    const digest =
      'SHA-256=' + crypto.createHash('sha256').update(body).digest('base64');
    const signatureOrigin = `host: ${HOST}\ndate: ${date}\n${REQUEST_LINE}\ndigest: ${digest}`;
    const signature = crypto
      .createHmac('sha256', apiSecret)
      .update(signatureOrigin)
      .digest('base64');
    const authorization = `api_key="${apiKey}", algorithm="hmac-sha256", headers="host date request-line digest", signature="${signature}"`;

    const res = await axios.post(API_URL, body, {
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json,version=1.0',
        Host: HOST,
        Date: date,
        Digest: digest,
        Authorization: authorization,
      },
      timeout: TRANSLATION_REQUEST_TIMEOUT,
      signal: options?.signal,
    });
    throwIfSignalCancelled(options?.signal);

    const data = res?.data;
    if (!data || data.code !== 0) {
      throw new Error(
        `${data?.code ?? 'unknown'}: ${data?.message || 'iFlytek translation failed'}`,
      );
    }
    const dst = data?.data?.result?.trans_result?.dst;
    if (typeof dst !== 'string') {
      throw new Error(data?.message || 'iFlytek translation failed');
    }
    return dst;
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
