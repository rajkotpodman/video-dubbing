import crypto from 'crypto';
import axios from 'axios';
import { convertLanguageCode } from '../helpers/utils';
import { TRANSLATION_REQUEST_TIMEOUT } from '../translate/constants';
import { throwIfSignalCancelled } from '../helpers/taskContext';
import type { TranslationRequestOptions } from '../translate/types';

const HOST = 'tmt.tencentcloudapi.com';
const ENDPOINT = `https://${HOST}`;
const SERVICE = 'tmt';
const VERSION = '2018-03-21';
const ACTION = 'TextTranslate';

function sha256hex(message: string): string {
  return crypto.createHash('sha256').update(message, 'utf8').digest('hex');
}

function hmac(key: Buffer | string, message: string): Buffer {
  return crypto.createHmac('sha256', key).update(message, 'utf8').digest();
}

/**
 * Generates Tencent Cloud API 3.0 TC3-HMAC-SHA256 authentication headers
 * Docs: https://cloud.tencent.com/document/product/551/30636
 */
function buildAuthHeaders(
  secretId: string,
  secretKey: string,
  region: string,
  payload: string,
): Record<string, string> {
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = 'application/json; charset=utf-8';

  // 1. Build canonical request string
  const canonicalHeaders = `content-type:${contentType}\nhost:${HOST}\nx-tc-action:${ACTION.toLowerCase()}\n`;
  const signedHeaders = 'content-type;host;x-tc-action';
  const hashedPayload = sha256hex(payload);
  const canonicalRequest = [
    'POST',
    '/',
    '',
    canonicalHeaders,
    signedHeaders,
    hashedPayload,
  ].join('\n');

  // 2. Build string to sign
  const credentialScope = `${date}/${SERVICE}/tc3_request`;
  const stringToSign = [
    'TC3-HMAC-SHA256',
    timestamp,
    credentialScope,
    sha256hex(canonicalRequest),
  ].join('\n');

  // 3. Calculate signature
  const secretDate = hmac(`TC3${secretKey}`, date);
  const secretService = hmac(secretDate, SERVICE);
  const secretSigning = hmac(secretService, 'tc3_request');
  const signature = crypto
    .createHmac('sha256', secretSigning)
    .update(stringToSign, 'utf8')
    .digest('hex');

  // 4. Build Authorization header
  const authorization = `TC3-HMAC-SHA256 Credential=${secretId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    Authorization: authorization,
    'Content-Type': contentType,
    Host: HOST,
    'X-TC-Action': ACTION,
    'X-TC-Timestamp': timestamp.toString(),
    'X-TC-Version': VERSION,
    'X-TC-Region': region,
  };
}

/**
 * Tencent Cloud Machine Translation (TMT)
 * Docs: https://cloud.tencent.com/document/product/551/15619
 * Uses the single-text TextTranslate endpoint (supports source language auto), translating item by item and returning an equal-length array
 * so translations correspond 1-to-1 with the timeline.
 */
export default async function tencent(
  query: string | string[],
  proof: { apiKey?: string; apiSecret?: string; region?: string },
  sourceLanguage: string,
  targetLanguage: string,
  options?: TranslationRequestOptions,
): Promise<string | string[]> {
  throwIfSignalCancelled(options?.signal);
  const {
    apiKey: secretId,
    apiSecret: secretKey,
    region = 'ap-guangzhou',
  } = proof || {};
  if (!secretId || !secretKey) {
    console.log('Please configure Tencent Cloud SecretId and SecretKey first');
    throw new Error('missingKeyOrSecret');
  }

  const source = convertLanguageCode(sourceLanguage, 'tencent') || 'auto';
  const target = convertLanguageCode(targetLanguage, 'tencent');
  if (!target) {
    console.log('Unsupported language');
    throw new Error('not supported language');
  }

  const translateOne = async (text: string): Promise<string> => {
    throwIfSignalCancelled(options?.signal);
    const payload = JSON.stringify({
      SourceText: text,
      Source: source,
      Target: target,
      ProjectId: 0,
    });
    const headers = buildAuthHeaders(secretId, secretKey, region, payload);
    const res = await axios.post(ENDPOINT, payload, {
      headers,
      timeout: TRANSLATION_REQUEST_TIMEOUT,
      signal: options?.signal,
    });
    throwIfSignalCancelled(options?.signal);
    const response = res?.data?.Response;
    if (!response || response.Error) {
      throw new Error(
        response?.Error?.Message ||
          response?.Error?.Code ||
          'Tencent Cloud translation returned an error',
      );
    }
    if (typeof response.TargetText !== 'string') {
      throw new Error('Tencent Cloud translation returned an invalid result');
    }
    return response.TargetText;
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
