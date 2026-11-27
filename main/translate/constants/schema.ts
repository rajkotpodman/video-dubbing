import { z } from 'zod';

// Define the JSON Schema for translation results
export const TRANSLATION_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: {
    type: 'string',
    description: 'Subtitle translation result',
  },
  description:
    'Subtitle translation results, where keys are subtitle IDs and values are translated content',
};

// Zod schema for translation results - compatible with Gemini
export const TranslationResultSchema = z
  .record(z.string(), z.string())
  .describe(
    'Subtitle translation results, where keys are subtitle IDs and values are translated content',
  );

// Type definitions
export type TranslationJsonResult = Record<string, string>;

/** Upper limit on properties in a batch schema: avoids complexity limits on large schemas in providers like Gemini (design D8). */
export const BATCH_SCHEMA_MAX_PROPERTIES = 100;

/**
 * Dynamically generates a JSON Schema per batch: one required property per subtitle ID +
 * additionalProperties:false, locking the entry count at the decoding level for providers supporting json_schema.
 *
 * When echo=true, values use the {src, tr} echo structure (src echoes the source text for alignment validation, design D2/D4);
 * when echo=false, values are plain translated strings.
 */
export function makeBatchSchema(
  ids: string[],
  options?: { echo?: boolean },
): Record<string, unknown> {
  const echo = options?.echo !== false;
  const valueSchema = echo
    ? {
        type: 'object',
        properties: {
          src: {
            type: 'string',
            // Smaller models occasionally put the translation into src (observed in testing); the description emphasizes keeping the original language
            description:
              'Copy the source text of this subtitle verbatim in the original input language; do not fill in the translation',
          },
          tr: {
            type: 'string',
            description: 'The translation of this subtitle',
          },
        },
        required: ['src', 'tr'],
        additionalProperties: false,
      }
    : { type: 'string', description: 'The translation of this subtitle' };

  return {
    type: 'object',
    properties: Object.fromEntries(ids.map((id) => [id, valueSchema])),
    required: [...ids],
    additionalProperties: false,
  };
}
