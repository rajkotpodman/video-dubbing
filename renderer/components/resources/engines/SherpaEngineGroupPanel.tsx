import React, { useEffect, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { CheckCircle2, ChevronDown, Settings2, Users } from 'lucide-react';
import EngineIcon from '@/components/resources/engines/EngineIcon';
import ModelLibrarySection from '@/components/resources/ModelLibrarySection';
import SpeakerDiarizationModelSection from '@/components/resources/SpeakerDiarizationModelSection';
import type { SherpaRuntime } from '@/components/resources/engines/useSherpaRuntime';
import type { EngineStatus } from '../../../../types/engine';
import type { ISystemInfo } from '../../../../types/types';

/** sherpa systems share the same native runtime library, Only the model differs with a small number of parameters. */
export type SherpaFamilyKey = 'funasr' | 'qwen' | 'fireRedAsr' | 'parakeet';

interface SherpaFamily {
  engine: SherpaFamilyKey;
  /** Is the family model ready? (Can be transcribed). The runtime library is built-in with the package, no longer participate in judgment. */
  modelsReady: boolean;
  status?: EngineStatus;
}

interface SherpaEngineGroupPanelProps {
  runtime: SherpaRuntime;
  families: SherpaFamily[];
  systemInfo: ISystemInfo;
  systemInfoLoaded: boolean;
  globalDownloading: boolean;
  onUpdate: () => void;
}

const THREAD_OPTIONS = ['1', '2', '4', '8'];

/**
 * After the merger "Advanced settings": all Sherpa ASR share the same sherpa-onnx Runtime library,
 * Therefore, the number of threads is unified (Synchronously write each engine setting when changing, Be consistent in your behavior);
 * Inverse text regularization (ITN) only FunASR (SenseVoice) Take effect, Separate notes.
 */
const SherpaAdvancedSettings: React.FC<{ hasFunasr: boolean }> = ({
  hasFunasr,
}) => {
  const { t } = useTranslation('resources');
  const [useItn, setUseItn] = useState(true);
  const [numThreads, setNumThreads] = useState(4);

  useEffect(() => {
    (async () => {
      try {
        const s = await window?.ipc?.invoke('getSettings');
        if (!s) return;
        if (typeof s.funasrUseItn === 'boolean') setUseItn(s.funasrUseItn);
        const persisted = [
          s.funasrNumThreads,
          s.qwenNumThreads,
          s.fireRedNumThreads,
          s.parakeetNumThreads,
        ].find((x) => typeof x === 'number');
        if (typeof persisted === 'number') setNumThreads(persisted);
      } catch {
        // ignore: keep default
      }
    })();
  }, []);

  const handleItnChange = async (value: boolean) => {
    setUseItn(value);
    await window?.ipc?.invoke('set-funasr-settings', { useItn: value });
  };

  const handleThreadsChange = async (value: string) => {
    const n = Number(value);
    setNumThreads(n);
    // All families share the same runtime library, The number of threads is uniformly applied to all Sherpa ASR settings.
    await Promise.all([
      window?.ipc?.invoke('set-funasr-settings', { numThreads: n }),
      window?.ipc?.invoke('set-qwen-settings', { numThreads: n }),
      window?.ipc?.invoke('set-firered-settings', { numThreads: n }),
      window?.ipc?.invoke('set-parakeet-settings', { numThreads: n }),
    ]);
  };

  return (
    <div className="space-y-3 border-t p-3">
      <div className="flex items-center justify-between gap-3">
        <div className="min-w-0">
          <Label className="text-sm">{t('engines.sherpa.numThreads')}</Label>
          <p className="text-xs text-muted-foreground">
            {t('engines.sherpa.numThreadsHint')}
          </p>
        </div>
        <Select value={String(numThreads)} onValueChange={handleThreadsChange}>
          <SelectTrigger className="w-24">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {THREAD_OPTIONS.map((n) => (
              <SelectItem key={n} value={n}>
                {n}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {hasFunasr && (
        <div className="flex items-center justify-between gap-3">
          <div className="min-w-0">
            <Label htmlFor="sherpa-itn" className="text-sm">
              {t('engines.sherpa.itn')}
            </Label>
            <p className="text-xs text-muted-foreground">
              {t('engines.sherpa.itnHint')}
            </p>
            <p className="mt-0.5 text-xs text-muted-foreground">
              {t('engines.sherpa.itnFunasrOnly')}
            </p>
          </div>
          <Switch
            id="sherpa-itn"
            checked={useItn}
            onCheckedChange={handleItnChange}
          />
        </div>
      )}
    </div>
  );
};

/**
 * sherpa System engine merge management panel.
 *
 * All engines share the same sherpa-onnx Native runtime (Already built into the app), The difference is only in models with a small number of parameters.
 * The runtime library is built-in, so installation detection is no longer required.: Status only view "Has the model been downloaded?".
 * The one-time declaration at the top that the runtime library has been built in; The following is divided by model family (Model list only);
 * All advanced settings (Number of threads + ITN) Merge into a single place at the bottom.
 * any model is not installed, the default fold will collapse to converge the vertical length.
 */
const SherpaEngineGroupPanel: React.FC<SherpaEngineGroupPanelProps> = ({
  runtime,
  families,
  systemInfo,
  systemInfoLoaded,
  globalDownloading,
  onUpdate,
}) => {
  const { t } = useTranslation('resources');
  const anyReady = families.some((f) => f.modelsReady);

  // Built-in runtime, None "Not installed" state: only distinguish "Available" with "Need to download model".
  const familyBadge = (f: SherpaFamily) =>
    f.modelsReady ? (
      <Badge variant="outline" className="border-success/40 text-success">
        {t('engines.statusAvailable')}
      </Badge>
    ) : (
      <Badge variant="outline" className="border-primary/40 text-primary">
        {t(`engines.${f.engine}.needsModels`)}
      </Badge>
    );

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t('engines.sherpa.desc')}
      </p>

      {/* Shared runtime library card: The same built-in runtime library for all families, always ready, Only this place */}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-muted/60 p-3">
        <CheckCircle2 className="h-4 w-4 shrink-0 text-success" />
        <span className="text-sm">{t('engines.sherpa.builtinRuntime')}</span>
        {runtime.libStatus?.version && (
          <span className="text-xs text-muted-foreground">
            {t('engines.sherpa.installedVersion', {
              version: runtime.libStatus.version,
            })}
          </span>
        )}
      </div>

      {!anyReady && (
        <p className="text-xs text-muted-foreground">
          {t('engines.sherpa.needsModels')}
        </p>
      )}

      {/* Different ethnic groups: Model list only (Reuse ModelLibrarySection download/import/Delete/Change path) */}
      <div className="space-y-3">
        {families.map((f, index) => (
          <Collapsible
            key={f.engine}
            defaultOpen={f.modelsReady || (!anyReady && index === 0)}
            className="rounded-lg bg-card"
          >
            <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2.5 text-left">
              <EngineIcon engine={f.engine} className="h-4 w-4 shrink-0" />
              <span className="text-sm font-medium">
                {t(`engines.${f.engine}.name`)}
              </span>
              {familyBadge(f)}
              <ChevronDown className="ml-auto h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="border-t p-3">
                <ModelLibrarySection
                  engine={f.engine}
                  systemInfo={systemInfo}
                  systemInfoLoaded={systemInfoLoaded}
                  globalDownloading={globalDownloading}
                  onUpdate={onUpdate}
                />
              </div>
            </CollapsibleContent>
          </Collapsible>
        ))}

        {/* role separation is all ASR Optional post-processing capability for both engines, Does not belong to a model family. */}
        <Collapsible
          defaultOpen={systemInfo.speakerDiarizationModelInstalled === true}
          className="rounded-lg bg-card"
        >
          <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2.5 text-left">
            <Users className="h-4 w-4 shrink-0 text-muted-foreground" />
            <span className="text-sm font-medium">
              {t('engines.speakerDiarization.name')}
            </span>
            {systemInfo.speakerDiarizationModelInstalled ? (
              <Badge
                variant="outline"
                className="border-success/40 text-success"
              >
                {t('engines.statusAvailable')}
              </Badge>
            ) : (
              <Badge
                variant="outline"
                className="border-primary/40 text-primary"
              >
                {t('engines.speakerDiarization.needsModel')}
              </Badge>
            )}
            <ChevronDown className="ml-auto h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="border-t p-3">
              <p className="mb-3 text-xs text-muted-foreground">
                {t('engines.speakerDiarization.desc')}
              </p>
              <SpeakerDiarizationModelSection
                globalDownloading={globalDownloading}
                onUpdate={onUpdate}
              />
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>

      {/* Combined advanced settings: Number of threads (Unification of all ethnic groups)+ ITN (only FunASR) */}
      <Collapsible className="rounded-lg bg-card">
        <CollapsibleTrigger className="group flex w-full items-center gap-2 px-3 py-2.5 text-left">
          <Settings2 className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span className="text-sm font-medium">
            {t('engines.sherpa.advanced')}
          </span>
          <ChevronDown className="ml-auto h-4 w-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <SherpaAdvancedSettings
            hasFunasr={families.some((f) => f.engine === 'funasr')}
          />
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
};

export default SherpaEngineGroupPanel;
