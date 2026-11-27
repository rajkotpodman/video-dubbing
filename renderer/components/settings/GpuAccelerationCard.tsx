import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'next-i18next';
import { Button } from '@/components/ui/button';
import SectionHeader from '@/components/SectionHeader';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/components/ui/collapsible';
import { Zap, RefreshCw, ChevronDown, Info } from 'lucide-react';
import { toast } from 'sonner';
import type {
  GpuEnvironment,
  GpuMode,
  MacAccelMode,
  AddonVariant,
  AddonLoadResultInfo,
  AddonUpdateInfo,
  DownloadProgress,
  DownloadSource,
  CudaVersion,
  RemoteAddonVersions,
} from '../../../types/addon';
import { parseRemoteCudaVersions } from './gpu/gpuDownloadUtils';
import CudaDownloadSheet from './gpu/CudaDownloadSheet';
import GpuStatusHero from './gpu/GpuStatusHero';
import GpuModeSelector from './gpu/GpuModeSelector';
import GpuDeviceSelector from './gpu/GpuDeviceSelector';
import MacAccelSelector from './gpu/MacAccelSelector';
import GpuBackendSwitcher from './gpu/GpuBackendSwitcher';
import GpuDownloadProgress from './gpu/GpuDownloadProgress';
import GpuInstalledList from './gpu/GpuInstalledList';
import GpuCustomAddonSection from './gpu/GpuCustomAddonSection';
import GpuDiagnosticsPanel from './gpu/GpuDiagnosticsPanel';
import SuppressedBackends from './gpu/SuppressedBackends';
import {
  persistDownloadSource,
  readPersistedDownloadSource,
  fetchPackageSizeHints,
  editionToDownloadType,
  getDefaultPackageEdition,
} from './gpu/gpuDownloadUtils';
import { resolveActiveBackendForPlatform, formatSize } from './gpu/gpuUtils';
import type { CudaDownloadSheetState, InstalledAddonInfo } from './gpu/types';

interface GpuAccelerationCardProps {
  /**
   * 'standalone' (default): Full layout of the original Resource Center "Acceleration" tab (mode/backend pinned + more options collapsed).
   * 'embedded': Embedded inside the built-in engine panel -- only compact hero + progress above the fold; the rest (mode/backend/installed/
   * custom/diagnostics) are grouped into a single "Manage / Advanced" collapsible section (collapsed by default) to avoid crowding the built-in panel above the fold.
   */
  variant?: 'standalone' | 'embedded';
}

const GpuAccelerationCard: React.FC<GpuAccelerationCardProps> = ({
  variant = 'standalone',
}) => {
  const { t } = useTranslation('settings');
  const embedded = variant === 'embedded';

  const [gpuEnv, setGpuEnv] = useState<GpuEnvironment | null>(null);
  const [activeBackend, setActiveBackend] =
    useState<AddonLoadResultInfo | null>(null);
  const [gpuMode, setGpuMode] = useState<GpuMode>('auto');
  const [selectedCudaDevice, setSelectedCudaDevice] = useState('');
  const [cudaDeviceRestartRequired, setCudaDeviceRestartRequired] =
    useState(false);
  const [macAccelMode, setMacAccelMode] = useState<MacAccelMode>('auto');
  const [installedAddons, setInstalledAddons] = useState<InstalledAddonInfo[]>(
    [],
  );
  const [selectedVersion, setSelectedVersion] = useState<AddonVariant | null>(
    null,
  );
  const [customAddonPath, setCustomAddonPath] = useState<string | null>(null);
  const [updates, setUpdates] = useState<AddonUpdateInfo[]>([]);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [downloadProgress, setDownloadProgress] =
    useState<DownloadProgress | null>(null);
  const [downloadSource, setDownloadSource] = useState<DownloadSource>(() =>
    readPersistedDownloadSource(),
  );
  const [downloadingVariant, setDownloadingVariant] =
    useState<AddonVariant | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [moreOpen, setMoreOpen] = useState(false);
  const [sheetState, setSheetState] = useState<CudaDownloadSheetState>({
    open: false,
    presetVersion: null,
  });
  const [availableCudaVersions, setAvailableCudaVersions] = useState<
    CudaVersion[]
  >([]);
  const [usedRemoteFallback, setUsedRemoteFallback] = useState(false);
  const [upgradeSizeHint, setUpgradeSizeHint] = useState<string | null>(null);
  const lastToastStatus = useRef<string | null>(null);
  const downloadingVariantRef = useRef<AddonVariant | null>(null);
  const downloadSourceRef = useRef<DownloadSource>(downloadSource);
  const failedCudaVersionRef = useRef<CudaVersion | null>(null);
  const activeCudaDeviceRef = useRef<string | null>(null);

  useEffect(() => {
    downloadSourceRef.current = downloadSource;
  }, [downloadSource]);

  const isDesktopGpuPlatform = gpuEnv ? gpuEnv.platform !== 'darwin' : false;
  const cudaApplicable = !!gpuEnv?.nvidia?.recommendation.canUseCuda;

  const loadData = useCallback(async (forceRefresh = false) => {
    try {
      setIsLoading(true);
      const env = await window?.ipc?.invoke(
        'get-gpu-environment',
        forceRefresh,
      );
      setGpuEnv(env);

      const active = await window?.ipc?.invoke('get-active-backend');
      setActiveBackend(active);

      const addons = await window?.ipc?.invoke('get-installed-addons');
      setInstalledAddons(addons || []);

      const selected = await window?.ipc?.invoke('get-selected-addon-version');
      setSelectedVersion(selected);

      const customPath = await window?.ipc?.invoke('get-custom-addon-path');
      setCustomAddonPath(customPath);

      const settings = await window?.ipc?.invoke('getSettings');
      setGpuMode(settings?.gpuMode || 'auto');
      setMacAccelMode(settings?.macAccelMode || 'auto');
      const persistedCudaDevice =
        typeof settings?.selectedCudaDevice === 'string'
          ? settings.selectedCudaDevice
          : '';
      setSelectedCudaDevice(persistedCudaDevice);
      if (activeCudaDeviceRef.current === null) {
        activeCudaDeviceRef.current = persistedCudaDevice;
      }
      setCudaDeviceRestartRequired(
        persistedCudaDevice !== activeCudaDeviceRef.current,
      );

      const remote = (await window?.ipc?.invoke(
        'get-remote-addon-versions',
      )) as RemoteAddonVersions | null;
      setAvailableCudaVersions(parseRemoteCudaVersions(remote));
      setUsedRemoteFallback(!remote);

      const recommended = env?.nvidia?.recommendation.recommendedVersion;
      if (recommended && env?.nvidia?.recommendation.canUseCuda) {
        const edition = getDefaultPackageEdition(env);
        const type = editionToDownloadType(edition);
        const source = downloadSourceRef.current;
        const hints = await fetchPackageSizeHints(recommended, source);
        const bytes = edition === 'full' ? hints.full : hints.lite;
        setUpgradeSizeHint(bytes ? formatSize(bytes) : null);
      } else {
        setUpgradeSizeHint(null);
      }
    } catch (error) {
      console.error('Failed to load GPU acceleration data:', error);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const notifyGpuSettingsChanged = () => {
    window.dispatchEvent(new Event('gpu-settings-changed'));
  };

  const openDownloadSheet = (presetVersion?: CudaVersion | null) => {
    if (downloadingVariant) return;
    setSheetState({
      open: true,
      presetVersion: presetVersion ?? null,
    });
  };

  useEffect(() => {
    const handleProgress = async (progress: DownloadProgress) => {
      setDownloadProgress(progress);

      if (progress.status === 'completed') {
        if (lastToastStatus.current !== 'completed') {
          toast.success(t('gpuAcceleration.downloadComplete'));
          lastToastStatus.current = 'completed';
        }
        setTimeout(async () => {
          setDownloadProgress(null);
          setDownloadingVariant(null);
          downloadingVariantRef.current = null;
          failedCudaVersionRef.current = null;
          await loadData();
          notifyGpuSettingsChanged();
        }, 1000);
      } else if (progress.status === 'error') {
        if (lastToastStatus.current !== 'error') {
          const failedVariant = downloadingVariantRef.current;
          const isCudaFailure =
            failedVariant && failedVariant !== 'vulkan'
              ? (failedVariant as CudaVersion)
              : null;
          if (isCudaFailure) {
            failedCudaVersionRef.current = isCudaFailure;
          }

          // Main process download has built-in multi-source fallback (github/ghproxy/gitcode tried automatically in sequence);
          // an error here indicates that all sources have failed, so no manual source switching or retry is needed.
          toast.error(progress.error || t('gpuAcceleration.downloadFailed'));
          lastToastStatus.current = 'error';
        }
        setDownloadingVariant(null);
        downloadingVariantRef.current = null;
      } else if (progress.status === 'downloading') {
        lastToastStatus.current = null;
      }
    };

    const cleanup = window?.ipc?.on('addon-download-progress', handleProgress);
    return () => {
      cleanup?.();
    };
  }, [loadData, t]);

  useEffect(() => {
    const cleanup = window?.ipc?.on(
      'active-backend-changed',
      (info: AddonLoadResultInfo | null) => {
        setActiveBackend(info);
      },
    );
    return () => {
      cleanup?.();
    };
  }, []);

  const handleModeChange = async (mode: GpuMode) => {
    try {
      await window?.ipc?.invoke('setSettings', { gpuMode: mode });
      setGpuMode(mode);
      notifyGpuSettingsChanged();
      toast.success(t('gpuAcceleration.modeChanged'));
      if (mode === 'gpu-only') {
        toast.warning(t('gpuAcceleration.gpuOnlyWarning'));
      }
    } catch {
      toast.error(t('saveFailed'));
    }
  };

  const handleMacAccelChange = async (mode: MacAccelMode) => {
    try {
      await window?.ipc?.invoke('setSettings', { macAccelMode: mode });
      setMacAccelMode(mode);
      notifyGpuSettingsChanged();
      toast.success(t('gpuAcceleration.macAccelChanged'));
    } catch {
      toast.error(t('saveFailed'));
    }
  };

  const handleCudaDeviceChange = async (deviceUuid: string) => {
    try {
      await window?.ipc?.invoke('setSettings', {
        selectedCudaDevice: deviceUuid,
      });
      setSelectedCudaDevice(deviceUuid);
      setCudaDeviceRestartRequired(deviceUuid !== activeCudaDeviceRef.current);
      toast.success(t('gpuAcceleration.cudaDeviceChanged'));
    } catch {
      toast.error(t('saveFailed'));
    }
  };

  const handleRestartApp = async () => {
    try {
      await window?.ipc?.invoke('restart-app');
    } catch {
      toast.error(t('gpuAcceleration.restartFailed'));
    }
  };

  const handleDownload = async (
    variant: AddonVariant,
    forceType?: 'node.gz' | 'tar.gz',
  ) => {
    const downloadType: 'node.gz' | 'tar.gz' =
      variant === 'vulkan'
        ? 'node.gz'
        : (forceType ??
          (gpuEnv
            ? editionToDownloadType(getDefaultPackageEdition(gpuEnv, variant))
            : 'tar.gz'));
    setDownloadingVariant(variant);
    downloadingVariantRef.current = variant;
    try {
      const result = await window?.ipc?.invoke('start-addon-download', {
        source: downloadSource,
        variant,
        type: downloadType,
      });
      if (!result?.success) {
        throw new Error(result?.error || 'Addon download did not start');
      }
      toast.info(t('gpuAcceleration.downloadStarted'));
    } catch {
      toast.error(t('gpuAcceleration.downloadFailed'));
      setDownloadingVariant(null);
      downloadingVariantRef.current = null;
    }
  };

  const handleCudaDownload = (
    variant: CudaVersion,
    type: 'node.gz' | 'tar.gz',
  ) => {
    void handleDownload(variant, type);
  };

  const handleCancelDownload = async () => {
    try {
      await window?.ipc?.invoke('cancel-addon-download');
      setDownloadProgress(null);
      setDownloadingVariant(null);
      downloadingVariantRef.current = null;
      toast.info(t('gpuAcceleration.downloadCancelled'));
    } catch (error) {
      console.error('Failed to cancel download:', error);
    }
  };

  const handleSelectBackend = async (variant: AddonVariant | null) => {
    try {
      if (customAddonPath) {
        await window?.ipc?.invoke('set-custom-addon-path', null);
        setCustomAddonPath(null);
      }
      await window?.ipc?.invoke('select-addon-version', variant);
      setSelectedVersion(variant);
      notifyGpuSettingsChanged();
      toast.success(t('gpuAcceleration.versionSelected'));
    } catch {
      toast.error(t('saveFailed'));
    }
  };

  const handleRemoveAddon = async (variant: AddonVariant) => {
    try {
      await window?.ipc?.invoke('remove-addon', variant);
      toast.success(t('gpuAcceleration.addonRemoved'));
      loadData();
      notifyGpuSettingsChanged();
    } catch {
      toast.error(t('gpuAcceleration.removeFailed'));
    }
  };

  const handleCheckUpdates = async () => {
    setCheckingUpdates(true);
    try {
      const updateInfo = await window?.ipc?.invoke('check-addon-updates');
      setUpdates(updateInfo || []);
      const hasUpdates = updateInfo?.some((u: AddonUpdateInfo) => u.hasUpdate);
      if (hasUpdates) {
        toast.info(t('gpuAcceleration.updatesAvailable'));
      } else {
        toast.success(t('gpuAcceleration.noUpdates'));
      }
    } catch {
      toast.error(t('gpuAcceleration.checkUpdatesFailed'));
    } finally {
      setCheckingUpdates(false);
    }
  };

  const handleSelectCustomAddon = async () => {
    try {
      const result = await window?.ipc?.invoke('select-addon-file');
      if (result?.canceled || !result?.filePath) return;
      const setResult = await window?.ipc?.invoke(
        'set-custom-addon-path',
        result.filePath,
      );
      if (setResult?.success) {
        setCustomAddonPath(result.filePath);
        setSelectedVersion(null);
        notifyGpuSettingsChanged();
        toast.success(t('gpuAcceleration.customAddonSet'));
      } else {
        toast.error(
          setResult?.error || t('gpuAcceleration.customAddonSetFailed'),
        );
      }
    } catch {
      toast.error(t('gpuAcceleration.customAddonSetFailed'));
    }
  };

  const handleClearCustomAddon = async () => {
    try {
      await window?.ipc?.invoke('set-custom-addon-path', null);
      setCustomAddonPath(null);
      notifyGpuSettingsChanged();
      toast.info(t('gpuAcceleration.customAddonCleared'));
      loadData();
    } catch (error) {
      console.error('Failed to clear custom addon path:', error);
    }
  };

  const handleCopyDiagnostics = async () => {
    const diag = {
      gpuEnv,
      activeBackend,
      gpuMode,
      macAccelMode,
      selectedCudaDevice,
      selectedVersion,
      customAddonPath,
      installed: installedAddons,
    };
    try {
      await navigator.clipboard.writeText(JSON.stringify(diag, null, 2));
      toast.success(t('gpuAcceleration.diagnosticsCopied'));
    } catch {
      toast.error(t('gpuAcceleration.diagnosticsCopied'));
    }
  };

  const handleDownloadSourceChange = (source: DownloadSource) => {
    setDownloadSource(source);
    persistDownloadSource(source);
  };

  const refreshAction = (
    <Button
      variant="ghost"
      size="sm"
      onClick={() => loadData(true)}
      aria-label={t('refresh')}
    >
      <RefreshCw className="w-4 h-4" />
    </Button>
  );

  if (isLoading || !gpuEnv) {
    if (embedded) {
      return (
        <div className="flex items-center justify-center py-6">
          <RefreshCw className="w-5 h-5 animate-spin text-muted-foreground" />
        </div>
      );
    }
    return (
      <div id="gpu-acceleration" className="space-y-5 pb-4">
        <SectionHeader
          icon={Zap}
          title={t('gpuAcceleration.title')}
          description={t('gpuAcceleration.tabDesc')}
        />
        <div className="flex items-center justify-center py-8">
          <RefreshCw className="w-6 h-6 animate-spin text-muted-foreground" />
        </div>
      </div>
    );
  }

  // Each sub-block is extracted as an element variable: standalone and embedded only differ in layout (embedded groups everything into a single collapsible),
  // sharing the same props to avoid drift from duplicating two sets of layouts.
  const heroEl = (
    <GpuStatusHero
      gpuEnv={gpuEnv}
      activeBackend={resolveActiveBackendForPlatform(activeBackend, gpuEnv)}
      gpuMode={gpuMode}
      activeCudaDevice={activeCudaDeviceRef.current ?? ''}
      isDesktopGpuPlatform={isDesktopGpuPlatform}
      selectedVersion={selectedVersion}
      customAddonPath={customAddonPath}
      downloadingVariant={downloadingVariant}
      upgradeSizeHint={upgradeSizeHint}
      onOpenDownloadSheet={() => openDownloadSheet()}
      onManageInstalled={() => setMoreOpen(true)}
    />
  );

  const progressEl = (
    <GpuDownloadProgress
      downloadProgress={downloadProgress}
      downloadingVariant={downloadingVariant}
      onRetry={(variant) => void handleDownload(variant)}
      onCancel={() => void handleCancelDownload()}
      onDismiss={() => {
        setDownloadProgress(null);
        setDownloadingVariant(null);
      }}
    />
  );

  const modeEl = (
    <GpuModeSelector gpuMode={gpuMode} onModeChange={handleModeChange} />
  );

  const deviceEl = (
    <GpuDeviceSelector
      gpus={gpuEnv.gpus}
      selectedDevice={selectedCudaDevice}
      restartRequired={cudaDeviceRestartRequired}
      onDeviceChange={handleCudaDeviceChange}
      onRestart={handleRestartApp}
    />
  );

  // macOS: Acceleration mode selection (Apple Silicon: Auto/Metal; Intel: CPU-only notice)
  const macAccelEl = (
    <MacAccelSelector
      appleSilicon={!!gpuEnv.appleSilicon}
      macAccelMode={macAccelMode}
      onModeChange={handleMacAccelChange}
    />
  );

  const backendEl = (
    <GpuBackendSwitcher
      gpuEnv={gpuEnv}
      installedAddons={installedAddons}
      selectedVersion={selectedVersion}
      customAddonPath={customAddonPath}
      cudaApplicable={cudaApplicable}
      downloadingVariant={downloadingVariant}
      onSelectBackend={handleSelectBackend}
      onOpenDownloadSheet={() => openDownloadSheet()}
    />
  );

  const installedEl = (
    <GpuInstalledList
      gpuEnv={gpuEnv}
      installedAddons={installedAddons}
      updates={updates}
      checkingUpdates={checkingUpdates}
      downloadingVariant={downloadingVariant}
      onCheckUpdates={() => void handleCheckUpdates()}
      onRemoveAddon={handleRemoveAddon}
      onOpenDownloadSheet={(version) => openDownloadSheet(version)}
      onDownloadVulkan={() => void handleDownload('vulkan')}
    />
  );

  const customEl = (
    <GpuCustomAddonSection
      customAddonPath={customAddonPath}
      onSelectCustomAddon={() => void handleSelectCustomAddon()}
      onClearCustomAddon={() => void handleClearCustomAddon()}
    />
  );

  const diagnosticsEl = (
    <GpuDiagnosticsPanel
      gpuEnv={gpuEnv}
      activeBackend={activeBackend}
      gpuMode={gpuMode}
      selectedVersion={selectedVersion}
      customAddonPath={customAddonPath}
      installedAddons={installedAddons}
      isDesktopGpuPlatform={isDesktopGpuPlatform}
      onCopyDiagnostics={() => void handleCopyDiagnostics()}
    />
  );

  const crashTipEl = (
    <div className="flex items-start gap-2 p-2.5 bg-muted/50 rounded-md border">
      <Info className="w-3.5 h-3.5 text-muted-foreground mt-0.5 shrink-0" />
      <span className="text-[11px] text-muted-foreground">
        {t('gpuAcceleration.crashTip')}
      </span>
    </div>
  );

  const sheetEl = cudaApplicable ? (
    <CudaDownloadSheet
      open={sheetState.open}
      onOpenChange={(open) => setSheetState((s) => ({ ...s, open }))}
      gpuEnv={gpuEnv}
      availableCudaVersions={availableCudaVersions}
      usedRemoteFallback={usedRemoteFallback}
      downloadSource={downloadSource}
      onDownloadSourceChange={handleDownloadSourceChange}
      presetVersion={sheetState.presetVersion}
      downloadingVariant={downloadingVariant}
      onConfirmDownload={handleCudaDownload}
    />
  ) : null;

  // embedded: above the fold = hero + progress; the rest are grouped into a single "Manage / Advanced" collapsible section (collapsed by default).
  // CudaDownloadSheet is still triggered inside the page (hero / installed list), not inside any Dialog, to prevent dialogs from opening drawers.
  if (embedded) {
    return (
      <div id="gpu-acceleration" className="space-y-4">
        <div className="flex items-center justify-between gap-2">
          <p className="text-sm font-medium">{t('gpuAcceleration.title')}</p>
          {refreshAction}
        </div>

        {heroEl}
        {progressEl}
        <SuppressedBackends />

        {isDesktopGpuPlatform ? (
          <>
            <Collapsible open={moreOpen} onOpenChange={setMoreOpen}>
              <CollapsibleTrigger asChild>
                <button
                  type="button"
                  className="flex items-center gap-1 text-sm font-medium w-full"
                >
                  <ChevronDown
                    className={`w-4 h-4 transition-transform ${moreOpen ? '' : '-rotate-90'}`}
                  />
                  {t('gpuAcceleration.manageAdvanced')}
                </button>
              </CollapsibleTrigger>
              <CollapsibleContent className="pt-3 space-y-4">
                {modeEl}
                {deviceEl}
                {backendEl}
                {installedEl}
                {customEl}
                {diagnosticsEl}
                {crashTipEl}
              </CollapsibleContent>
            </Collapsible>
            {sheetEl}
          </>
        ) : (
          <>
            {macAccelEl}
            {diagnosticsEl}
          </>
        )}
      </div>
    );
  }

  return (
    <div id="gpu-acceleration" className="space-y-5 pb-4">
      <SectionHeader
        icon={Zap}
        title={t('gpuAcceleration.title')}
        description={t('gpuAcceleration.tabDesc')}
        actions={refreshAction}
      />

      {heroEl}
      {progressEl}
      <SuppressedBackends />

      {isDesktopGpuPlatform && (
        <>
          {modeEl}
          {deviceEl}
          {backendEl}

          <Collapsible open={moreOpen} onOpenChange={setMoreOpen}>
            <CollapsibleTrigger asChild>
              <button
                type="button"
                className="flex items-center gap-1 text-sm font-medium w-full"
              >
                <ChevronDown
                  className={`w-4 h-4 transition-transform ${moreOpen ? '' : '-rotate-90'}`}
                />
                {t('gpuAcceleration.moreOptions')}
              </button>
            </CollapsibleTrigger>
            <CollapsibleContent className="pt-3 space-y-4">
              {installedEl}
              {customEl}
              {diagnosticsEl}
              {crashTipEl}
            </CollapsibleContent>
          </Collapsible>

          {sheetEl}
        </>
      )}

      {!isDesktopGpuPlatform && (
        <>
          {macAccelEl}
          {diagnosticsEl}
        </>
      )}
    </div>
  );
};

export default GpuAccelerationCard;
