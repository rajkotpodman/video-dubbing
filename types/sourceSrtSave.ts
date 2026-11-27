/**
 * Override rule for "Save source subtitle file" (`sourceSrtSaveOption`) in "Generate subtitles only" tasks.
 *
 * Both the renderer process (tasks page, settings panel, wizard) and main process (download pipeline)
 * share this same rule, so this module must remain free of any runtime dependencies.
 */

/**
 * The factory default for "Save source subtitle file" is not saving (`noSave`). In "Generate subtitles only" tasks,
 * the source subtitle is the final deliverable—leaving it as `noSave` writes `<videoName>_temp.srt`, which media
 * players cannot auto-load by matching filename. In tasks with translation, the source subtitle is only an
 * intermediate artifact, so not saving is appropriate. Therefore, every entry point creating a "Generate subtitles only"
 * task should treat `noSave` (or an empty value) as `fileName`: the tasks page updates the form, the wizard and
 * download pipeline update the config on submit, and the settings panel only adjusts display (see CommonSettings).
 *
 * Returns the value to use, or `undefined` when no override is needed (not generate-only, or already a valid choice).
 */
export function correctedSourceSrtSaveOption(
  taskType: string | undefined,
  option: unknown,
): 'fileName' | undefined {
  if (taskType !== 'generateOnly') return undefined;
  return !option || option === 'noSave' ? 'fileName' : undefined;
}
