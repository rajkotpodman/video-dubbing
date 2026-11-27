/**
 * Task recipe: a named snapshot of wizard state (goal toggles + full task config).
 * Built-in recipes are code constants (renderer/lib/recipes.ts, i18n names are not persisted);
 * user recipes are persisted in store `taskRecipes` and managed via thin `recipes:*` IPC CRUD.
 */
import type { IFormData } from './types';

/** Wizard goal toggles (subtitles are always produced, not included in model) */
export interface RecipeGoals {
  translate: boolean;
  dub: boolean;
  video: boolean;
}

export interface TaskRecipe {
  id: string;
  /** User recipe display name; left empty for built-in recipes, resolved via i18n by id in renderer */
  name: string;
  builtin?: boolean;
  goals: RecipeGoals;
  /** Input type: determines card routing and drag-and-drop file filtering */
  accepts: 'media' | 'subtitle';
  /**
   * Task config snapshot (subtitle fields + dub/compose/gates).
   * Shallow-merged on top of current wizard defaults when applied: missing fields fall back to defaults without strict schema validation;
   * invalid engines/providers are caught by the wizard's existing readiness checks.
   */
  config?: Partial<IFormData>;
  /** Creation timestamp (for user recipes; preserves initial creation time on overwrite) */
  createdAt?: number;
}
