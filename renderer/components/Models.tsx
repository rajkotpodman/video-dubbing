import React from 'react';
import * as SelectPrimitive from '@radix-ui/react-select';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { useTranslation } from 'next-i18next';
import {
  decodeEngineModel,
  encodeEngineModel,
  getEngineModelGroups,
  isEngineModelSelected,
} from 'lib/engineModels';
import EngineIcon from '@/components/resources/engines/EngineIcon';
import type { EngineStatus, TranscriptionEngine } from '../../types/engine';
import type { AsrProvider } from '../../types/asrProvider';

interface IProps {
  modelsInstalled?: string[];
  fasterWhisperModelsInstalled?: string[];
  funasrVadInstalled?: boolean;
  funasrAsrModelsInstalled?: string[];
  /** faster-whisper runtime status (used to filter out models without installed engine; selectable only when state==='ready') */
  pythonEngineStatus?: EngineStatus;
  /** Whether funasr runtime library is installed (used to filter out models without installed engine) */
  funasrEngineInstalled?: boolean;
  /** Whether qwen shared silero VAD is ready */
  qwenVadInstalled?: boolean;
  /** List of installed qwen model IDs */
  qwenModelsInstalled?: string[];
  /** Whether qwen runtime library (same library as funasr) is installed */
  qwenEngineInstalled?: boolean;
  /** Whether fireRed shared silero VAD is ready */
  fireRedVadInstalled?: boolean;
  /** List of installed fireRed model IDs */
  fireRedModelsInstalled?: string[];
  /** Whether fireRed runtime library (same library as funasr) is installed */
  fireRedEngineInstalled?: boolean;
  /** Whether Parakeet shared silero VAD is ready */
  parakeetVadInstalled?: boolean;
  /** List of installed Parakeet model IDs */
  parakeetModelsInstalled?: string[];
  /** Whether Parakeet runtime library (shared with other sherpa ASR) is installed */
  parakeetEngineInstalled?: boolean;
  /** Whether to list localCli as a separate group (built-in canonical model names, preserving `${whisperModel}` substitution). */
  includeLocalCli?: boolean;
  /** Cloud ASR provider instances (each configured instance is a group, using the instance name as group label). */
  asrProviders?: AsrProvider[];
  /** Currently selected engine and model (both together determine the selection; treated as unselected if either is missing or not in any group). */
  engine?: TranscriptionEngine;
  model?: string;
  /** Selected cloud engine instance ID (used for disambiguation across multiple instances when engine==='cloud'). */
  asrProviderId?: string;
  /** When a model in a group is selected: passes back (engine, model[, asrProviderId]). */
  onChange?: (
    engine: TranscriptionEngine,
    model: string,
    asrProviderId?: string,
  ) => void;
  className?: string;
  disabled?: boolean;
  /** Toolbar summary: keep the model visible; engine details remain in the title and menu. */
  compact?: boolean;
}

/**
 * "Engine ▸ Model" grouped selector (per-task engine).
 * Options are grouped by engine, with each item's value encoding (engine, model); selecting an item determines both to disambiguate models with the same name.
 */
const Models = React.forwardRef<
  React.ElementRef<typeof SelectPrimitive.Trigger>,
  IProps
>((props, ref) => {
  const { t } = useTranslation('common');
  const {
    modelsInstalled,
    fasterWhisperModelsInstalled,
    funasrVadInstalled,
    funasrAsrModelsInstalled,
    pythonEngineStatus,
    funasrEngineInstalled,
    qwenVadInstalled,
    qwenModelsInstalled,
    qwenEngineInstalled,
    fireRedVadInstalled,
    fireRedModelsInstalled,
    fireRedEngineInstalled,
    parakeetVadInstalled,
    parakeetModelsInstalled,
    parakeetEngineInstalled,
    includeLocalCli,
    asrProviders,
    engine,
    model,
    asrProviderId,
    onChange,
    className,
    disabled,
    compact = false,
  } = props;

  const groups = getEngineModelGroups(
    {
      modelsInstalled,
      fasterWhisperModelsInstalled,
      funasrVadInstalled,
      funasrAsrModelsInstalled,
      pythonEngineStatus,
      funasrEngineInstalled,
      qwenVadInstalled,
      qwenModelsInstalled,
      qwenEngineInstalled,
      fireRedVadInstalled,
      fireRedModelsInstalled,
      fireRedEngineInstalled,
      parakeetVadInstalled,
      parakeetModelsInstalled,
      parakeetEngineInstalled,
    },
    { includeLocalCli, asrProviders },
  );

  const engineLabel = (e: TranscriptionEngine) =>
    t(`engineBadge.${e}`, { defaultValue: e });
  // Cloud instance groups use the instance name as the group label/badge; other engines use the engine name.
  const groupLabel = (g: (typeof groups)[number]) =>
    g.engine === 'cloud' && g.label ? g.label : engineLabel(g.engine);

  // Only treat (engine, model[, asrProviderId]) as a valid selection when it exists in groups, avoiding dangling stale selections
  const selectedGroup = groups.find((g) =>
    isEngineModelSelected(g, { engine, model, asrProviderId }),
  );
  const selected =
    selectedGroup && model
      ? { engine: selectedGroup.engine, model, group: selectedGroup }
      : null;
  const currentValue = selected
    ? encodeEngineModel(
        selected.engine,
        selected.model,
        selected.group.asrProviderId,
      )
    : undefined;

  const handleValueChange = (value: string) => {
    const decoded = decodeEngineModel(value);
    if (decoded)
      onChange?.(decoded.engine, decoded.model, decoded.asrProviderId);
  };

  return (
    <Select
      value={currentValue}
      onValueChange={handleValueChange}
      disabled={disabled}
    >
      <SelectTrigger
        className={className}
        id="model"
        ref={ref}
        title={
          selected ? `${groupLabel(selected.group)} · ${selected.model}` : model
        }
      >
        {selected ? (
          // Wrap with a div (instead of span): SelectTrigger's `[&>span]:line-clamp-1`
          // sets direct child spans to vertical -webkit-box, causing icons/badges/model names to wrap vertically.
          <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden whitespace-nowrap">
            <EngineIcon engine={selected.engine} className="h-4 w-4 shrink-0" />
            {!compact && (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
                {groupLabel(selected.group)}
              </span>
            )}
            {selected.group.coarseTimeline && (
              <span className="shrink-0 rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium leading-none text-amber-800 dark:bg-amber-950 dark:text-amber-200">
                {t('coarseTimeline')}
              </span>
            )}
            <span className="truncate font-medium text-foreground">
              {selected.model}
            </span>
          </div>
        ) : engine === 'parakeet' && model ? (
          <span className="truncate text-destructive" title={model}>
            {model}
          </span>
        ) : (
          <SelectValue placeholder={t('pleaseSelect')} />
        )}
      </SelectTrigger>
      <SelectContent>
        {groups.length > 0 ? (
          groups.map((group, index) => {
            const groupKey =
              group.engine === 'cloud'
                ? `cloud:${group.asrProviderId}`
                : group.engine;
            return (
              <SelectGroup key={groupKey}>
                {index > 0 && <SelectSeparator />}
                <SelectLabel className="flex items-center gap-1.5 pl-2 text-foreground">
                  <EngineIcon engine={group.engine} className="h-4 w-4" />
                  <span>{groupLabel(group)}</span>
                  {group.coarseTimeline && (
                    <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-medium text-amber-800 dark:bg-amber-950 dark:text-amber-200">
                      {t('coarseTimeline')}
                    </span>
                  )}
                </SelectLabel>
                {group.models.map((m) => (
                  <SelectItem
                    value={encodeEngineModel(
                      group.engine,
                      m,
                      group.asrProviderId,
                    )}
                    key={`${groupKey}:${m}`}
                    className="text-muted-foreground data-[state=checked]:text-foreground"
                  >
                    {m}
                  </SelectItem>
                ))}
              </SelectGroup>
            );
          })
        ) : (
          <SelectItem value="no-models" disabled>
            {t('noModelsInstalled')}
          </SelectItem>
        )}
      </SelectContent>
    </Select>
  );
});

Models.displayName = 'Models';

export default Models;
