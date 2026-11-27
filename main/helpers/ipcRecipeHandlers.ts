import { ipcMain } from '../automation/handlers';
/**
 * Task recipe IPC (thin CRUD, structured like workItemHandlers):
 * recipes:list / save / rename / delete. Built-in recipes are renderer code constants
 * and are not persisted; this only manages user recipes; save performs an idempotent
 * upsert by id (preserving initial creation time).
 */
import { randomUUID } from 'crypto';
import { store, logMessage } from './storeManager';
import type { TaskRecipe } from '../../types/recipe';

function readRecipes(): TaskRecipe[] {
  const list = store.get('taskRecipes');
  return Array.isArray(list)
    ? list.map((recipe) => ({
        ...recipe,
        config: recipe.config ? structuredClone(recipe.config) : undefined,
      }))
    : [];
}

export function setupRecipeHandlers(): void {
  ipcMain.handle('recipes:list', () => readRecipes());

  ipcMain.handle('recipes:save', (_event, recipe: Partial<TaskRecipe>) => {
    const name = recipe?.name?.trim();
    if (!name || !recipe?.goals || !recipe?.accepts) return null;
    const list = readRecipes();
    const saved: TaskRecipe = {
      id: recipe.id || randomUUID(),
      name,
      goals: recipe.goals,
      accepts: recipe.accepts,
      config: recipe.config ? structuredClone(recipe.config) : undefined,
      createdAt: Date.now(),
    };
    const index = list.findIndex((r) => r.id === saved.id);
    if (index >= 0) {
      saved.createdAt = list[index].createdAt ?? saved.createdAt;
      list[index] = saved;
    } else {
      list.push(saved);
    }
    store.set('taskRecipes', list);
    return saved;
  });

  ipcMain.handle(
    'recipes:rename',
    (_event, payload: { id: string; name: string }) => {
      const name = payload?.name?.trim();
      if (!payload?.id || !name) return null;
      const list = readRecipes();
      const index = list.findIndex((r) => r.id === payload.id);
      if (index < 0) return null;
      list[index] = { ...list[index], name };
      store.set('taskRecipes', list);
      return list[index];
    },
  );

  ipcMain.handle('recipes:delete', (_event, id: string) => {
    const list = readRecipes();
    const next = list.filter((r) => r.id !== id);
    if (next.length === list.length) return false;
    store.set('taskRecipes', next);
    return true;
  });

  logMessage('Task recipe IPC handlers initialized', 'info');
}
