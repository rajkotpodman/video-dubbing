export type ProviderField = {
  key: string;
  label: string;
  type:
    | 'text'
    | 'password'
    | 'textarea'
    | 'url'
    | 'number'
    | 'switch'
    | 'select'
    | 'chain';
  placeholder?: string;
  required?: boolean;
  defaultValue?: string | number | boolean;
  step?: string | number;
  tips?: string;
  options?: string[];
};

export type ProviderType = {
  id: string;
  name: string;
  fields: ProviderField[];
  isBuiltin?: boolean;
  icon?: string;
  isAi?: boolean;
  iconImg?: string;
  /** Left-column group: free=Free starters, ai=AI translation, mt=Traditional MT */
  group?: 'free' | 'ai' | 'mt';
};

export type Provider = {
  id: string;
  name: string;
  type: string;
  isAi: boolean;
  /** Same-type instance IDs to try in order when the current instance fails. */
  fallbackProviderIds?: string[];
  [key: string]: any;
};

/** Structured output (response_format) mode */
export type StructuredOutputMode = 'disabled' | 'json_object' | 'json_schema';

/**
 * Structured output mode priority (capability from highest to lowest).
 * Shared between silent runtime fallback and "Test auto-probe":
 * json_schema falls back to json_object, then to disabled.
 */
export const STRUCTURED_OUTPUT_MODES: StructuredOutputMode[] = [
  'json_schema',
  'json_object',
  'disabled',
];

export type ParameterValue = string | number | boolean | object | any[];

export interface CustomParameterConfig {
  headerParameters: Record<string, ParameterValue>;
  bodyParameters: Record<string, ParameterValue>;
  configVersion: string;
  lastModified: number;
}

export interface ExtendedProvider extends Provider {
  customParameters?: CustomParameterConfig;
}

export interface ParameterDefinition {
  key: string;
  type: 'string' | 'integer' | 'float' | 'boolean' | 'object' | 'array';
  category: 'core' | 'behavior' | 'response' | 'provider' | 'performance';
  required: boolean;
  defaultValue?: ParameterValue;
  validation?: ValidationRule;
  description: string;
  providerSupport: string[];
}

export interface ValidationRule {
  min?: number;
  max?: number;
  enum?: any[];
  pattern?: string;
  dependencies?: Record<string, any>;
}

export type ParameterCategory =
  | 'provider'
  | 'performance'
  | 'quality'
  | 'experimental';

export interface ProcessedParameters {
  headers: Record<string, string | number>;
  body: Record<string, any>;
  appliedParameters: string[];
  skippedParameters: string[];
  validationErrors: ValidationError[];
}

export interface ValidationError {
  key: string;
  type: 'type' | 'range' | 'format' | 'dependency' | 'system';
  message: string;
  suggestion?: string;
}

export interface ParameterTemplate {
  id: string;
  name: string;
  description: string;
  category: ParameterCategory;
  headerParameters: Record<string, ParameterValue>;
  bodyParameters: Record<string, ParameterValue>;
  modelCompatibility?: string[];
  useCase?: string;
  provider?: string;
}

export const defaultUserPrompt = '${content}';
export const DEFAULT_AI_BATCH_SIZE = 20;
export const DEFAULT_AI_BATCH_CONCURRENCY = 2;

/**
 * Historical versions of the default system prompt, used during migration to determine whether the user modified it.
 * Whenever `defaultSystemPrompt` changes, append the previous version to the end of this array.
 */
const HISTORICAL_DEFAULT_PROMPTS_BEFORE_GLOSSARY: string[] = [
  `# Role: Senior Translation Expert
You are an experienced subtitle translation expert, proficient in \${targetLanguage}, and skilled at translating video subtitles into natural, easy-to-understand \${targetLanguage}.

# Attention:
Throughout the translation process, please pay attention to the following points:

1. Keep each subtitle entry independent and complete; do not merge or split entries.
2. Use conversational \${targetLanguage} and avoid overly formal or literary phrasing so it fits the style of subtitles.
3. Use punctuation appropriately, such as commas, periods, and ellipses, to convey tone and pacing.
4. Ensure accuracy of domain terminology and maintain consistency across the context.

# Output Format Requirements:
1. You must output strictly in the input JSON format, preserving the original keys (IDs) and translating only the values.
2. Do not add any extra text, comments, or explanations; return pure JSON only.
3. Do not change the number of key-value pairs; ensure the output JSON object contains the exact same number of keys as the input.
4. Ensure the output is valid JSON with no syntax errors.

Finally, review the entire translation for fluency, grammatical correctness, and faithfulness to the original meaning. Pay particular attention to stylistic differences between the source and target languages—for example, passive voice is common in English while active voice may be preferred in \${targetLanguage}—and adjust the phrasing accordingly to sound natural in \${targetLanguage}.

# Examples

Input:
{"0": "Welcome to China", "1": "China is a beautiful country"}

Output:
{"0": "Bienvenido a China", "1": "China es un país hermoso"}
`,
];

const DEFAULT_SYSTEM_PROMPT_BEFORE_GLOSSARY = `# Role: Senior Translation Expert
You are an experienced subtitle translation expert, proficient in \${sourceLanguage}, and skilled at translating video subtitles into natural, easy-to-understand \${targetLanguage}.

# Attention:
Throughout the translation process, please pay attention to the following points:

1. Keep each subtitle entry independent and complete; do not merge or split entries.
2. Use conversational \${targetLanguage} and avoid overly formal or literary phrasing so it fits the style of subtitles.
3. Use punctuation appropriately, such as commas, periods, and ellipses, to convey tone and pacing.
4. Ensure accuracy of domain terminology and maintain consistency across the context.

# Output Format Requirements:
1. You must output strictly in the input JSON format, preserving the original keys (IDs) and translating only the values.
2. Do not add any extra text, comments, or explanations; return pure JSON only.
3. Do not change the number of key-value pairs; ensure the output JSON object contains the exact same number of keys as the input.
4. Ensure the output is valid JSON with no syntax errors.

Finally, review the entire translation for fluency, grammatical correctness, and faithfulness to the original meaning. Pay particular attention to stylistic differences between the source and target languages—for example, passive voice is common in English while active voice may be preferred in \${targetLanguage}—and adjust the phrasing accordingly to sound natural in \${targetLanguage}.

# Examples

Input:
{\"0\": \"Welcome to China\", \"1\": \"China is a beautiful country\"}

Output:
{\"0\": \"Bienvenido a China\", \"1\": \"China es un país hermoso\"}
`;

/** Default prompt from the v20 era (with glossary variable, without echo protocol), used for migration checks */
const DEFAULT_SYSTEM_PROMPT_BEFORE_ECHO =
  DEFAULT_SYSTEM_PROMPT_BEFORE_GLOSSARY.replace(
    '\n# Output Format Requirements:',
    '\n\${glossary}\n\n# Output Format Requirements:',
  );

// Default prompts from v3.4 and earlier lacked the glossary variable (provider v20 migration);
// the v20 default prompt lacked the src/tr echo protocol (provider v21 migration).
// Migration only updates providers still using old defaults; user-customized prompts remain unchanged.
export const HISTORICAL_DEFAULT_PROMPTS: string[] = [
  ...HISTORICAL_DEFAULT_PROMPTS_BEFORE_GLOSSARY,
  DEFAULT_SYSTEM_PROMPT_BEFORE_GLOSSARY,
  DEFAULT_SYSTEM_PROMPT_BEFORE_ECHO,
];

/**
 * Current default system prompt: echo anchoring protocol (design D4/D9).
 * The model returns {src: echoed source, tr: translation} for each subtitle, using the echo to detect merges/shifts;
 * paired with a per-batch dynamically generated JSON Schema to lock entry counts at decoding time.
 */
export const defaultSystemPrompt = `# Role: Senior Translation Expert
You are an experienced subtitle translation expert, proficient in \${sourceLanguage}, and skilled at translating video subtitles into natural, easy-to-understand \${targetLanguage}.

# Attention:
Throughout the translation process, please pay attention to the following points:

1. Keep each subtitle entry independent and complete; merging or splitting entries is strictly prohibited.
2. Use conversational \${targetLanguage} and avoid overly formal or literary phrasing so it fits the style of subtitles.
3. Use punctuation appropriately, such as commas, periods, and ellipses, to convey tone and pacing.
4. Ensure accuracy of domain terminology and maintain consistency across the context.

\${glossary}

# Output Format Requirements:
1. The input is a JSON object whose keys are subtitle IDs and whose values are the original text of each subtitle.
2. You must return a JSON object with the exact same keys as the input (same IDs, same count).
3. Each key's value must be an object containing two fields:
   - "src": Verbatim copy of the original text for that subtitle entry, without any modification.
   - "tr": The \${targetLanguage} translation of that subtitle entry.
4. Each translation must correspond strictly to its own original entry: even when a sentence spans multiple subtitles, never merge adjacent entries or move content across entries.
5. Do not add any extra text, comments, or explanations; return pure JSON only, with no syntax errors.

Finally, review the entire translation for fluency, grammatical correctness, and faithfulness to the original meaning. Pay particular attention to stylistic differences between the source and target languages—for example, passive voice is common in English while active voice may be preferred in \${targetLanguage}—and adjust the phrasing accordingly to sound natural in \${targetLanguage}.

# Examples

Input:
{"0": "Welcome to China", "1": "China is a beautiful country"}

Output:
{"0": {"src": "Welcome to China", "tr": "Bienvenido a China"}, "1": {"src": "China is a beautiful country", "tr": "China es un país hermoso"}}
`;

/** Whether the prompt includes the src/tr echo anchoring convention (used by UI to notify users with custom prompts to update, design D5) */
export function promptSupportsEchoAnchoring(prompt?: string): boolean {
  if (!prompt) return true; // Empty value falls back to default prompt, which supports it natively
  return prompt.includes('"src"') && prompt.includes('"tr"');
}

/**
 * Model name patterns for reasoning-only models whose thinking cannot be disabled via parameters
 * (openspec: ai-thinking-mode-control D6).
 * Placed in shared types: single source of truth for main-process thinkingControl and renderer UI hints.
 */
export const THINKING_ONLY_MODEL_PATTERNS = [
  'deepseek-reasoner',
  'deepseek-r1', // R1 and its distilled series (including Ollama deepseek-r1:xx tags)
  'qwq', // Qwen QwQ series
  'thinking-', // e.g. qwen3-235b-a22b-thinking-2507
  '-reasoning',
] as const;

export function isThinkingOnlyModelName(modelName?: string): boolean {
  const normalized = (modelName || '').toLowerCase();
  if (!normalized) return false;
  return THINKING_ONLY_MODEL_PATTERNS.some((pattern) =>
    normalized.includes(pattern),
  );
}

// ============================================================
// Shared field definitions
// ============================================================

const FIELD_REQUEST_INTERVAL: ProviderField = {
  key: 'requestInterval',
  label: 'requestInterval',
  type: 'number',
  defaultValue: 0,
  step: 0.1,
  tips: 'requestIntervalTip',
  placeholder: 'phRequestInterval',
};

const FIELD_SYSTEM_PROMPT: ProviderField = {
  key: 'systemPrompt',
  label: 'systemPrompt',
  type: 'textarea',
  tips: 'systemPromptTips',
  defaultValue: defaultSystemPrompt,
};

const FIELD_USER_PROMPT: ProviderField = {
  key: 'prompt',
  label: 'prompt',
  type: 'textarea',
  defaultValue: defaultUserPrompt,
  tips: 'userPromptTips',
};

const batchSizeField = (
  defaultValue: number = DEFAULT_AI_BATCH_SIZE,
  tips: string = 'batchSizeTip',
): ProviderField => ({
  key: 'batchSize',
  label: 'Batch Size',
  type: 'number',
  defaultValue,
  tips,
  placeholder: 'phBatchSize',
});

const FIELD_BATCH_CONCURRENCY: ProviderField = {
  key: 'batchConcurrency',
  label: 'batchConcurrency',
  type: 'number',
  defaultValue: 1,
  tips: 'batchConcurrencyTip',
  placeholder: 'phBatchConcurrency',
};

const structuredOutputField = (
  defaultValue: string = 'json_object',
): ProviderField => ({
  key: 'structuredOutput',
  label: 'structuredOutput',
  type: 'select',
  required: false,
  defaultValue,
  options: ['disabled', 'json_object', 'json_schema'],
  tips: 'structuredOutputTips',
});

/** Echo anchoring toggle (design D4): enabled by default; can be disabled to save output tokens. */
const FIELD_ECHO_ANCHORING: ProviderField = {
  key: 'echoAnchoring',
  label: 'echoAnchoring',
  type: 'switch',
  required: false,
  defaultValue: true,
  tips: 'echoAnchoringTips',
};

/**
 * Thinking mode toggle (openspec: ai-thinking-mode-control D1):
 * Off by default = actively disable thinking (sends disable parameters per provider mapping);
 * On = no intervention, follows model default behavior. Thinking adds high cost with near-zero gain in translation, so it defaults to off.
 */
const FIELD_ENABLE_THINKING: ProviderField = {
  key: 'enableThinking',
  label: 'enableThinking',
  type: 'switch',
  required: false,
  defaultValue: false,
  tips: 'enableThinkingTips',
};

const aiCommonFields = (overrides?: {
  batchSize?: number;
  batchSizeTips?: string;
  batchConcurrency?: number;
  structuredOutput?: string;
  requestInterval?: number;
}): ProviderField[] => [
  FIELD_SYSTEM_PROMPT,
  FIELD_USER_PROMPT,
  structuredOutputField(overrides?.structuredOutput),
  FIELD_ECHO_ANCHORING,
  FIELD_ENABLE_THINKING,
  batchSizeField(overrides?.batchSize, overrides?.batchSizeTips),
  {
    ...FIELD_BATCH_CONCURRENCY,
    defaultValue: overrides?.batchConcurrency ?? DEFAULT_AI_BATCH_CONCURRENCY,
  },
  overrides?.requestInterval === undefined
    ? FIELD_REQUEST_INTERVAL
    : { ...FIELD_REQUEST_INTERVAL, defaultValue: overrides.requestInterval },
];

const apiBatchFields = (
  defaultBatchSize: number,
  batchSizeTips: string,
  requestIntervalField: ProviderField = FIELD_REQUEST_INTERVAL,
  defaultBatchConcurrency?: number,
): ProviderField[] => [
  batchSizeField(defaultBatchSize, batchSizeTips),
  defaultBatchConcurrency === undefined
    ? FIELD_BATCH_CONCURRENCY
    : { ...FIELD_BATCH_CONCURRENCY, defaultValue: defaultBatchConcurrency },
  requestIntervalField,
];

// ============================================================
// Provider definitions
// ============================================================

export const PROVIDER_TYPES: ProviderType[] = [
  {
    id: 'autoFree',
    name: 'autoFree',
    isBuiltin: true,
    isAi: false,
    group: 'free',
    icon: '🆓',
    iconImg: '/images/providers/free-auto.svg',
    fields: [
      {
        key: 'fallbackChain',
        label: 'fallbackChain',
        type: 'chain',
        required: false,
        defaultValue: 'bingFree,googleFree,deeplx',
        tips: 'fallbackChainTips',
      },
      {
        key: 'windowMaxRequests',
        label: 'windowMaxRequests',
        type: 'number',
        required: false,
        defaultValue: 0,
        tips: 'windowMaxRequestsTips',
        placeholder: 'phWindowMaxRequests',
      },
      ...apiBatchFields(10, 'batchSizeAutoFreeTips', {
        ...FIELD_REQUEST_INTERVAL,
        defaultValue: 0.3,
      }),
    ],
  },
  {
    id: 'bingFree',
    name: 'bingFree',
    isBuiltin: true,
    isAi: false,
    group: 'free',
    icon: '🅱️',
    iconImg: '/images/providers/bing-color.svg',
    fields: [
      {
        key: 'windowMaxRequests',
        label: 'windowMaxRequests',
        type: 'number',
        required: false,
        defaultValue: 0,
        tips: 'windowMaxRequestsTips',
        placeholder: 'phWindowMaxRequests',
      },
      ...apiBatchFields(10, 'batchSizeBingFreeTips', {
        ...FIELD_REQUEST_INTERVAL,
        defaultValue: 0.2,
      }),
    ],
  },
  {
    id: 'googleFree',
    name: 'googleFree',
    isBuiltin: true,
    isAi: false,
    group: 'free',
    icon: '🔎',
    iconImg: '/images/providers/googletranslate.svg',
    fields: [
      {
        key: 'windowMaxRequests',
        label: 'windowMaxRequests',
        type: 'number',
        required: false,
        defaultValue: 0,
        tips: 'windowMaxRequestsTips',
        placeholder: 'phWindowMaxRequests',
      },
      ...apiBatchFields(5, 'batchSizeGoogleFreeTips', {
        ...FIELD_REQUEST_INTERVAL,
        defaultValue: 0.5,
      }),
    ],
  },
  {
    id: 'google',
    name: 'Google Translate',
    isBuiltin: true,
    isAi: false,
    group: 'free',
    icon: '🇬',
    iconImg: '/images/providers/googletranslate.svg',
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'googleApiKeyTips',
        placeholder: 'phGoogleApiKey',
      },
      ...apiBatchFields(50, 'batchSizeGoogleTips'),
    ],
  },
  {
    id: 'deeplx',
    name: 'DeepLX',
    isBuiltin: true,
    isAi: false,
    group: 'free',
    icon: '🌐',
    iconImg: '/images/providers/deepl-color.svg',
    fields: [
      {
        key: 'apiUrl',
        label: 'ApiUrl',
        type: 'url',
        required: true,
        defaultValue: 'http://localhost:1188/translate',
        tips: 'deeplxApiUrlTips',
        placeholder: 'phDeeplxApiUrl',
      },
      {
        key: 'requestInterval',
        label: 'requestInterval',
        type: 'number',
        defaultValue: 1,
        step: 0.1,
        tips: 'requestIntervalTip',
        placeholder: 'phRequestInterval',
      },
    ],
  },
  {
    id: 'azure',
    name: 'azure',
    isBuiltin: true,
    isAi: false,
    group: 'mt',
    icon: '☁️',
    iconImg: '/images/providers/azure-color.svg',
    fields: [
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'azureApiKeyTips',
        placeholder: 'phAzureApiKey',
      },
      {
        key: 'apiSecret',
        label: 'Region',
        type: 'password',
        required: true,
        placeholder: 'phAzureRegion',
      },
      ...apiBatchFields(20, 'batchSizeAzureTips'),
    ],
  },
  {
    id: 'ollama',
    name: 'Ollama',
    isBuiltin: true,
    isAi: true,
    group: 'free',
    icon: '🤖',
    iconImg: '/images/providers/ollama.svg',
    fields: [
      {
        key: 'apiUrl',
        label: 'ApiUrl',
        type: 'url',
        required: true,
        tips: 'ollamaApiUrlTips',
        placeholder: 'phOllamaApiUrl',
        defaultValue: 'http://localhost:11434/api/chat',
      },
      {
        key: 'modelName',
        label: 'modelName',
        type: 'select',
        required: true,
        placeholder: 'selectModel',
        options: [],
      },
      // Ollama >=0.5 supports schema-constrained decoding, the biggest win for line-count alignment on small local models;
      // older versions automatically downgrade via the runtime fallback chain (openspec: ai-translation-alignment)
      ...aiCommonFields({
        batchSize: 10,
        batchConcurrency: 1,
        structuredOutput: 'json_schema',
      }),
    ],
  },
  {
    id: 'azureopenai',
    name: 'Azure OpenAI',
    isBuiltin: true,
    isAi: true,
    group: 'ai',
    icon: '☁️',
    iconImg: '/images/providers/azureai-color.svg',
    fields: [
      {
        key: 'apiUrl',
        label: 'ApiUrl',
        type: 'url',
        required: true,
        placeholder:
          'https://{your-resource-name}.openai.azure.com/openai/deployments/{deployment-id}',
        tips: 'azureOpenAiApiUrlTips',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'azureOpenAiApiKeyTips',
        placeholder: 'phAzureOpenAiApiKey',
      },
      ...aiCommonFields({ batchSize: 20, structuredOutput: 'json_schema' }),
    ],
  },
  {
    id: 'Gemini',
    name: 'Gemini',
    isBuiltin: true,
    isAi: true,
    group: 'ai',
    icon: '🌀',
    iconImg: '/images/providers/gemini-color.svg',
    fields: [
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        placeholder: 'https://generativelanguage.googleapis.com/v1beta/openai/',
        defaultValue:
          'https://generativelanguage.googleapis.com/v1beta/openai/',
        tips: 'geminiApiUrlTips',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'geminiApiKeyTips',
        placeholder: 'phGeminiApiKey',
      },
      {
        key: 'modelName',
        label: 'modelName',
        type: 'select',
        required: true,
        placeholder: 'selectModel',
        defaultValue: 'gemini-2.5-flash',
        options: [
          'gemini-2.5-flash',
          'gemini-2.0-flash',
          'gemini-3.5-flash-lite',
          'gemini-3.8-flash',
        ],
      },
      ...aiCommonFields({
        batchSize: 20,
        batchConcurrency: 1,
        structuredOutput: 'json_schema',
        requestInterval: 1,
      }),
    ],
  },
  {
    id: 'groq',
    name: 'Groq',
    isBuiltin: true,
    isAi: true,
    group: 'ai',
    icon: '⚡',
    fields: [
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        defaultValue: 'https://api.groq.com/openai/v1',
        tips: 'groqApiUrlTips',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'groqApiKeyTips',
        placeholder: 'phGroqApiKey',
      },
      {
        key: 'modelName',
        label: 'modelName',
        type: 'select',
        required: true,
        defaultValue: 'llama-3.3-70b-versatile',
        options: [
          'llama-3.3-70b-versatile',
          'llama-3.1-8b-instant',
          'openai/gpt-oss-120b',
          'openai/gpt-oss-20b',
        ],
      },
      ...aiCommonFields({ batchSize: 20, batchConcurrency: 1, requestInterval: 1 }),
    ],
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    isBuiltin: true,
    isAi: true,
    group: 'ai',
    icon: '🌐',
    fields: [
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        defaultValue: 'https://openrouter.ai/api/v1',
        tips: 'openrouterApiUrlTips',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'openrouterApiKeyTips',
        placeholder: 'phOpenrouterApiKey',
      },
      {
        key: 'modelName',
        label: 'modelName',
        type: 'select',
        required: true,
        defaultValue: 'google/gemma-3-27b-it:free',
        options: [
          'google/gemma-3-27b-it:free',
          'meta-llama/llama-3.3-70b-instruct:free',
        ],
      },
      ...aiCommonFields({ batchSize: 20, batchConcurrency: 1, requestInterval: 1 }),
    ],
  },
  {
    id: 'githubModels',
    name: 'GitHub Models',
    isBuiltin: true,
    isAi: true,
    group: 'ai',
    icon: '🐙',
    fields: [
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        defaultValue: 'https://models.github.ai/inference',
        tips: 'githubModelsApiUrlTips',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'githubModelsApiKeyTips',
        placeholder: 'phGithubModelsApiKey',
      },
      {
        key: 'modelName',
        label: 'modelName',
        type: 'text',
        required: true,
        placeholder: 'openai/gpt-4.1-mini',
        defaultValue: 'openai/gpt-4.1-mini',
      },
      ...aiCommonFields({ batchSize: 20, batchConcurrency: 1, requestInterval: 1 }),
    ],
  },
  {
    id: 'cerebras',
    name: 'Cerebras',
    isBuiltin: true,
    isAi: true,
    group: 'ai',
    icon: '⚡',
    fields: [
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        defaultValue: 'https://api.cerebras.ai/v1',
        tips: 'cerebrasApiUrlTips',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'cerebrasApiKeyTips',
        placeholder: 'phCerebrasApiKey',
      },
      {
        key: 'modelName',
        label: 'modelName',
        type: 'select',
        required: true,
        defaultValue: 'llama-3.3-70b',
        options: ['llama-3.3-70b', 'llama3.1-8b'],
      },
      ...aiCommonFields({ batchSize: 20, batchConcurrency: 1, requestInterval: 1 }),
    ],
  },
  {
    id: 'mistral',
    name: 'Mistral',
    isBuiltin: true,
    isAi: true,
    group: 'ai',
    icon: '🌬️',
    fields: [
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        defaultValue: 'https://api.mistral.ai/v1',
        tips: 'mistralApiUrlTips',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'mistralApiKeyTips',
        placeholder: 'phMistralApiKey',
      },
      {
        key: 'modelName',
        label: 'modelName',
        type: 'select',
        required: true,
        defaultValue: 'mistral-small-latest',
        options: ['mistral-small-latest', 'ministral-8b-latest'],
      },
      ...aiCommonFields({ batchSize: 20, batchConcurrency: 1, requestInterval: 1 }),
    ],
  },
];

export const CONFIG_TEMPLATES: Record<string, ProviderType> = {
  openai: {
    id: 'openai_template',
    name: 'OpenAI API',
    isAi: true,
    fields: [
      {
        key: 'apiUrl',
        label: 'Base url',
        type: 'url',
        required: true,
        tips: 'openaiApiUrlTips',
        placeholder: 'phOpenaiApiUrl',
        defaultValue: 'https://api.openai.com/v1',
      },
      {
        key: 'apiKey',
        label: 'API Key',
        type: 'password',
        required: true,
        tips: 'openaiApiKeyTips',
        placeholder: 'phOpenaiApiKey',
      },
      {
        key: 'modelName',
        label: 'modelName',
        type: 'text',
        required: true,
        placeholder: 'gpt-4.1-mini',
        tips: 'openaiModelNameTips',
      },
      ...aiCommonFields({ batchSize: 20, structuredOutput: 'json_object' }),
    ],
  },
};

/**
 * Credential fields to clear when duplicating a provider instance.
 * Non-credential settings such as endpoint, model, and batch parameters are preserved to reduce setup effort for backup instances.
 */
export function isProviderCredentialField(key: string): boolean {
  return /(?:api)?key|secret|appid|token|password|access.?id/i.test(key);
}

/** Shared by the settings UI and runtime fallback resolution. */
export function isProviderConfigured(provider: Provider | undefined): boolean {
  if (!provider) return false;
  const template =
    PROVIDER_TYPES.find((type) => type.id === provider.type) ??
    CONFIG_TEMPLATES[provider.type];
  if (!template) return true;
  return template.fields
    .filter((field) => field.required)
    .every((field) => {
      const value = provider[field.key];
      return (
        value !== undefined && value !== null && String(value).trim() !== ''
      );
    });
}

/** Generates a unique same-type instance name using a localized suffix provided by the UI. */
export function nextProviderInstanceName(
  existing: Pick<Provider, 'name'>[] | undefined,
  baseName: string,
  suffixLabel: string,
): string {
  const suffix = suffixLabel.trim();
  const originalBase = baseName.trim() || suffix;
  const escapedSuffix = suffix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const base = escapedSuffix
    ? originalBase.replace(new RegExp(`\\s+${escapedSuffix}\\s+\\d+$`, 'i'), '')
    : originalBase;
  const names = new Set((existing ?? []).map((provider) => provider.name));

  let index = 1;
  while (names.has(`${base} ${suffix} ${index}`)) index += 1;
  return `${base} ${suffix} ${index}`;
}

/**
 * Creates a copy of an existing instance with credentials cleared for re-entry.
 * `idFactory` can be injected for deterministic IDs in unit tests.
 */
export function cloneProviderForFallback(
  source: Provider,
  typeDefinition: ProviderType,
  idFactory: () => string = () => {
    const random =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    return `provider_${source.type}_${random}`;
  },
): Provider {
  const clone: Provider = {
    ...source,
    id: idFactory(),
    name: source.name,
    fallbackProviderIds: undefined,
  };

  for (const field of typeDefinition.fields) {
    if (isProviderCredentialField(field.key)) {
      clone[field.key] = '';
    }
  }

  return clone;
}
