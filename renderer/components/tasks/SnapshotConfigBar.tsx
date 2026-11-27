/**
 * Read-only configuration summary bar for wizard tasks: task configuration is locked to the creation-time snapshot,
 * so this displays the actual active parameters from the snapshot (including dubbing/compose stages and manual gates),
 * replacing the editable InlineConfigBar to avoid misleading users with editable global settings unrelated to this task.
 */
import React, { useMemo } from 'react';
import {
  AlertCircle,
  ArrowRight,
  AudioLines,
  Diamond,
  FileText,
  Film,
  Lock,
  Users,
} from 'lucide-react';
import { isParakeetLanguageMismatch } from '../../../types/parakeet';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { isSubtitleFile } from 'lib/utils';
import type { TaskTypeDef } from 'lib/taskTypes';
import { useTtsEngineOptions } from 'hooks/useTtsEngineOptions';
import { useCustomLanguages } from 'hooks/useCustomLanguages';
import { useTranslation } from 'next-i18next';
import { useGlossaries } from 'hooks/useGlossaries';
import { getCustomLanguageName } from '../../../types/language';
import { isTaskSnapshotTranslationEnabled } from '../../../types/taskSnapshot';
import { resolveSubtitleOutputFormats } from '../../../types/subtitleOutput';
import { FOLLOW_TRANSLATION_PROVIDER } from '../../../types/summaryPrompt';

interface Provider {
  id: string;
  name: string;
  [key: string]: any;
}

interface SnapshotConfigBarProps {
  /** Task configuration snapshot (IFormData, including dub/compose/gates) */
  snapshot: any;
  files: any[];
  typeDef: TaskTypeDef;
  providers: Provider[];
  asrProviders?: Provider[];
}

function SummaryItem({
  label,
  value,
}: {
  label: string;
  value: React.ReactNode;
}) {
  return (
    <div className="flex items-center gap-1.5 min-w-0">
      <span className="text-xs text-muted-foreground whitespace-nowrap">
        {label}
      </span>
      <span className="truncate text-xs font-medium">{value}</span>
    </div>
  );
}

const SnapshotConfigBar: React.FC<SnapshotConfigBarProps> = ({
  snapshot,
  files,
  typeDef,
  providers,
  asrProviders,
}) => {
  const { t } = useTranslation('tasks');
  const { t: tHome } = useTranslation('home');
  const { t: tCommon } = useTranslation('common');
  const { engineOptions } = useTtsEngineOptions();
  const customLanguages = useCustomLanguages();
  const { glossaries } = useGlossaries();

  // Whether there are files that actually need transcription (subtitle inputs and files with paired subtitles skip transcription)
  const needsTranscription = files.length
    ? files.some(
        (f: any) =>
          !isSubtitleFile(f?.filePath || '') && !f?.providedSubtitlePath,
      )
    : typeDef.accepts === 'media';

  const translateOn = isTaskSnapshotTranslationEnabled(
    snapshot,
    typeDef.hasTranslate,
  );

  const languageLabel = (value?: string) => {
    if (!value) return '';
    if (value === 'auto') return tHome('autoRecognition');
    const customName = getCustomLanguageName(value, customLanguages);
    if (customName) return `${customName} (${value})`;
    return tCommon(`language.${value}`, { defaultValue: value });
  };

  const modelValue = useMemo(() => {
    if (!snapshot?.model) return '';
    if (snapshot.transcriptionEngine === 'cloud') {
      const instance = (asrProviders ?? []).find(
        (p) => p.id === snapshot.asrProviderId,
      );
      const name = instance?.name || tCommon('engineBadge.cloud');
      return `${name} · ${snapshot.model}`;
    }
    const engineName = snapshot.transcriptionEngine
      ? tCommon(`engineBadge.${snapshot.transcriptionEngine}`, {
          defaultValue: snapshot.transcriptionEngine,
        })
      : '';
    return engineName ? `${engineName} · ${snapshot.model}` : snapshot.model;
  }, [snapshot, asrProviders, tCommon]);

  const providerValue = useMemo(() => {
    if (!translateOn) return '';
    const provider = providers.find((p) => p.id === snapshot.translateProvider);
    if (!provider) return snapshot.translateProvider;
    return tCommon(`provider.${provider.name}`, {
      defaultValue: provider.name,
    });
  }, [translateOn, providers, snapshot, tCommon]);

  const styleValue = useMemo(() => {
    switch (snapshot?.translateContent) {
      case 'onlyTranslate':
        return tHome('onlyOutputTranslationSubtitle');
      case 'sourceAndTranslate':
        return tHome('sourceAndTranslate');
      case 'translateAndSource':
        return tHome('translateAndSource');
      default:
        return '';
    }
  }, [snapshot, tHome]);

  const dubValue = useMemo(() => {
    const dub = snapshot?.dub;
    if (!dub) return '';
    const key =
      dub.engine?.kind === 'local'
        ? `local:${dub.engine.modelId}`
        : `cloud:${dub.engine?.providerId}`;
    const option = engineOptions.find((o) => o.key === key);
    const engineLabel =
      option?.label || dub.engine?.modelId || dub.engine?.providerId || '';
    const voiceLabel =
      option?.voices.find((v) => v.id === dub.voice)?.label || dub.voice || '';
    const parts = [engineLabel, voiceLabel].filter(Boolean);
    const speed = Number(dub.globalSpeed || 1);
    if (speed !== 1) parts.push(`${speed}x`);
    return parts.join(' · ');
  }, [snapshot, engineOptions]);

  const composeValue = useMemo(() => {
    const compose = snapshot?.compose;
    if (!compose?.subtitle) return '';
    if (compose.subtitle === 'soft') return t('snapshotBar.composeSoft');
    if (compose.subtitle === 'none') return t('snapshotBar.composeNone');
    // Hardcoded subtitle burn-in: append style name / video quality / hardware acceleration (creation-time choices recorded in snapshot)
    const parts = [t('snapshotBar.composeHard')];
    if (compose.styleName) parts.push(compose.styleName);
    if (compose.videoQuality) {
      const qualityKey =
        compose.videoQuality === 'original'
          ? 'snapshotBar.qualityOriginal'
          : compose.videoQuality === 'high'
            ? 'snapshotBar.qualityHigh'
            : 'snapshotBar.qualityStandard';
      parts.push(t(qualityKey));
    }
    if (compose.encoderMode === 'hardware') {
      parts.push(t('snapshotBar.encoderHardware'));
    }
    return parts.join(' · ');
  }, [snapshot, t]);

  const manualGates = useMemo(() => {
    const list: string[] = [];
    if (snapshot?.gates?.subtitle === 'manual') list.push(t('gate.subtitle'));
    if (snapshot?.dub && snapshot?.gates?.dubbing === 'manual') {
      list.push(t('gate.dubbing'));
    }
    return list;
  }, [snapshot, t]);

  // AI subtitle refinement (openspec: add-ai-subtitle-refine): enabled passes + resolved provider
  const refineValue = useMemo(() => {
    const seg = snapshot?.aiSegmentation === true;
    const corr = snapshot?.aiCorrection === true;
    if (!seg && !corr) return '';
    const parts: string[] = [];
    if (seg) parts.push(t('refine.summary.segmentation'));
    if (corr) parts.push(t('refine.summary.correction'));
    const setting = snapshot?.refineProvider || 'follow-translation';
    const target =
      setting === 'follow-translation'
        ? providers.find((p) => p.id === snapshot?.translateProvider)
        : providers.find((p) => p.id === setting);
    if (target?.name) {
      parts.push(
        tCommon(`provider.${target.name}`, { defaultValue: target.name }),
      );
    }
    return parts.join(' · ');
  }, [snapshot, providers, t, tCommon]);

  return (
    <div className="flex flex-col gap-1.5 w-full">
      <div className="flex items-center justify-between gap-3 rounded-lg border bg-muted/30 px-3 py-2 w-full overflow-x-auto">
        {/* Left-side core pipeline read-only summary */}
        <div className="flex items-center gap-2.5 shrink-0 flex-nowrap">
          <div className="flex items-center gap-1.5 shrink-0">
            <SummaryItem
              label={t('configBar.format')}
              value={resolveSubtitleOutputFormats(snapshot)
                .map((format) => format.toUpperCase())
                .join(' + ')}
            />
            <TooltipProvider>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className="flex flex-none cursor-default items-center text-muted-foreground">
                    <Lock className="h-3.5 w-3.5" />
                  </span>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="max-w-[320px]">
                  {t('snapshotBar.fixedTip')}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          </div>

          {needsTranscription && modelValue && (
            <SummaryItem label={t('configBar.model')} value={modelValue} />
          )}

          {snapshot?.sourceLanguage && (
            <SummaryItem
              label={
                needsTranscription
                  ? t('configBar.sourceLanguage')
                  : t('configBar.subtitleSourceLanguage')
              }
              value={languageLabel(snapshot.sourceLanguage)}
            />
          )}

          {translateOn && (
            <>
              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-muted-foreground/50" />
              {snapshot?.targetLanguage && (
                <SummaryItem
                  label={t('configBar.targetLanguage')}
                  value={languageLabel(snapshot.targetLanguage)}
                />
              )}
              {providerValue && (
                <SummaryItem
                  label={t('configBar.provider')}
                  value={providerValue}
                />
              )}
              {styleValue && (
                <SummaryItem label={t('configBar.style')} value={styleValue} />
              )}
              <SummaryItem
                label={t('configBar.glossary')}
                value={(() => {
                  const rawIds = snapshot?.glossaryIds;
                  if (!Array.isArray(rawIds)) {
                    return t('configBar.glossaryAllEnabled');
                  }
                  if (rawIds.length === 0) return t('configBar.glossaryNone');
                  const selected = glossaries.filter((glossary) =>
                    rawIds.includes(glossary.id),
                  );
                  if (selected.length === 1) return selected[0].name;
                  return t('configBar.glossaryCount', {
                    count: selected.length || rawIds.length,
                  });
                })()}
              />
              {snapshot?.generateSummary === true && (
                <SummaryItem
                  label={t('configBar.generateSummary')}
                  value={(() => {
                    const setting =
                      snapshot?.summaryProvider || FOLLOW_TRANSLATION_PROVIDER;
                    const following = setting === FOLLOW_TRANSLATION_PROVIDER;
                    const target = following
                      ? providers.find(
                          (p) => p.id === snapshot?.translateProvider,
                        )
                      : providers.find((p) => p.id === setting);
                    if (!target?.name) return t('configBar.summaryFollowLabel');
                    const name = tCommon(`provider.${target.name}`, {
                      defaultValue: target.name,
                    });
                    return following
                      ? `${name}${t('configBar.summaryFollowHint')}`
                      : name;
                  })()}
                />
              )}
            </>
          )}
        </div>

        {/* Right-side extended stages and capability badges */}
        <div className="flex items-center gap-2 shrink-0 ml-auto flex-nowrap">
          {needsTranscription && snapshot?.useEmbeddedSubtitles === false && (
            <SummaryItem
              label={t('configBar.embeddedSubtitles')}
              value={t('snapshotBar.forceTranscription')}
            />
          )}

          {needsTranscription && refineValue && (
            <SummaryItem label={t('stage.refine')} value={refineValue} />
          )}

          {needsTranscription && snapshot?.speakerDiarization === true && (
            <SummaryItem
              label={t('speakerDiarization.summaryLabel')}
              value={
                <span className="flex items-center gap-1">
                  <Users className="h-3 w-3 flex-none text-muted-foreground" />
                  {snapshot?.speakerDiarizationCount >= 2
                    ? t('speakerDiarization.summaryKnown', {
                        count: snapshot.speakerDiarizationCount,
                      })
                    : t('speakerDiarization.summaryAuto')}
                  {' · '}
                  {t(
                    snapshot?.speakerDiarizationEmbedInSubtitle === true
                      ? 'speakerDiarization.summaryEmbedded'
                      : 'speakerDiarization.summaryMetadataOnly',
                  )}
                </span>
              }
            />
          )}

          {needsTranscription && snapshot?.manuscriptPath && (
            <SummaryItem
              label={t('manuscript.label')}
              value={
                <span
                  className="flex min-w-0 items-center gap-1"
                  title={snapshot.manuscriptPath}
                >
                  <FileText className="h-3 w-3 flex-none text-muted-foreground" />
                  <span className="truncate">
                    {snapshot.manuscriptName ||
                      String(snapshot.manuscriptPath).split(/[\\/]/).pop()}
                  </span>
                </span>
              }
            />
          )}

          {snapshot?.dub && dubValue && (
            <SummaryItem
              label={t('stage.dubbing')}
              value={
                <span className="flex items-center gap-1">
                  <AudioLines className="h-3 w-3 flex-none text-muted-foreground" />
                  {dubValue}
                </span>
              }
            />
          )}

          {snapshot?.compose && composeValue && (
            <SummaryItem
              label={t('stage.compose')}
              value={
                <span className="flex items-center gap-1">
                  <Film className="h-3 w-3 flex-none text-muted-foreground" />
                  {composeValue}
                </span>
              }
            />
          )}

          {manualGates.map((gate) => (
            <span
              key={gate}
              className="flex items-center gap-1 rounded-full border border-border bg-muted px-2 py-0.5 text-[11px] font-medium text-muted-foreground"
            >
              <Diamond className="h-3 w-3" />
              {gate}
            </span>
          ))}
        </div>
      </div>

      {needsTranscription &&
        snapshot?.transcriptionEngine === 'parakeet' &&
        isParakeetLanguageMismatch(snapshot.model, snapshot.sourceLanguage) && (
          <p
            role="status"
            className="flex items-start gap-1.5 break-words text-xs text-muted-foreground px-1"
          >
            <AlertCircle className="h-4 w-4 shrink-0" />
            {t('parakeet.languageMismatch', {
              model: snapshot.model,
              language: snapshot.sourceLanguage,
            })}
          </p>
        )}
    </div>
  );
};

export default SnapshotConfigBar;
