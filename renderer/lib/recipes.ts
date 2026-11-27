/**
 * Task recipes (P4): built-in recipe constants + pure derivation functions for navigation/blocking (unit-testable, no window dependency).
 * Routing rules (design D1): subtitle-only recipes -> go directly to existing task page /tasks/[slug] (drag-and-drop creates project directly,
 * zero feature regression); recipes with dubbing/composition stages -> wizard ?recipe=<id> prefill (drag-and-drop handed off via sessionStorage).
 */
import type { IFormData } from '../../types';
import type { RecipeGoals, TaskRecipe } from '../../types/recipe';
import { resolveSubtitleOutputFormats } from '../../types/subtitleOutput';

/** sessionStorage handoff key for carrying launchpad drag-and-drop files into the wizard */
export const WIZARD_DROP_KEY = 'wizard:droppedFiles';

/**
 * Built-in recipes (code constants not persisted to DB; upgrades require no data migration).
 * Card copy is resolved from launchpad.json card.* via builtinCardKey(id), so name is left empty.
 */
export const BUILTIN_RECIPES: TaskRecipe[] = [
  {
    id: 'builtin-pipeline',
    name: '',
    builtin: true,
    goals: { translate: true, dub: true, video: true },
    accepts: 'media',
    // Default gates for full pipeline: subtitle proofreading on (typos propagate to dubbing and video), dubbing confirmation off
    config: { gates: { subtitle: 'manual', dubbing: 'auto' } },
  },
  {
    id: 'builtin-generate-translate',
    name: '',
    builtin: true,
    goals: { translate: true, dub: false, video: false },
    accepts: 'media',
    // Do not fix translateContent: card is equivalent to task page, and output style follows user's saved preference.
  },
  {
    id: 'builtin-generate',
    name: '',
    builtin: true,
    goals: { translate: false, dub: false, video: false },
    accepts: 'media',
  },
  {
    id: 'builtin-translate',
    name: '',
    builtin: true,
    goals: { translate: true, dub: false, video: false },
    accepts: 'subtitle',
  },
];

/** Built-in recipe id -> launchpad.json card.* copy key (keeps legacy card copy and deep-link conventions intact) */
export function builtinCardKey(id: string): string {
  switch (id) {
    case 'builtin-pipeline':
      return 'pipeline';
    case 'builtin-generate-translate':
      return 'generateTranslate';
    case 'builtin-generate':
      return 'generate';
    case 'builtin-translate':
      return 'translate';
    default:
      return id;
  }
}

/** Recipes with extra stages (dubbing/composition) route to the wizard; subtitle-only recipes go directly to the existing task page */
export function recipeHasExtraStages(recipe: TaskRecipe): boolean {
  return recipe.goals.dub || recipe.goals.video;
}

/** Task page slug for subtitle-only recipes; returns null if extra stages are included (routes to wizard) */
export function recipeSlug(recipe: TaskRecipe): string | null {
  if (recipeHasExtraStages(recipe)) return null;
  if (recipe.accepts === 'subtitle') return 'translate';
  return recipe.goals.translate ? 'generate-translate' : 'generate';
}

/** Card click/drag-drop target: subtitle-only -> task page; extra stages -> wizard prefill */
export function recipeTarget(recipe: TaskRecipe, locale: string): string {
  const slug = recipeSlug(recipe);
  return slug
    ? `/${locale}/tasks/${slug}`
    : `/${locale}/tasks/new?recipe=${encodeURIComponent(recipe.id)}`;
}

export interface RecipeReadiness {
  hasModels: boolean;
  hasProvider: boolean;
  ttsReady: boolean;
}

export type RecipeBlockKind = 'model' | 'provider' | 'tts';

/** Readiness blocker derivation: transcription (media input) -> model; translation -> provider; dubbing -> TTS readiness */
export function recipeBlock(
  recipe: TaskRecipe,
  ready: RecipeReadiness,
): RecipeBlockKind | null {
  if (recipe.accepts === 'media' && !ready.hasModels) return 'model';
  if (recipe.goals.translate && !ready.hasProvider) return 'provider';
  if (recipe.goals.dub && !ready.ttsReady) return 'tts';
  return null;
}

/** Configuration page path corresponding to a blocker */
export function recipeBlockHref(
  locale: string,
  block: RecipeBlockKind,
): string {
  switch (block) {
    case 'model':
      return `/${locale}/engines`;
    case 'provider':
      return `/${locale}/translation`;
    case 'tts':
      return `/${locale}/ttsServices`;
  }
}

/** Wizard prefill bundle: goals/gates toggle state + form config to shallow-merge */
export interface RecipeWizardPrefill {
  goals: RecipeGoals;
  subtitleGateOn: boolean;
  dubbingGateOn: boolean;
  config: Partial<IFormData> | null;
}

export function recipeToWizardPrefill(recipe: TaskRecipe): RecipeWizardPrefill {
  const gates = recipe.config?.gates;
  return {
    goals: { ...recipe.goals },
    // Default semantics match the wizard defaults: subtitle proofreading on, dubbing confirmation off
    subtitleGateOn: gates ? gates.subtitle === 'manual' : true,
    dubbingGateOn: gates ? gates.dubbing === 'manual' : false,
    config: recipe.config
      ? {
          ...recipe.config,
          ...(recipe.config.subtitleOutputFormat ||
          recipe.config.subtitleOutputFormats
            ? {
                subtitleOutputFormats: resolveSubtitleOutputFormats(
                  recipe.config,
                ),
              }
            : {}),
        }
      : null,
  };
}

/** Recipe stage chain (keys aligned with launchpad.json pipeline.*), used for user recipe card descriptions */
export function recipeStageKeys(recipe: TaskRecipe): string[] {
  const keys: string[] = [];
  if (recipe.accepts === 'media') keys.push('transcribe');
  if (recipe.goals.translate) keys.push('translate');
  if (recipe.goals.dub) keys.push('dubbing');
  if (recipe.goals.video) keys.push('compose');
  return keys;
}
