/**
 * Output action bar (NLE layout bottom horizontal bar): output mode segmented control + video quality + path + generate button.
 * Progress/success/error status is presented by the floating overlay in the preview area.
 */

import React from 'react';
import { useTranslation } from 'next-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { HelpHint } from '@/components/HelpHint';
import {
  Loader2,
  Play,
  FolderOpen,
  Flame,
  Layers,
  Cpu,
  Zap,
  Replace,
  Blend,
  ListPlus,
} from 'lucide-react';
import type {
  MergeStatus,
  MergeOutputMode,
  VideoQuality,
  EncoderMode,
  HwAccelInfo,
  SubtitleStyle,
} from '../../../types/subtitleMerge';
import type { AudioTrackMode } from './hooks/useSubtitleMerge';

interface MergeButtonProps {
  disabled?: boolean;
  invalidStyleFields?: (keyof SubtitleStyle)[];
  hasOriginalAudio?: boolean;
  outputPath: string | null;
  outputMode: MergeOutputMode;
  softContainer: 'mkv' | 'mp4';
  onSoftContainerChange: (container: 'mkv' | 'mp4') => void;
  videoQuality: VideoQuality;
  /** Effective encoding mode (prefers hardware, but upstream falls back to CPU when hardware is unavailable) */
  encoderMode: EncoderMode;
  /** Hardware encoder detection result (null = detecting) */
  hwAccelInfo: HwAccelInfo | null;
  /** Whether a hardware encoding failure occurred in this session and automatically fell back to CPU */
  hwFallbackOccurred?: boolean;
  /** Selected dubbing track (shows track mode controls) */
  hasAudioTrack?: boolean;
  /** Track merge mode */
  audioTrackMode?: AudioTrackMode;
  /** Job queued: number of jobs ahead */
  queuedAhead?: number;
  status: MergeStatus;
  canMerge: boolean;
  /** Files are ready but no output path is selected: inline action bar prompt */
  needsOutputPath?: boolean;
  onSelectOutputPath: () => void;
  onOutputModeChange: (mode: MergeOutputMode) => void;
  onVideoQualityChange: (quality: VideoQuality) => void;
  onEncoderModeChange: (mode: EncoderMode) => void;
  onAudioTrackModeChange?: (mode: AudioTrackMode) => void;
  onStartMerge: () => void;
}

export default function MergeButton({
  disabled = false,
  invalidStyleFields = [],
  hasOriginalAudio,
  outputPath,
  outputMode,
  softContainer,
  onSoftContainerChange,
  videoQuality,
  encoderMode,
  hwAccelInfo,
  hwFallbackOccurred = false,
  hasAudioTrack = false,
  audioTrackMode = 'replace',
  queuedAhead = 0,
  status,
  canMerge,
  needsOutputPath = false,
  onSelectOutputPath,
  onOutputModeChange,
  onVideoQualityChange,
  onEncoderModeChange,
  onAudioTrackModeChange,
  onStartMerge,
}: MergeButtonProps) {
  const { t } = useTranslation('subtitleMerge');
  const isProcessing = status === 'processing';
  // Video quality only applies to hardcode subtitle burning; soft muxing is a lossless stream copy and does not require this option
  const isHardcode = outputMode === 'hardcode';
  // Encoding mode only applies to hardcode burning; hide the entire control on Linux (platform not supported).
  // Before the probe returns (null), pre-hide on Linux based on platform check to avoid flashing.
  const isLinux =
    typeof window !== 'undefined' && window.ipc?.platform === 'linux';
  const platformSupportsHw = hwAccelInfo
    ? hwAccelInfo.platformSupported
    : !isLinux;
  const hwAvailable = Boolean(hwAccelInfo?.available);
  const showEncoderControl = isHardcode && platformSupportsHw;
  // Hardware option tooltip: available (includes encoder name + size trade-off) / detecting / unavailable reason
  const hwOptionTooltip = hwAccelInfo
    ? hwAvailable
      ? t('encoderModeHardwareDesc', {
          encoder: hwAccelInfo.encoderLabel,
        })
      : t('encoderModeUnavailable')
    : t('encoderModeDetecting');
  const qualityOptions: Array<{ value: VideoQuality; label: string }> = [
    { value: 'original', label: t('videoQualityOriginal') },
    { value: 'high', label: t('videoQualityHigh') },
    { value: 'standard', label: t('videoQualityStandard') },
  ];

  const modeOptions: Array<{
    value: MergeOutputMode;
    icon: React.ReactNode;
    title: string;
    desc: string;
  }> = [
    {
      value: 'hardcode',
      icon: <Flame className="h-3.5 w-3.5" />,
      title: t('outputModeHardcode'),
      desc: t('outputModeHardcodeDesc'),
    },
    {
      value: 'softmux',
      icon: <Layers className="h-3.5 w-3.5" />,
      title: t('outputModeSoftmux'),
      desc: t('outputModeSoftmuxDesc'),
    },
  ];

  const audioModeOptions: Array<{
    value: AudioTrackMode;
    icon: React.ReactNode;
    title: string;
    desc: string;
  }> = [
    {
      value: 'replace',
      icon: <Replace className="h-3.5 w-3.5" />,
      title: t('audioModeReplace'),
      desc: t('audioModeReplaceDesc'),
    },
    {
      value: 'mix',
      icon: <Blend className="h-3.5 w-3.5" />,
      title: t('audioModeMix'),
      desc: t('audioModeMixDesc'),
    },
    {
      value: 'addTrack',
      icon: <ListPlus className="h-3.5 w-3.5" />,
      title: t('audioModeAddTrack'),
      desc: t('audioModeAddTrackDesc'),
    },
  ];
  // MKV container constraint hint: output is forced to MKV when soft-muxing or using dual audio tracks
  const showMkvHint = hasAudioTrack && audioTrackMode === 'addTrack';

  return (
    <TooltipProvider>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        {/* Output mode: segmented control (description tooltips) */}
        <div className="flex h-8 flex-none items-stretch gap-0.5 rounded-md bg-muted p-0.5">
          {modeOptions.map((option) => {
            const active = outputMode === option.value;
            return (
              <Tooltip key={option.value}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    disabled={disabled || isProcessing}
                    onClick={() => onOutputModeChange(option.value)}
                    className={`flex items-center gap-1.5 rounded-[5px] px-2.5 text-xs transition-colors disabled:opacity-50 ${
                      active
                        ? 'bg-card font-semibold text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    {option.icon}
                    {option.title}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">{option.desc}</TooltipContent>
              </Tooltip>
            );
          })}
        </div>

        {!isHardcode && (
          <Select
            value={showMkvHint ? 'mkv' : softContainer}
            onValueChange={onSoftContainerChange}
            disabled={disabled || isProcessing || showMkvHint}
          >
            <SelectTrigger
              className="h-8 w-24 text-xs"
              aria-label={t('softContainer')}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="mkv">MKV</SelectItem>
              <SelectItem value="mp4">MP4</SelectItem>
            </SelectContent>
          </Select>
        )}

        {/* Export quality (only applies to hardcode subtitle burning) */}
        {isHardcode && (
          <div className="flex flex-none items-center gap-1.5">
            <Label className="text-xs text-muted-foreground">
              {t('videoQuality')}
            </Label>
            <HelpHint text={t('videoQualityHint')} />
            <Select
              value={videoQuality}
              onValueChange={(v) => onVideoQualityChange(v as VideoQuality)}
              disabled={disabled || isProcessing}
            >
              <SelectTrigger className="w-[112px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {qualityOptions.map((option) => (
                  <SelectItem key={option.value} value={option.value}>
                    {option.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}

        {/* Encoding mode (only applies to hardcode subtitle burning; hidden on Linux) */}
        {showEncoderControl && (
          <div className="flex flex-none items-center gap-1.5">
            <Label className="text-xs text-muted-foreground">
              {t('encoderMode')}
            </Label>
            <div className="flex h-8 items-stretch gap-0.5 rounded-md bg-muted p-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    disabled={disabled || isProcessing}
                    onClick={() => onEncoderModeChange('cpu')}
                    className={`flex items-center gap-1.5 rounded-[5px] px-2.5 text-xs transition-colors disabled:opacity-50 ${
                      encoderMode === 'cpu'
                        ? 'bg-card font-semibold text-foreground shadow-sm'
                        : 'text-muted-foreground hover:text-foreground'
                    }`}
                  >
                    <Cpu className="h-3.5 w-3.5" />
                    {t('encoderModeCpu')}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">
                  {t('encoderModeCpuDesc')}
                </TooltipContent>
              </Tooltip>
              <Tooltip>
                <TooltipTrigger asChild>
                  {/* Disabled elements do not trigger tooltips: wrap in a span so the unavailable reason remains visible */}
                  <span className="flex">
                    <button
                      type="button"
                      disabled={disabled || isProcessing || !hwAvailable}
                      onClick={() => onEncoderModeChange('hardware')}
                      className={`flex items-center gap-1.5 rounded-[5px] px-2.5 text-xs transition-colors disabled:opacity-50 ${
                        encoderMode === 'hardware'
                          ? 'bg-card font-semibold text-foreground shadow-sm'
                          : 'text-muted-foreground hover:text-foreground'
                      }`}
                    >
                      <Zap className="h-3.5 w-3.5" />
                      {t('encoderModeHardware')}
                    </button>
                  </span>
                </TooltipTrigger>
                <TooltipContent side="top" className="max-w-[280px]">
                  {hwOptionTooltip}
                </TooltipContent>
              </Tooltip>
            </div>
          </div>
        )}

        {/* Audio track mode (shown after selecting a dubbing track): replace / mix / dual track */}
        {hasAudioTrack && onAudioTrackModeChange && (
          <div className="flex flex-none items-center gap-1.5">
            <Label className="text-xs text-muted-foreground">
              {t('audioTrackMode')}
            </Label>
            <div className="flex h-8 items-stretch gap-0.5 rounded-md bg-muted p-0.5">
              {audioModeOptions.map((option) => {
                const active = audioTrackMode === option.value;
                return (
                  <Tooltip key={option.value}>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        disabled={disabled || isProcessing}
                        onClick={() => onAudioTrackModeChange(option.value)}
                        className={`flex items-center gap-1.5 rounded-[5px] px-2.5 text-xs transition-colors disabled:opacity-50 ${
                          active
                            ? 'bg-card font-semibold text-foreground shadow-sm'
                            : 'text-muted-foreground hover:text-foreground'
                        }`}
                      >
                        {option.icon}
                        {option.title}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top" className="max-w-[260px]">
                      {option.desc}
                    </TooltipContent>
                  </Tooltip>
                );
              })}
            </div>
          </div>
        )}

        {/* Output path: occupies remaining width */}
        <div className="flex min-w-[240px] flex-1 items-center gap-1.5">
          <Label className="flex-none text-xs text-muted-foreground">
            {t('outputPath')}
          </Label>
          <Input
            type="text"
            value={outputPath || ''}
            readOnly
            disabled={disabled || isProcessing}
            placeholder={t('selectOutputPath')}
            className={`min-w-0 flex-1 font-mono text-xs ${
              needsOutputPath ? 'border-warning/60' : ''
            }`}
            onClick={onSelectOutputPath}
          />
          <Button
            variant="outline"
            size="icon"
            onClick={onSelectOutputPath}
            className="flex-none"
            disabled={disabled || isProcessing}
            aria-label={t('selectOutputPath')}
          >
            <FolderOpen className="h-4 w-4" />
          </Button>
        </div>

        {/* Merge button: primary action area at the right end of the action bar */}
        <Button
          size="lg"
          className="min-w-[132px] flex-none"
          onClick={onStartMerge}
          disabled={disabled || !canMerge || isProcessing}
        >
          {isProcessing ? (
            <>
              <Loader2 className="h-4 w-4 animate-spin" />
              {queuedAhead > 0
                ? t('queuedAhead', { count: queuedAhead })
                : t('processing')}
            </>
          ) : (
            <>
              <Play className="h-4 w-4" />
              {t('generateVideo')}
            </>
          )}
        </Button>

        {needsOutputPath && (
          <p className="w-full text-[11.5px] text-warning">
            {t('outputPathRequiredHint')}
          </p>
        )}

        {invalidStyleFields.length > 0 && (
          <p role="alert" className="w-full text-xs text-destructive">
            {t('invalidStyle', {
              fields: invalidStyleFields
                .map((field) => t(`styleFields.${field}`))
                .join(', '),
            })}
          </p>
        )}
        {!isHardcode && (
          <p className="w-full text-[11.5px] text-muted-foreground">
            {t(
              softContainer === 'mp4' && !showMkvHint
                ? 'mp4StreamPolicy'
                : 'mkvStreamPolicy',
            )}
          </p>
        )}
        {hasAudioTrack &&
          audioTrackMode === 'mix' &&
          hasOriginalAudio === false && (
            <p
              role="status"
              className="w-full text-[11.5px] text-muted-foreground"
            >
              {t('mixWithoutOriginal')}
            </p>
          )}

        {/* Dual-track mode: MKV output container constraint hint */}
        {showMkvHint && (
          <p className="w-full text-[11.5px] text-muted-foreground">
            {t('audioModeMkvHint')}
          </p>
        )}

        {/* Hardware acceleration selected: inline notice about larger file size */}
        {showEncoderControl && encoderMode === 'hardware' && (
          <p className="w-full text-[11.5px] text-muted-foreground">
            {t('hwAccelSizeHint')}
          </p>
        )}

        {/* Hardware encoding failed and automatically fell back to CPU: retry notice */}
        {hwFallbackOccurred && (
          <p className="w-full text-[11.5px] text-warning">
            {t('hwFallbackNotice')}
          </p>
        )}
      </div>
    </TooltipProvider>
  );
}
