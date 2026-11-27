/**
 * Loading check for task page "route -> project".
 *
 * When the route (task type + ?project=) changes, the page needs to reload the project;
 * before loading finishes, the whole page shows the loading state.
 * However, after the first auto-save, the page calls router.replace to append ?project=<current project> to the URL --
 * this is just the URL catching up with the already-loaded project, not a route switch.
 * Returning to the full-page loading state here would unmount and rebuild the config bar and the entire file list tree,
 * closing any open popups (glossary, translation service, and other local state).
 */
export function taskRouteKey(slug: string, project: string): string {
  return `${slug}:${project}`;
}

export function isTaskRouteHydrated({
  hydratedRoute,
  slug,
  queryProject,
  projectId,
}: {
  /** The routing key when the last load completed; null if not yet loaded */
  hydratedRoute: string | null;
  slug: string;
  /** ?project= in the current URL, or empty string if absent */
  queryProject: string;
  /** Currently loaded project ID */
  projectId: string | null;
}): boolean {
  if (hydratedRoute === taskRouteKey(slug, queryProject)) return true;
  // After loading a new task (no project in URL), the URL is updated with this project: treat as already loaded.
  return (
    queryProject !== '' &&
    queryProject === projectId &&
    hydratedRoute === taskRouteKey(slug, '')
  );
}
