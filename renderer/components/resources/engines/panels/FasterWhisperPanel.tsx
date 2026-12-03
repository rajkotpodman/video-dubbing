import React from 'react';
import { useTranslation } from 'next-i18next';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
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
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  Download,
  Trash2,
  RefreshCw,
  ArrowUpCircle,
  ArrowLeftRight,
  SlidersHorizontal,
  ChevronDown,
  Info,
  Cpu,
  Zap,
  FolderInput,
} from 'lucide-react';
import { cn } from 'lib/utils';
import { formatSize } from '@/components/settings/gpu/gpuUtils';
import DownloadSourcePopover, {
  type DownloadSourceConfig,
} from '@/components/resources/engines/DownloadSourcePopover';
import type {
  EngineStatus,
  PyEngineDownloadProgress,
  PyEngineUpdateInfo,
} from '../../../../../types/engine';

// self-contained runtime (Embedded Python interpreter + site-packages + main.py) Approximate download size of;
// Only for download button/Choice prompt, Real bytes as download progress total Subject to.
// CPU = Default package; GPU = Full GPU(CUDA12) package, extra bundle cuBLAS/cuDNN, much larger.
const PY_ENGINE_SIZE_CPU = '210MB';
const PY_ENGINE_SIZE_GPU = '1.4GB';
const variantSize = (v: 'cpu' | 'cuda') =>
  v === 'cuda' ? PY_ENGINE_SIZE_GPU : PY_ENGINE_SIZE_CPU;

const COMPUTE_TYPE_OPTIONS = [
  'auto',
  'float16',
  'int8',
  'int8_float16',
  'float32',
] as const;

interface FasterWhisperPanelProps {
  status?: EngineStatus;
  isDownloading: boolean;
  downloadProgress: PyEngineDownloadProgress | null;
  showVerifying: boolean;
  fasterInstalled: boolean;
  fasterBroken: boolean;
  hasUpdate: boolean;
  checkingUpdate: boolean;
  taskBusy: boolean;
  device: string;
  computeType: string;
  deviceOptions: string[];
  updateInfo: PyEngineUpdateInfo | null;
  /** Engine binary download source configuration: Click to download/Select within the bubble when upgrading. */
  binarySourceConfig: DownloadSourceConfig;
  /** Runtime variant selected before installation (cpu Default package / cuda Full GPU package). */
  selectedVariant: 'cpu' | 'cuda';
  onSelectedVariantChange: (v: 'cpu' | 'cuda') => void;
  /** Variant installed (manifest Source), not installed as undefined. */
  installedVariant?: 'cpu' | 'cuda';
  /** Does the current platform provide GPU package (only Win/Linux). */
  gpuVariantAvailable: boolean;
  /** Is available NVIDIA(CUDA) graphics card. */
  nvidiaSupported: boolean;
  /** Switch to another variant if already installed (Trigger download of target variant). */
  onSwitchVariant: (target: 'cpu' | 'cuda') => void;
  onDownload: () => void;
  onRepair: () => void;
  onUninstall: () => void;
  onCheckUpdate: () => void;
  onUpgrade: () => void;
  onDeviceChange: (v: string) => void;
  onComputeTypeChange: (v: string) => void;
  /** Local import runtime */
  onImport?: () => void;
  isImporting?: boolean;
}

const FasterWhisperPanel: React.FC<FasterWhisperPanelProps> = ({
  status,
  isDownloading,
  downloadProgress,
  showVerifying,
  fasterInstalled,
  fasterBroken,
  hasUpdate,
  checkingUpdate,
  taskBusy,
  device,
  computeType,
  deviceOptions,
  updateInfo,
  binarySourceConfig,
  selectedVariant,
  onSelectedVariantChange,
  installedVariant,
  gpuVariantAvailable,
  nvidiaSupported,
  onSwitchVariant,
  onDownload,
  onRepair,
  onUninstall,
  onCheckUpdate,
  onUpgrade,
  onDeviceChange,
  onComputeTypeChange,
  onImport,
  isImporting = false,
}) => {
  const { t } = useTranslation('resources');
  // Download/Repair with Upgrade respective "Download source" bubble switch (When the corresponding button is clicked, the source selection pops up).
  const [installPickerOpen, setInstallPickerOpen] = React.useState(false);
  const [upgradePickerOpen, setUpgradePickerOpen] = React.useState(false);

  const deviceValue = deviceOptions.includes(device) ? device : 'auto';
  const deviceLabel = (opt: string) =>
    t(`engines.fasterWhisper.deviceOptions.${opt}`);
  const computeLabel = (opt: string) =>
    opt === 'auto' ? t('engines.fasterWhisper.computeTypeOptions.auto') : opt;

  // Uninstall button (With secondary confirmation, it is handled by the parent): with status inline to "fix line" or "Version/Check for updated rows", Not on a separate line.
  const uninstallButton = (
    <Button
      size="sm"
      variant="ghost"
      className="gap-1.5 text-muted-foreground"
      onClick={onUninstall}
      disabled={taskBusy || isImporting || isDownloading || showVerifying}
    >
      <Trash2 className="h-3.5 w-3.5" />
      {t('engines.fasterWhisper.uninstall')}
    </Button>
  );

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t('engines.fasterWhisper.desc')}
      </p>

      {isDownloading && downloadProgress && (
        <div className="space-y-2 rounded-lg bg-muted p-3">
          <p className="text-sm font-medium">
            {isImporting
              ? t('engines.fasterWhisper.importing')
              : t('engines.fasterWhisper.downloading')}
          </p>
          <Progress value={downloadProgress.progress} />
          {downloadProgress.total > 0 && (
            <p className="text-xs text-muted-foreground">
              {formatSize(downloadProgress.downloaded)} /{' '}
              {formatSize(downloadProgress.total)}
            </p>
          )}
        </div>
      )}

      {showVerifying && !isDownloading && (
        <div className="rounded-lg bg-muted p-3">
          <p className="text-sm font-medium">
            {t('engines.fasterWhisper.verifying')}
          </p>
        </div>
      )}

      {fasterBroken && status?.message && (
        <p className="text-sm text-destructive">{status.message}</p>
      )}

      {/* Before installation: CPU / GPU Variation selection (GPU Package only Win/Linux provide). */}
      {!fasterInstalled &&
        !isDownloading &&
        !fasterBroken &&
        !showVerifying &&
        gpuVariantAvailable && (
          <div className="space-y-2">
            <span className="text-sm font-medium">
              {t('engines.fasterWhisper.variant.label')}
            </span>
            <div className="grid gap-2 sm:grid-cols-2">
              {(['cpu', 'cuda'] as const).map((v) => {
                const active = selectedVariant === v;
                const isGpu = v === 'cuda';
                return (
                  <button
                    key={v}
                    type="button"
                    onClick={() => onSelectedVariantChange(v)}
                    className={cn(
                      'flex flex-col items-start gap-1 rounded-lg border p-3 text-left transition-colors',
                      active
                        ? 'border-primary bg-primary/5 ring-1 ring-inset ring-primary/30'
                        : 'border-border hover:bg-muted/50',
                    )}
                  >
                    <span className="flex w-full items-center gap-1.5">
                      {isGpu ? (
                        <Zap className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <Cpu className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span className="text-sm font-medium">
                        {t(`engines.fasterWhisper.variant.${v}`)}
                      </span>
                      {isGpu && nvidiaSupported && (
                        <Badge
                          variant="outline"
                          className="border-success/40 px-1 py-0 text-[10px] leading-tight text-success"
                        >
                          {t('engines.fasterWhisper.variant.recommended')}
                        </Badge>
                      )}
                      <span className="ml-auto text-xs text-muted-foreground">
                        ~{variantSize(v)}
                      </span>
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {t(`engines.fasterWhisper.variant.${v}Desc`)}
                    </span>
                    {isGpu && !nvidiaSupported && (
                      <span className="text-xs text-warning">
                        {t('engines.fasterWhisper.variant.noNvidia')}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

      <div className="flex flex-wrap items-center gap-2">
        {!fasterInstalled &&
          !isDownloading &&
          !fasterBroken &&
          !showVerifying && (
            <>
              <DownloadSourcePopover
                open={installPickerOpen}
                onOpenChange={setInstallPickerOpen}
                config={binarySourceConfig}
                onConfirm={onDownload}
              >
                <Button
                  size="sm"
                  className="gap-1.5"
                  onClick={() => setInstallPickerOpen(true)}
                >
                  <Download className="h-3.5 w-3.5" />
                  {t('engines.fasterWhisper.download', {
                    size: variantSize(selectedVariant),
                  })}
                </Button>
              </DownloadSourcePopover>
              {onImport && (
                <Button
                  size="sm"
                  variant="outline"
                  className="gap-1.5"
                  disabled={
                    taskBusy || isImporting || isDownloading || showVerifying
                  }
                  onClick={onImport}
                >
                  <FolderInput className="h-3.5 w-3.5" />
                  {isImporting
                    ? t('engines.fasterWhisper.importing')
                    : t('engines.fasterWhisper.importRuntime')}
                </Button>
              )}
            </>
          )}
        {fasterBroken && !isDownloading && !showVerifying && (
          <>
            <DownloadSourcePopover
              open={installPickerOpen}
              onOpenChange={setInstallPickerOpen}
              config={binarySourceConfig}
              onConfirm={onRepair}
            >
              <Button
                size="sm"
                className="gap-1.5"
                disabled={taskBusy || isImporting}
                onClick={() => setInstallPickerOpen(true)}
              >
                <RefreshCw className="h-3.5 w-3.5" />
                {t('engines.fasterWhisper.repair')}
              </Button>
            </DownloadSourcePopover>
            {onImport && (
              <Button
                size="sm"
                variant="outline"
                className="gap-1.5"
                disabled={taskBusy || isImporting}
                onClick={onImport}
              >
                <FolderInput className="h-3.5 w-3.5" />
                {isImporting
                  ? t('engines.fasterWhisper.importing')
                  : t('engines.fasterWhisper.importRuntime')}
              </Button>
            )}
            {uninstallButton}
          </>
        )}
      </div>

      {fasterInstalled && !isDownloading && !showVerifying && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
          {status?.version && (
            <span className="text-xs text-muted-foreground">
              {t('engines.fasterWhisper.installedVersion', {
                version: status.version,
              })}
            </span>
          )}
          {hasUpdate ? (
            <>
              <Badge
                variant="outline"
                className="border-primary/40 text-primary"
              >
                {t('engines.fasterWhisper.updateAvailable')}
              </Badge>
              <DownloadSourcePopover
                open={upgradePickerOpen}
                onOpenChange={setUpgradePickerOpen}
                config={binarySourceConfig}
                onConfirm={onUpgrade}
              >
                <Button
                  size="sm"
                  className="gap-1.5"
                  disabled={taskBusy}
                  onClick={() => setUpgradePickerOpen(true)}
                >
                  <ArrowUpCircle className="h-3.5 w-3.5" />
                  {t('engines.fasterWhisper.upgrade')}
                </Button>
              </DownloadSourcePopover>
            </>
          ) : (
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5"
              disabled={checkingUpdate || taskBusy}
              onClick={onCheckUpdate}
            >
              <RefreshCw
                className={cn('h-3.5 w-3.5', checkingUpdate && 'animate-spin')}
              />
              {checkingUpdate
                ? t('engines.fasterWhisper.checking')
                : t('engines.fasterWhisper.checkUpdate')}
            </Button>
          )}
          {updateInfo && !updateInfo.protocolSupported && (
            <span className="text-xs text-destructive">
              {t('engines.fasterWhisper.protocolUnsupported')}
            </span>
          )}
          {onImport && (
            <Button
              size="sm"
              variant="outline"
              className="gap-1.5"
              disabled={
                taskBusy || isImporting || isDownloading || showVerifying
              }
              onClick={onImport}
            >
              <FolderInput className="h-3.5 w-3.5" />
              {isImporting
                ? t('engines.fasterWhisper.importing')
                : t('engines.fasterWhisper.importRuntime')}
            </Button>
          )}
          <span className="ml-auto">{uninstallButton}</span>
        </div>
      )}

      {/* Installed: Show current runtime variant and provide toggles (GPU only Win/Linux Can be cut). */}
      {fasterInstalled && !isDownloading && !showVerifying && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-card px-3 py-2">
          <span className="flex items-center gap-1.5 text-sm text-muted-foreground">
            {installedVariant === 'cuda' ? (
              <Zap className="h-3.5 w-3.5" />
            ) : (
              <Cpu className="h-3.5 w-3.5" />
            )}
            {t('engines.fasterWhisper.variant.installedLabel')}
          </span>
          <Badge
            variant="outline"
            className={cn(
              installedVariant === 'cuda'
                ? 'border-primary/40 text-primary'
                : 'text-muted-foreground',
            )}
          >
            {t(`engines.fasterWhisper.variant.${installedVariant ?? 'cpu'}`)}
          </Badge>
          {(() => {
            const target = installedVariant === 'cuda' ? 'cpu' : 'cuda';
            // Cut to GPU only available in GPU Package platform display; Cut to CPU always available.
            if (target === 'cuda' && !gpuVariantAvailable) return null;
            // The target variant already has a resident copy → Instant switching without downloading; Otherwise switching means downloading the entire package.
            const parkedReady = status?.parkedVariant === target;
            return (
              <span className="ml-auto flex items-center gap-2">
                <span className="text-xs text-muted-foreground">
                  {parkedReady
                    ? t('engines.fasterWhisper.variant.parkedReady')
                    : `~${variantSize(target)}`}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  className="gap-1.5"
                  disabled={taskBusy}
                  onClick={() => onSwitchVariant(target)}
                >
                  <ArrowLeftRight className="h-3.5 w-3.5" />
                  {t('engines.fasterWhisper.variant.switchTo', {
                    target: t(`engines.fasterWhisper.variant.${target}`),
                  })}
                </Button>
              </span>
            );
          })()}
        </div>
      )}

      {fasterInstalled && (
        <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          {t('engines.fasterWhisper.serialNote')}
        </p>
      )}

      {fasterInstalled && (
        <Collapsible className="rounded-lg bg-card">
          <CollapsibleTrigger className="group flex w-full items-center justify-between gap-2 px-3 py-2 text-left">
            <span className="flex items-center gap-1.5 text-sm font-medium text-muted-foreground">
              <SlidersHorizontal className="h-3.5 w-3.5" />
              {t('engines.fasterWhisper.advanced')}
            </span>
            <span className="flex items-center gap-2 text-xs text-muted-foreground">
              <span className="hidden sm:inline">
                {t('engines.fasterWhisper.device')}: {deviceLabel(deviceValue)}{' '}
                · {t('engines.fasterWhisper.computeType')}:{' '}
                {computeLabel(computeType)}
              </span>
              <ChevronDown className="h-4 w-4 transition-transform group-data-[state=open]:rotate-180" />
            </span>
          </CollapsibleTrigger>
          <CollapsibleContent>
            <div className="grid gap-4 border-t p-3 sm:grid-cols-2">
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <label htmlFor="fw-device" className="text-sm font-medium">
                    {t('engines.fasterWhisper.device')}
                  </label>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label={t('engines.fasterWhisper.device')}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <Info className="h-3.5 w-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent className="max-w-[260px] whitespace-pre-line text-xs leading-relaxed">
                      {t('engines.fasterWhisper.deviceTooltip')}
                    </TooltipContent>
                  </Tooltip>
                </div>
                <Select value={deviceValue} onValueChange={onDeviceChange}>
                  <SelectTrigger id="fw-device">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {deviceOptions.map((opt) => (
                      <SelectItem key={opt} value={opt}>
                        {deviceLabel(opt)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {t('engines.fasterWhisper.deviceHint')}
                </p>
              </div>
              <div className="space-y-1.5">
                <div className="flex items-center gap-1.5">
                  <label htmlFor="fw-compute" className="text-sm font-medium">
                    {t('engines.fasterWhisper.computeType')}
                  </label>
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        aria-label={t('engines.fasterWhisper.computeType')}
                        className="text-muted-foreground hover:text-foreground"
                      >
                        <Info className="h-3.5 w-3.5" />
                      </button>
                    </TooltipTrigger>
                    <TooltipContent className="max-w-[260px] whitespace-pre-line text-xs leading-relaxed">
                      {t('engines.fasterWhisper.computeTypeTooltip')}
                    </TooltipContent>
                  </Tooltip>
                </div>
                <Select value={computeType} onValueChange={onComputeTypeChange}>
                  <SelectTrigger id="fw-compute">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {COMPUTE_TYPE_OPTIONS.map((opt) => (
                      <SelectItem key={opt} value={opt}>
                        {computeLabel(opt)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <p className="text-xs text-muted-foreground">
                  {t('engines.fasterWhisper.computeTypeHint')}
                </p>
              </div>
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
    </div>
  );
};

export default FasterWhisperPanel;
