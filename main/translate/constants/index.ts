import { DEFAULT_AI_BATCH_SIZE } from '../../../types/provider';

export const CONTENT_TEMPLATES = {
  onlyTranslate: '${targetContent}\n\n',
  sourceAndTranslate: '${sourceContent}\n${targetContent}\n\n',
  translateAndSource: '${targetContent}\n${sourceContent}\n\n',
} as const;

export const DEFAULT_BATCH_SIZE = {
  // 20 subtitle lines usually stay well below common context limits while
  // providing enough neighbouring text for consistent terminology and tone.
  AI: DEFAULT_AI_BATCH_SIZE,
  API: 1,
} as const;

// Translation request timeout (milliseconds).
// Prevents a single request from hanging indefinitely and stalling the entire translation pipeline or freezing progress (issue #269).
export const TRANSLATION_REQUEST_TIMEOUT = 60_000;
// Local LLMs (Ollama) may respond more slowly, so use a more lenient timeout.
export const OLLAMA_REQUEST_TIMEOUT = 300_000;

export const THINK_TAG_REGEX = /<think>[\s\S]*?<\/think>/gi;
export const RESULT_TAG_REGEX = /<result[^>]*>([\s\S]*?)<\/result>/i;

// Extract content from ```json\n{content}\n``` or ```\n{content}\n```
export const JSON_CONTENT_REGEX = /```(?:json)?\s*([\s\S]*?)```/i;
