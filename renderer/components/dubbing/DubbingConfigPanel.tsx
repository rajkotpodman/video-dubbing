/**
 * Left-column configuration (settings only; primary actions are in DubbingActionBar on the right end of the file bar):
 * Voice settings (engine/voice/speed) -> Export settings (output mode/format/background audio) -> Advanced options (collapsed).
 * Embeds the clone voice creation wizard entry when a cloning engine (zipvoice) has no voices.
 */
import React, { useState } from 'react';
import { useTranslation } from 'next-i18next';
import { Button } from '@/components/ui/button';
import { Slider } from '@/components/ui/slider';
import { Switch } from '@/components/ui/switch';
import { Separator } from '@/components/ui/separator';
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
import {
  Volume2,
  Loader2,
  Square,
  AlertTriangle,
  Mic2,
  ChevronDown,
} from 'lucide-react';
import type { UseDubbingReturn } from '../../hooks/useDubbing';
import type {
  DubbingBackgroundMode,
  DubbingOutputMode,
  DubbingOverlapMode,
} from '../../../types/dubbing';
import CloneVoiceWizard from '../voiceClone/CloneVoiceWizard';
import DubbingLanguageSelect from './DubbingLanguageSelect';
import VoiceLibrary from './VoiceLibrary';
import { ttsBaseLanguage } from '../../../types/ttsLanguage';

export default function DubbingConfigPanel({ dub }: { dub: UseDubbingReturn }) {
  const { t } = useTranslation('dubbing');
  const { t: cloneT } = useTranslation('voiceClone');
  const { t: commonT } = useTranslation('common');
  const [wizardOpen, setWizardOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const {
    engineOptions,
    activeEngine,
    activeVoice,
    activeVoiceLang,
    speechLanguage,
    autoSpeechLanguage,
    unsupportedLanguage,
    config,
    updateConfig,
    refreshEngines,
    previewVoice,
    previewing,
    running,
    exporting,
    videoPath,
    mediaIsAudio,
    summary,
  } = dub;

  // A bilingual voice can speak both languages, but its accent can differ.
  const crossLingual =
    !!activeVoiceLang &&
    !!speechLanguage &&
    ttsBaseLanguage(activeVoiceLang) !== ttsBaseLanguage(speechLanguage);
  const langName = (l: string) =>
    commonT(`language.${ttsBaseLanguage(l)}`, { defaultValue: l });

  const disabled =
    running ||
    exporting ||
    dub.loading ||
    dub.sessionLocked ||
    !!dub.configRecovery ||
    dub.speakerUpdating ||
    !dub.configReady;
  // No media or audio-only media (no video stream): can only export audio-only.
  const outputLocked = !videoPath || mediaIsAudio;
  const effectiveOutput: DubbingOutputMode = outputLocked
    ? 'audioOnly'
    : config.output;

  // Advanced options contain conditional items (concurrency / clone quality / overlap) and always include overlong handling and shifted subtitles.
  return (
    <div className="space-y-4 p-4">
      {/* ── Voice Settings ── */}
      <p className="label-caps">{t('groupVoice')}</p>

      {/* Engine */}
      <div className="space-y-1.5">
        <label className="text-sm font-medium">{t('engine')}</label>
        <Select
          value={activeEngine?.key ?? ''}
          onValueChange={(v) => updateConfig({ engineKey: v, voice: '' })}
          disabled={disabled}
        >
          <SelectTrigger aria-label={t('engine')}>
            <SelectValue placeholder={t('engineEmpty')} />
          </SelectTrigger>
          <SelectContent>
            {engineOptions.map((o) => (
              <SelectItem key={o.key} value={o.key} disabled={!o.ready}>
                {o.kind === 'local' ? '💻 ' : '☁️ '}
                {o.label}
                {o.unstable ? ` · ${t('unstableTag')}` : ''}
                {!o.ready ? ` · ${t('notReady')}` : ''}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {config.engineKey && !activeEngine && (
          <p role="alert" className="break-words text-xs text-destructive">
            {t('savedEngineUnavailable', { engine: config.engineKey })}
          </p>
        )}
        {engineOptions.filter((o) => o.ready).length === 0 && (
          <p className="text-xs text-muted-foreground">{t('noEngineHint')}</p>
        )}
        {activeEngine?.unstable && (
          <p className="flex items-start gap-1 text-xs text-warning">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            {t('edgeUnstableHint')}
          </p>
        )}
      </div>

      <div className="space-y-1.5">
        <label className="text-sm font-medium">{commonT('ttsLanguage')}</label>
        <DubbingLanguageSelect
          value={config.language}
          onChange={(language) => updateConfig({ language })}
          resolved={autoSpeechLanguage}
          disabled={disabled}
        />
        {unsupportedLanguage && (
          <p role="alert" className="text-xs text-destructive">
            {commonT('ttsLanguageUnsupported', {
              language: unsupportedLanguage,
            })}
          </p>
        )}
        {activeEngine?.kind === 'cloud' &&
          config.language &&
          config.language !== 'auto' && (
            <p className="text-xs text-muted-foreground">
              {commonT('ttsLanguageCloud')}
            </p>
          )}
      </div>

      {/* Voice + Preview */}
      <div className="space-y-1.5">
        <label className="text-sm font-medium">{t('voice')}</label>
        <div className="flex items-center gap-1.5">
          <VoiceLibrary
            dub={dub}
            label={t('voice')}
            value={activeVoice}
            onSelect={(v) => updateConfig({ voice: v })}
            disabled={disabled || !activeEngine}
            className="flex-1"
          />
          <Button
            variant="outline"
            size="icon"
            className="shrink-0"
            title={t(previewing ? 'stopPreview' : 'previewVoice')}
            aria-label={t(previewing ? 'stopPreview' : 'previewVoice')}
            disabled={disabled || !activeVoice || !!unsupportedLanguage}
            onClick={() => (previewing ? dub.stopPreview() : previewVoice())}
          >
            {previewing ? (
              dub.previewLoading ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Square className="h-4 w-4" />
              )
            ) : (
              <Volume2 className="h-4 w-4" />
            )}
          </Button>
        </div>
        {activeEngine && config.voice && !activeVoice && (
          <p role="alert" className="break-words text-xs text-destructive">
            {t('savedVoiceUnavailable', { voice: config.voice })}
          </p>
        )}
        {/* Clone engine: voices are "My Voices"; empty state and additions enter the wizard from here */}
        {activeEngine?.cloneOnly && (
          <Button
            variant="outline"
            size="sm"
            className="w-full gap-1.5"
            disabled={disabled}
            onClick={() => setWizardOpen(true)}
          >
            <Mic2 className="h-3.5 w-3.5" />
            {cloneT('createVoice')}
          </Button>
        )}
        {/* Cross-lingual cloning expectation tip (synthesis works, but prosody retains the source voice's accent) */}
        {crossLingual && !unsupportedLanguage && (
          <p className="flex items-start gap-1 text-xs text-warning">
            <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" />
            {commonT('ttsVoiceLanguageMismatch', {
              voiceLang: langName(activeVoiceLang!),
              textLang: langName(speechLanguage!),
            })}
          </p>
        )}
      </div>

      {/* Overall speaking speed */}
      <div className="space-y-1.5">
        <label className="flex items-center justify-between text-sm font-medium">
          {t('globalSpeed')}
          <span className="tabular-nums text-muted-foreground">
            {config.globalSpeed.toFixed(2)}x
          </span>
        </label>
        <Slider
          aria-label={t('globalSpeed')}
          min={0.5}
          max={2}
          step={0.05}
          value={[config.globalSpeed]}
          onValueChange={([v]) => updateConfig({ globalSpeed: v })}
          disabled={disabled}
        />
      </div>

      <Separator />

      {/* ── Export settings ── */}
      <p className="label-caps">{t('groupExport')}</p>

      {/* Output form */}
      <div className="space-y-1.5">
        <label className="text-sm font-medium">{t('outputMode')}</label>
        <Select
          value={effectiveOutput}
          onValueChange={(v) =>
            updateConfig({ output: v as DubbingOutputMode })
          }
          disabled={disabled || outputLocked}
        >
          <SelectTrigger aria-label={t('outputMode')}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="audioOnly">{t('outputAudioOnly')}</SelectItem>
            <SelectItem value="replaceTrack" disabled={outputLocked}>
              {t('outputReplace')}
            </SelectItem>
            <SelectItem value="mixTrack" disabled={outputLocked}>
              {t('outputMix')}
            </SelectItem>
            <SelectItem value="addTrack" disabled={outputLocked}>
              {t('outputAddTrack')}
            </SelectItem>
          </SelectContent>
        </Select>
        {outputLocked && (
          <p className="text-xs text-muted-foreground">
            {t('outputLockedHint')}
          </p>
        )}
      </div>

      {effectiveOutput === 'audioOnly' && (
        <div className="space-y-1.5">
          <label className="text-sm font-medium">{t('audioFormat')}</label>
          <Select
            value={config.audioFormat}
            onValueChange={(v) =>
              updateConfig({ audioFormat: v as 'wav' | 'mp3' })
            }
            disabled={disabled}
          >
            <SelectTrigger aria-label={t('audioFormat')}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="wav">WAV</SelectItem>
              <SelectItem value="mp3">MP3</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}

      {/* Background audio (applies to video output only) */}
      {effectiveOutput !== 'audioOnly' && (
        <div className="space-y-1.5">
          <label className="text-sm font-medium">{t('background')}</label>
          <Select
            value={config.background}
            onValueChange={(v) =>
              updateConfig({ background: v as DubbingBackgroundMode })
            }
            disabled={disabled}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="mute">{t('backgroundMute')}</SelectItem>
              <SelectItem value="duck">{t('backgroundDuck')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      )}

      <Separator />

      {/* ── Advanced options (collapsed by default) ── */}
      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <CollapsibleTrigger className="-mx-2 flex w-full items-center justify-between rounded px-2 py-2 hover:bg-muted/50">
          <span className="label-caps">{t('groupAdvanced')}</span>
          <ChevronDown
            className={`h-4 w-4 transition-transform ${advancedOpen ? 'rotate-180' : ''}`}
          />
        </CollapsibleTrigger>
        <CollapsibleContent className="space-y-4 pt-2">
          {/* Local parallel synthesis (local engines only): one resident model in memory per worker */}
          {activeEngine?.kind === 'local' && (
            <div className="space-y-1.5">
              <label className="text-sm font-medium">
                {t('localConcurrency')}
              </label>
              <Select
                value={String(config.localConcurrency ?? 1)}
                onValueChange={(v) =>
                  updateConfig({ localConcurrency: Number(v) })
                }
                disabled={disabled}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="1">{t('localConcurrency1')}</SelectItem>
                  <SelectItem value="2">2</SelectItem>
                  <SelectItem value="3">3</SelectItem>
                </SelectContent>
              </Select>
              {(config.localConcurrency ?? 1) > 1 && (
                <p className="text-xs text-muted-foreground">
                  {t('localConcurrencyHint')}
                </p>
              )}
            </div>
          )}

          {/* Clone quality tier (clone engines only) */}
          {activeEngine?.cloneOnly && (
            <div className="space-y-1.5">
              <label className="text-sm font-medium">{t('cloneQuality')}</label>
              <Select
                value={config.cloneQuality ?? 'standard'}
                onValueChange={(v) =>
                  updateConfig({ cloneQuality: v as 'standard' | 'high' })
                }
                disabled={disabled}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="standard">
                    {t('cloneQualityStandard')}
                  </SelectItem>
                  <SelectItem value="high">{t('cloneQualityHigh')}</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {t('cloneQualityHint')}
              </p>
            </div>
          )}

          {/* Overlap handling mode: shown only when session has overlapping cues (shift is default, mix is multi-track) */}
          {summary.overlap > 0 && (
            <div className="space-y-1.5">
              <label className="text-sm font-medium">{t('overlapMode')}</label>
              <Select
                value={config.overlapMode ?? 'shift'}
                onValueChange={(v) =>
                  updateConfig({ overlapMode: v as DubbingOverlapMode })
                }
                disabled={disabled}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="shift">{t('overlapShift')}</SelectItem>
                  <SelectItem value="mix">{t('overlapMix')}</SelectItem>
                </SelectContent>
              </Select>
              <p className="text-xs text-muted-foreground">
                {t('overlapModeHint', { count: summary.overlap })}
              </p>
            </div>
          )}

          {/* Delayed subtitles */}
          <div className="flex items-center justify-between">
            <label className="text-sm font-medium">
              {t('exportShiftedSubtitle')}
            </label>
            <Switch
              aria-label={t('exportShiftedSubtitle')}
              checked={config.exportShiftedSubtitle}
              onCheckedChange={(v) =>
                updateConfig({ exportShiftedSubtitle: v })
              }
              disabled={disabled}
            />
          </div>
        </CollapsibleContent>
      </Collapsible>

      {/* Create Clone Voice Wizard (entry for clone engines) */}
      <CloneVoiceWizard
        open={wizardOpen}
        onOpenChange={setWizardOpen}
        onCreated={(voice) => {
          refreshEngines();
          updateConfig({ voice: voice.id });
        }}
      />
    </div>
  );
}
