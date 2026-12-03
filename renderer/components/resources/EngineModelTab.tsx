import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'next-i18next';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Plus, RefreshCw, Trash2, X } from 'lucide-react';
import { toast } from 'sonner';
import { cn } from 'lib/utils';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import FasterWhisperPanel from '@/components/resources/engines/panels/FasterWhisperPanel';
import SherpaEngineGroupPanel, {
  type SherpaFamilyKey,
} from '@/components/resources/engines/SherpaEngineGroupPanel';
import LocalCliPanel from '@/components/resources/engines/panels/LocalCliPanel';
import BuiltinPanel from '@/components/resources/engines/panels/BuiltinPanel';
import CloudProviderPanel from '@/components/resources/engines/panels/CloudProviderPanel';
import EngineOverviewPanel from '@/components/resources/engines/EngineOverviewPanel';
import EngineIcon from '@/components/resources/engines/EngineIcon';
import ProviderBrandIcon from '@/components/ProviderBrandIcon';
import { Panel, PanelHeader } from '@/components/ui/panel';
import { LayoutGrid } from 'lucide-react';
import ModelLibrarySection from '@/components/resources/ModelLibrarySection';
import { type DownloadSourceConfig } from '@/components/resources/engines/DownloadSourcePopover';
import { resolveModelDownloadUrl } from 'lib/resolveModelDownloadUrl';
import { useSherpaRuntime } from '@/components/resources/engines/useSherpaRuntime';
import useLocalStorageState from 'hooks/useLocalStorageState';
import useAsrProviders from 'hooks/useAsrProviders';
import useEngineSettings from '../../hooks/useEngineSettings';
import useEngineOperation from '../../hooks/useEngineOperation';
import SettingsPersistenceStatus from '../settings/SettingsPersistenceStatus';
import { useNavigationGuard } from '../../context/NavigationGuardContext';
import ProviderPersistenceStatus from './ProviderPersistenceStatus';
import {
  LOCAL_ENGINE_VIEWS,
  isEngineViewId,
  type EngineView,
  type LocalEngineView,
} from 'lib/engineViews';
import {
  readPersistedDownloadSource,
  persistDownloadSource,
} from '@/components/settings/gpu/gpuDownloadUtils';
import type { DownloadSource } from '../../../types/addon';
import type {
  EngineStatus,
  PyEngineDownloadProgress,
  PyEngineUpdateInfo,
  TranscriptionEngine,
} from '../../../types/engine';
import {
  ASR_OPENAI_COMPATIBLE,
  buildCloudViews,
  cloudCustomViewId,
  cloudViewTypeId,
  resolveLegacyCloudView,
} from '../../../types/asrProvider';
import { ISystemInfo } from '../../../types/types';

type EngineStatuses = Partial<Record<TranscriptionEngine, EngineStatus>>;
type StatusTone = 'ready' | 'pending' | 'downloading' | 'error';

/** sherpa Real engine covered by display group id (The order is the order of partitions within the group). */
const SHERPA_FAMILIES: SherpaFamilyKey[] = [
  'parakeet',
];

function isQueueBusy(status: string | undefined): boolean {
  return status === 'running' || status === 'paused' || status === 'cancelling';
}

function StatusDot({ tone, label }: { tone: StatusTone; label?: string }) {
  return (
    <span
      role="img"
      aria-label={label}
      className={cn(
        'h-2 w-2 shrink-0 rounded-full',
        tone === 'ready' && 'bg-success',
        tone === 'error' && 'bg-destructive',
        tone === 'downloading' && 'bg-primary animate-pulse',
        tone === 'pending' && 'bg-muted-foreground/40',
      )}
    />
  );
}

/**
 * unify "Engines and models" Master-detail double column view: Left column points "local engine""Cloud dictation" two groups
 * (local = Engine list; cloud = One level entrance for each service provider type, Data driven from
 * ASR_PROVIDER_TYPES), right column = Runtime management of selected views / Service provider configuration panel.
 * Selected state is local state, Don’t write the overall picture; Not available"Set as current/enable".
 */
const EngineModelTab: React.FC = () => {
  const { t } = useTranslation('resources');
  const { t: commonT } = useTranslation('common');

  // Remember last selected view; Enter default for the first time "Overview" (Three configuration pages unified landing line).
  // check width (accept cloud:* and historical legacy 'cloud'), Uniform convergence after instance loading (See below effect).
  const [selectedView, setSelectedView] = useLocalStorageState<EngineView>(
    'engineModelSelectedView',
    'overview',
    isEngineViewId,
  );

  // FunASR with Qwen shared sherpa-onnx Runtime status (This resident component is mentioned above, Switch engines without losing progress).
  const sherpa = useSherpaRuntime();

  // Engine runtime status
  const [engineStatuses, setEngineStatuses] = useState<EngineStatuses>({});
  const [platform, setPlatform] = useState('');
  // runtime variant: cpu=Default package (All platforms), cuda=Full GPU package (only Win/Linux, bundle cuBLAS/cuDNN).
  // The selections made before downloading are stored locally.; Installed variants with engine status(manifest)Subject to.
  const [selectedVariant, setSelectedVariant] = useLocalStorageState<
    'cpu' | 'cuda'
  >('fasterWhisperVariant', 'cpu', (v) => v === 'cpu' || v === 'cuda');
  // Is available NVIDIA(CUDA) graphics card (used for GPU optional "Recommended" mark/Tips).
  const [nvidiaSupported, setNvidiaSupported] = useState(false);
  const [downloadProgress, setDownloadProgress] =
    useState<PyEngineDownloadProgress | null>(null);
  const [showUninstallConfirm, setShowUninstallConfirm] = useState(false);
  const [taskBusy, setTaskBusy] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const statusEpoch = useRef(0);
  const modelEpoch = useRef(0);
  const [statusError, setStatusError] = useState('');
  const [modelError, setModelError] = useState('');
  const [statusLoaded, setStatusLoaded] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<PyEngineUpdateInfo | null>(null);
  const engineOperation = useEngineOperation();
  const [isImporting, setIsImporting] = useState(false);
  // Runtime library (sherpa-onnx) Built-in with the package, No more installation testing; Only look at the status of each race "Has the model been downloaded?".
  const [funasrModelsReady, setFunasrModelsReady] = useState(false);
  const [qwenModelsReady, setQwenModelsReady] = useState(false);
  const [fireRedModelsReady, setFireRedModelsReady] = useState(false);
  const [parakeetModelsReady, setParakeetModelsReady] = useState(false);
  // Single source of truth for cloud dictation instances: Left column status point/Counting is shared with the right column panel (see useAsrProviders).
  const asr = useAsrProviders();
  // "Add customization" dialog box (Entry at the end of the cloud group): Name + Optional Base URL, New OpenAI Compatible instances.
  const [addCustomOpen, setAddCustomOpen] = useState(false);
  const [customName, setCustomName] = useState('');
  const [customApiUrl, setCustomApiUrl] = useState('');
  useNavigationGuard('asr-provider-create', {
    isDirty: Boolean(customName || customApiUrl),
    onDiscard: () => {
      setCustomName('');
      setCustomApiUrl('');
    },
  });
  const [binarySource, setBinarySource] = useState<DownloadSource>(() =>
    typeof window === 'undefined' ? 'github' : readPersistedDownloadSource(),
  );

  // Model manifest data (for right column ModelLibrarySection with left column builtin Ready point)
  const [systemInfo, setSystemInfo] = useState<ISystemInfo>({
    modelsInstalled: [],
    downloadingModels: [],
    modelsPath: '',
  });
  const [systemInfoLoaded, setSystemInfoLoaded] = useState(false);
  const [globalDownloading, setGlobalDownloading] = useState(false);
  const engineSettings = useEngineSettings(() => {
    void refresh();
  });
  const {
    fasterWhisperDevice: device,
    fasterWhisperComputeType: computeType,
    whisperCommand,
    useLocalWhisper: localCliEnabled,
  } = engineSettings.values;

  const updateSystemInfo = useCallback(async () => {
    const token = ++modelEpoch.current;
    try {
      const res = await window?.ipc?.invoke('getSystemInfo', null);
      if (token !== modelEpoch.current) return;
      if (
        !res ||
        !Array.isArray(res.modelsInstalled) ||
        !Array.isArray(res.downloadingModels)
      )
        throw new Error('INVALID_MODEL_STATUS');
      setSystemInfo(res);
      setModelError('');
      setSystemInfoLoaded(true);
    } catch (error) {
      if (token === modelEpoch.current) {
        setModelError(error instanceof Error ? error.message : String(error));
        setSystemInfoLoaded(false);
      }
    }
  }, []);

  const refresh = useCallback(async () => {
    const token = ++statusEpoch.current;
    // GPU Environmental detection (First time included nvidia-smi) slower, Independent asynchronous loading, Do not enter the first screen Promise.all,
    // Avoid slowing down the engine/Model state rendering; platform Set up again when ready (Only used for platform related display).
    void Promise.resolve(window?.ipc?.invoke('get-gpu-environment'))
      .then((env) => {
        if (token !== statusEpoch.current) return;
        if (env?.platform) setPlatform(env.platform);
        setNvidiaSupported(!!env?.nvidia?.gpuSupport?.supported);
      })
      .catch(() => {});
    try {
      const [statuses, progress, taskStatus, fr, qr, frr, pr] =
        await Promise.all([
          window?.ipc?.invoke('get-engine-status'),
          window?.ipc?.invoke('get-py-engine-download-progress'),
          window?.ipc?.invoke('getTaskStatus'),
          window.ipc.invoke('getFunasrModelStatus'),
          window.ipc.invoke('getQwenModelStatus'),
          window.ipc.invoke('getFireRedModelStatus'),
          window.ipc.invoke('getParakeetModelStatus'),
        ]);
      if (token !== statusEpoch.current) return;
      if (
        !statuses ||
        typeof statuses !== 'object' ||
        !statuses.fasterWhisper ||
        typeof taskStatus !== 'string' ||
        [fr, qr, frr, pr].some((result) => result?.success !== true)
      )
        throw new Error('INVALID_ENGINE_STATUS');
      setEngineStatuses(statuses);
      if (progress) setDownloadProgress(progress);
      const busy = isQueueBusy(taskStatus);
      setTaskBusy(busy);
      setFunasrModelsReady(!!fr.ready);
      setQwenModelsReady(!!qr.ready);
      setFireRedModelsReady(!!frr.ready);
      setParakeetModelsReady(!!pr.ready);
      setStatusLoaded(true);
      setStatusError('');
    } catch (error) {
      if (token === statusEpoch.current) {
        setStatusError(error instanceof Error ? error.message : String(error));
        setStatusLoaded(false);
      }
    }
  }, []);

  useEffect(
    () =>
      window.ipc?.on?.('assistant:event', (event: any) => {
        if (
          event.type === 'changed' &&
          /^(models|engines)\./.test(event.operation)
        ) {
          void refresh();
          void updateSystemInfo();
        }
      }),
    [refresh, updateSystemInfo],
  );

  useEffect(() => {
    refresh();
    updateSystemInfo();

    const unsubProgress = window?.ipc?.on(
      'py-engine-download-progress',
      (_progress: PyEngineDownloadProgress) => {
        // only reflect faster-whisper Engine package progress; sherpa The runtime library has been built-in and there is no download progress..
        if (_progress.engineId && _progress.engineId !== 'faster-whisper') {
          return;
        }
        setDownloadProgress(_progress);
        if (_progress.status === 'completed') {
          // After the download is completed, the engine still needs to be cold-started for verification., Keep during "Under detection", Block repeated clicks.
          setVerifying(true);
          setUpdateInfo(null);
          (async () => {
            try {
              await window?.ipc?.invoke('python-engine:ping', {
                engineId: 'faster-whisper',
              });
            } catch {
              // If verification fails, hand over to refresh() reflect the true state (broken → Show repair entry)
            } finally {
              await refresh();
              setVerifying(false);
            }
          })();
        } else if (_progress.status === 'error') {
          if (_progress.error === 'protocol_unsupported') {
            toast.error(t('engines.fasterWhisper.protocolUnsupported'));
          }
          refresh();
        }
      },
    );
    const unsubTask = window?.ipc?.on('taskStatusChange', (status: string) => {
      const busy = isQueueBusy(status);
      setTaskBusy(busy);
    });
    const unsubUpdate = window?.ipc?.on(
      'py-engine-update-available',
      (info: PyEngineUpdateInfo & { engineId?: string }) => {
        if (info.engineId && info.engineId !== 'faster-whisper') return;
        setUpdateInfo(info);
      },
    );
    const unsubDownload = window?.ipc?.on(
      'downloadProgress',
      (_model: string, progressValue: number) => {
        setGlobalDownloading(progressValue >= 0 && progressValue < 1);
        if (progressValue >= 1) void updateSystemInfo();
      },
    );
    return () => {
      statusEpoch.current++;
      modelEpoch.current++;
      unsubProgress?.();
      unsubTask?.();
      unsubUpdate?.();
      unsubDownload?.();
    };
  }, [refresh, updateSystemInfo, t]);

  // model/Refresh the list and engine status at the same time after engine changes, Ensure that the left column ready point is updated immediately
  const handleResourcesUpdate = useCallback(() => {
    void updateSystemInfo();
    void refresh();
  }, [updateSystemInfo, refresh]);

  const handleSaveWhisperCommand = async () => {
    if (await engineSettings.persistence.save())
      toast.success(t('engines.localCli.commandSaved'));
  };

  // localCli "enable" Inherit useLocalWhisper: After opening the task page "engine ▸ model" The selector will list the local command line.
  const handleToggleLocalCli = (value: boolean) => {
    engineSettings.change({ useLocalWhisper: value });
  };

  // Variants currently installed (manifest Source); Not installed/Old installation button cpu Keep everything in mind.
  const installedVariantOf = (): 'cpu' | 'cuda' =>
    engineStatuses.fasterWhisper?.variant === 'cuda' ? 'cuda' : 'cpu';
  const isGpuVariantPlatform = () =>
    platform === 'win32' || platform === 'linux';

  /**
   * Unified runtime download entrance. coupleDevice=true (only in "Choose/Switch variant" time) Linked computing devices:
   * GPU package→auto; CPU package→cpu (CPU None included CUDA Runtime library, set cpu avoidable cublas Loading error).
   */
  const startEngineDownload = (
    variant: 'cpu' | 'cuda',
    coupleDevice = false,
  ) => {
    return engineOperation.run(
      async () => {
        const result = await window.ipc.invoke('start-py-engine-download', {
          source: binarySource,
          variant,
        });
        if (result?.success !== true)
          throw new Error(
            result?.error === 'engine_busy'
              ? t('engines.fasterWhisper.engineBusy')
              : result?.error === 'operation_in_progress'
                ? t('engines.fasterWhisper.operationInProgress')
                : result?.error || 'ENGINE_DOWNLOAD_FAILED',
          );
        return result;
      },
      () => {
        if (coupleDevice)
          engineSettings.change({
            fasterWhisperDevice: variant === 'cuda' ? 'auto' : 'cpu',
          });
      },
    );
  };

  const handleStartDownload = () =>
    startEngineDownload(isGpuVariantPlatform() ? selectedVariant : 'cpu', true);

  // Repair/Upgrade inherits installed variants; Download the target variant explicitly when switching variants andLinkage devices.
  const handleRepair = () => startEngineDownload(installedVariantOf());

  const handleSwitchVariant = (target: 'cpu' | 'cuda') => {
    setSelectedVariant(target);
    return startEngineDownload(target, true);
  };

  const handleCheckUpdate = () =>
    engineOperation.run(
      async () => {
        const result = await window.ipc.invoke('check-py-engine-update', {
          source: binarySource,
          variant: installedVariantOf(),
        });
        if (
          result?.success !== true ||
          !result.info ||
          typeof result.info.hasUpdate !== 'boolean' ||
          typeof result.info.protocolSupported !== 'boolean'
        )
          throw new Error(
            result?.error || t('engines.fasterWhisper.checkFailed'),
          );
        if (!result.info.protocolSupported)
          throw new Error(t('engines.fasterWhisper.protocolUnsupported'));
        return result;
      },
      (result) => {
        const info = result.info as PyEngineUpdateInfo;
        setUpdateInfo(info);
        if (info.hasUpdate) {
          toast.success(t('engines.fasterWhisper.updateAvailable'));
        } else {
          toast.success(t('engines.fasterWhisper.upToDate'));
        }
      },
    );

  const handleUpgrade = () => startEngineDownload(installedVariantOf());

  const handleUninstall = () => {
    setShowUninstallConfirm(false);
    return engineOperation.run(
      async () => {
        const result = await window.ipc.invoke('uninstall-py-engine');
        if (result?.success !== true)
          throw new Error(
            result?.error === 'engine_busy'
              ? t('engines.fasterWhisper.engineBusy')
              : result?.error === 'operation_in_progress'
                ? t('engines.fasterWhisper.operationInProgress')
                : result?.error || 'ENGINE_UNINSTALL_FAILED',
          );
        return result;
      },
      () => {
        setVerifying(false);
        setUpdateInfo(null);
        void refresh();
      },
    );
  };

  const handleImportRuntime = () =>
    engineOperation.run(
      async () => {
        setIsImporting(true);
        try {
          const result = await window.ipc.invoke('import-py-engine');
          if (result?.canceled) return result;
          if (result?.success !== true) {
            const error =
              result?.error === 'engine_busy'
                ? t('engines.fasterWhisper.engineBusy')
                : result?.error === 'operation_in_progress'
                  ? t('engines.fasterWhisper.operationInProgress')
                  : result?.error || 'ENGINE_IMPORT_FAILED';
            throw new Error(t('engines.fasterWhisper.importFailed', { error }));
          }
          return result;
        } finally {
          setIsImporting(false);
          void refresh();
        }
      },
      (result) => {
        if (result.canceled) return;
        if (result.variant === 'cuda') {
          engineSettings.change({ fasterWhisperDevice: 'auto' });
        }
        toast.success(
          t('engines.fasterWhisper.importSuccess', {
            variant: t(
              `engines.fasterWhisper.variant.${result.variant || 'cpu'}`,
            ),
          }),
        );
      },
    );

  const handleDeviceChange = (value: string) => {
    const next = value as 'auto' | 'cpu' | 'cuda';
    engineSettings.change({ fasterWhisperDevice: next });
  };

  const handleComputeTypeChange = (value: string) => {
    engineSettings.change({ fasterWhisperComputeType: value });
  };

  const fasterStatus = engineStatuses.fasterWhisper;
  const installedVariant: 'cpu' | 'cuda' | undefined = fasterStatus?.variant;
  // GPU Package only Win/Linux provide; Mandatory for other platforms cpu.
  const gpuVariantAvailable = platform === 'win32' || platform === 'linux';
  const effectiveSelectedVariant: 'cpu' | 'cuda' = gpuVariantAvailable
    ? selectedVariant
    : 'cpu';
  const isDownloading =
    downloadProgress?.status === 'downloading' ||
    downloadProgress?.status === 'extracting' ||
    fasterStatus?.state === 'downloading';
  const fasterInstalled = fasterStatus?.state === 'ready';
  const fasterBroken = fasterStatus?.state === 'error';
  const showVerifying = verifying || downloadProgress?.status === 'verifying';
  const hasUpdate = !!(updateInfo?.hasUpdate && updateInfo.protocolSupported);
  const localCliReady =
    engineSettings.persistence.loaded &&
    engineSettings.acknowledged.useLocalWhisper &&
    Boolean(engineSettings.acknowledged.whisperCommand.trim());

  // safety net: Once the engine is confirmed ready/broken, clear immediately "Under detection" logo
  useEffect(() => {
    if (verifying && (fasterInstalled || fasterBroken)) setVerifying(false);
  }, [verifying, fasterInstalled, fasterBroken]);

  // Device options converge with installed variants: CPU The package is not exposed cuda (Can't use it, After avoiding wrong selection cublas Report an error);
  // GPU package(cuda) only provided auto/cpu/cuda; macOS Everlasting cuda.
  const deviceOptions =
    platform === 'darwin'
      ? ['auto', 'cpu']
      : installedVariant === 'cuda'
        ? ['auto', 'cpu', 'cuda']
        : ['auto', 'cpu'];

  // sherpa Show the ready status of each family in the group (Shared built-in runtime library, The difference is in the model).
  const sherpaFamilies = SHERPA_FAMILIES.map((engine) => {
    if (engine === 'funasr') {
      return {
        engine,
        modelsReady: funasrModelsReady,
        status: engineStatuses.funasr,
      };
    }
    if (engine === 'qwen') {
      return {
        engine,
        modelsReady: qwenModelsReady,
        status: engineStatuses.qwen,
      };
    }
    if (engine === 'fireRedAsr') {
      return {
        engine,
        modelsReady: fireRedModelsReady,
        status: engineStatuses.fireRedAsr,
      };
    }
    return {
      engine,
      modelsReady: parakeetModelsReady,
      status: engineStatuses.parakeet,
    };
  });
  const sherpaAnyReady = sherpaFamilies.some((f) => f.modelsReady);

  // left column "Cloud dictation" Group entry list (Brand singleton + Protocol default slot + Custom instance + Orphans tell the truth).
  const cloudViews = useMemo(
    () => buildCloudViews(asr.providers),
    [asr.providers],
  );

  /**
   * View normalization: 'overview' for overview; historical legacy 'cloud' (Old single cloud portal) mapped to first
   * Configured entries; cloud:* The hit list is a cloud view; The rest are in local view (Unknown value falls builtin).
   */
  const selectedRaw = selectedView as string;
  const isOverview = selectedRaw === 'overview';
  const activeCloudView = (() => {
    if (isOverview) return null;
    if (selectedRaw === 'cloud') {
      const vid = resolveLegacyCloudView(asr.providers);
      return cloudViews.find((v) => v.viewId === vid) ?? null;
    }
    return cloudViews.find((v) => v.viewId === selectedRaw) ?? null;
  })();
  const effectiveLocalView: LocalEngineView = (
    LOCAL_ENGINE_VIEWS as readonly string[]
  ).includes(selectedRaw)
    ? (selectedRaw as LocalEngineView)
    : 'builtin';

  /**
   * The selected state continues to converge after the instance is loaded.: legacy 'cloud' Write back to new format; invalid cloud:* view
   * (Custom entry deleted / Type is offline and has no orphan instances / old format id) Prioritize the first drop of the same type
   * entry (Such as OpenAI Default slot), If there are no similar entries, then it will be dropped. builtin.
   */
  useEffect(() => {
    if (!asr.loaded) return;
    const raw = selectedView as string;
    if (raw === 'cloud') {
      setSelectedView(resolveLegacyCloudView(asr.providers) as EngineView);
      return;
    }
    const typeId = cloudViewTypeId(raw);
    if (!typeId || cloudViews.some((v) => v.viewId === raw)) return;
    const sameType = cloudViews.find((v) => v.type.id === typeId);
    setSelectedView((sameType?.viewId ?? 'builtin') as EngineView);
  }, [asr.loaded, asr.providers, cloudViews, selectedView, setSelectedView]);

  const readyBadge = (
    <Badge variant="outline" className="border-success/40 text-success">
      {t('engines.statusAvailable')}
    </Badge>
  );

  const renderEngineBadge = (view: LocalEngineView) => {
    if (
      (!statusLoaded && view !== 'localCli') ||
      (view === 'builtin' && !systemInfoLoaded)
    )
      return <Badge variant="secondary">{t('engines.statusUnknown')}</Badge>;
    if (view === 'sherpa') {
      // group logo: Any family is considered available when it is ready; Otherwise, you will be prompted to download the model. (The runtime library is built-in, None"Not installed"state).
      return sherpaAnyReady ? (
        readyBadge
      ) : (
        <Badge variant="outline" className="border-primary/40 text-primary">
          {t('engines.sherpa.needsModels')}
        </Badge>
      );
    }
    const engine = view;
    if (engine === 'fasterWhisper') {
      if (isImporting) {
        return (
          <Badge variant="secondary" className="shrink-0">
            {t('engines.fasterWhisper.importing')}
          </Badge>
        );
      }
      if (isDownloading) {
        return (
          <Badge variant="secondary" className="shrink-0">
            {t('engines.fasterWhisper.downloading')}
          </Badge>
        );
      }
      if (showVerifying) {
        return (
          <Badge variant="secondary" className="shrink-0">
            {t('engines.fasterWhisper.verifying')}
          </Badge>
        );
      }
      if (fasterInstalled) return readyBadge;
      if (fasterBroken) {
        return (
          <Badge variant="destructive" className="shrink-0">
            {t('engines.fasterWhisper.installError')}
          </Badge>
        );
      }
      return (
        <Badge variant="outline" className="shrink-0 text-muted-foreground">
          {t('engines.fasterWhisper.notInstalled')}
        </Badge>
      );
    }
    if (engine === 'localCli') {
      return localCliReady ? (
        <Badge variant="secondary">{t('engines.cloud.configured')}</Badge>
      ) : (
        <Badge variant="outline" className="shrink-0 text-muted-foreground">
          {t('engines.localCli.notConfigured')}
        </Badge>
      );
    }
    // builtin: Built-in runtime requires no installation; Not installed ggml When modeling, you are prompted to download the model..
    if ((systemInfo.modelsInstalled?.length ?? 0) > 0) return readyBadge;
    return (
      <Badge variant="outline" className="border-primary/40 text-primary">
        {t('engines.builtin.needsModels')}
      </Badge>
    );
  };

  const engineTone = (view: LocalEngineView): StatusTone => {
    if (
      (statusError && view !== 'localCli') ||
      (modelError && view === 'builtin')
    )
      return 'error';
    if (view === 'sherpa') return sherpaAnyReady ? 'ready' : 'pending';
    if (view === 'fasterWhisper') {
      if (isImporting || isDownloading || showVerifying) return 'downloading';
      if (fasterInstalled) return 'ready';
      if (fasterBroken) return 'error';
      return 'pending';
    }
    if (view === 'localCli') return localCliReady ? 'ready' : 'pending';
    // builtin: Built-in runtime is always available, But if no model is installed, it cannot be transferred., Present as to-do.
    return (systemInfo.modelsInstalled?.length ?? 0) > 0 ? 'ready' : 'pending';
  };

  const engineName = (view: LocalEngineView) => t(`engines.${view}.name`);

  // Engine Featured Tags: sherpa group display FunASR / Qwen3-ASR / FireRedASR Three platforms, Let users see at a glance
  // The engine supports all three platforms simultaneously; Other engine display capability keywords (Such as NVIDIA / high speed / Apple chip).
  const engineTags = (view: LocalEngineView): string[] => {
    const raw = t(`engines.${view}.tags`, { returnObjects: true });
    return Array.isArray(raw) ? (raw as string[]) : [];
  };

  const statusLabel = (tone: StatusTone) => t(`engines.status.${tone}`);

  const handleBinarySourceChange = (s: DownloadSource) => {
    setBinarySource(s);
    persistDownloadSource(s);
  };

  // Engine binary download source (GitHub / Domestic acceleration / GitCode): in "Click to download/When upgrading" Select within the bubble,
  // Unify the same bubble interaction with each model download source.
  const binarySourceConfig: DownloadSourceConfig = {
    value: binarySource,
    options: (['github', 'ghproxy', 'gitcode'] as DownloadSource[]).map(
      (s) => ({
        value: s,
        label:
          s === 'github'
            ? 'GitHub'
            : s === 'gitcode'
              ? 'GitCode'
              : t('ghProxy'),
      }),
    ),
    onChange: (s) => handleBinarySourceChange(s as DownloadSource),
    label: t('engines.fasterWhisper.downloadSource'),
    confirmLabel: commonT('startDownload'),
    // Copy link reflects target variant: Get the installed variant when installed (upgrade bubble), If not installed, take the current selection. (Install bubble).
    getCopyUrl: (s) =>
      resolveModelDownloadUrl(
        'pyEngine',
        s,
        undefined,
        fasterInstalled ? installedVariant || 'cpu' : effectiveSelectedVariant,
      ),
  };

  const fasterWhisperPanelProps = {
    status: fasterStatus,
    isDownloading,
    downloadProgress,
    showVerifying,
    fasterInstalled,
    fasterBroken,
    hasUpdate,
    checkingUpdate: engineOperation.busy,
    taskBusy: taskBusy || !statusLoaded || engineOperation.busy,
    device,
    computeType,
    deviceOptions,
    updateInfo,
    binarySourceConfig,
    selectedVariant: effectiveSelectedVariant,
    onSelectedVariantChange: (v: 'cpu' | 'cuda') => setSelectedVariant(v),
    installedVariant,
    gpuVariantAvailable,
    nvidiaSupported,
    onDownload: handleStartDownload,
    onRepair: handleRepair,
    onSwitchVariant: handleSwitchVariant,
    onUninstall: () => setShowUninstallConfirm(true),
    onCheckUpdate: handleCheckUpdate,
    onUpgrade: handleUpgrade,
    onDeviceChange: handleDeviceChange,
    onComputeTypeChange: handleComputeTypeChange,
    onImport: handleImportRuntime,
    isImporting,
  };

  // New custom OpenAI Compatible instance and jump to its entry (Name required, Base URL Optional).
  const handleAddCustom = () => {
    const id = asr.addCustomInstance(
      ASR_OPENAI_COMPATIBLE,
      customName,
      customApiUrl,
    );
    if (!id) return;
    setAddCustomOpen(false);
    setCustomName('');
    setCustomApiUrl('');
    if (id) {
      setSelectedView(
        cloudCustomViewId(ASR_OPENAI_COMPATIBLE, id) as EngineView,
      );
    }
  };

  // Overview data: local readiness / Number of cloud configurations / Starting path ready state
  const localReadyCount = LOCAL_ENGINE_VIEWS.filter(
    (v) => engineTone(v) === 'ready',
  ).length;
  const cloudConfiguredCount = cloudViews.filter((v) => v.configured).length;
  const firstCloudViewId =
    cloudViews.find((v) => v.configured)?.viewId ??
    cloudViews[0]?.viewId ??
    null;

  const renderRuntimePanel = () => {
    if (
      !asr.loaded &&
      (selectedRaw === 'cloud' || selectedRaw.startsWith('cloud:'))
    )
      return null;
    if (isOverview) {
      return (
        <EngineOverviewPanel
          localReadyCount={localReadyCount}
          localTotal={LOCAL_ENGINE_VIEWS.length}
          cloudConfiguredCount={cloudConfiguredCount}
          cloudTotal={cloudViews.length}
          builtinReady={(systemInfo.modelsInstalled?.length ?? 0) > 0}
          firstCloudViewId={firstCloudViewId}
          anyCloudConfigured={cloudConfiguredCount > 0}
          onOpenView={(viewId) => setSelectedView(viewId as EngineView)}
        />
      );
    }
    if (activeCloudView) {
      return (
        <CloudProviderPanel
          view={activeCloudView}
          onUpdateField={asr.updateInstanceField}
          onMaterialize={asr.addInstance}
          onRemove={asr.removeInstance}
          drafts={asr.persistence}
        />
      );
    }
    if (effectiveLocalView === 'fasterWhisper') {
      if (!engineSettings.persistence.loaded) return null;
      return <FasterWhisperPanel {...fasterWhisperPanelProps} />;
    }
    if (effectiveLocalView === 'sherpa') {
      return (
        <SherpaEngineGroupPanel
          runtime={sherpa}
          families={sherpaFamilies}
          systemInfo={systemInfo}
          systemInfoLoaded={systemInfoLoaded}
          globalDownloading={globalDownloading}
          onUpdate={handleResourcesUpdate}
        />
      );
    }
    if (effectiveLocalView === 'localCli') {
      if (!engineSettings.persistence.loaded) return null;
      return (
        <LocalCliPanel
          whisperCommand={whisperCommand}
          onCommandChange={(value) =>
            engineSettings.change({ whisperCommand: value }, null)
          }
          onSave={handleSaveWhisperCommand}
          enabled={localCliEnabled}
          onToggleEnabled={handleToggleLocalCli}
        />
      );
    }
    return <BuiltinPanel />;
  };

  return (
    <TooltipProvider delayDuration={150}>
      {/* Master-slave double column panel: left = Dictation engine checklist (Overview + local group + Cloud group), right = Details. */}
      <div className="flex h-full min-h-0 flex-col gap-2">
        {engineOperation.error && (
          <div
            role="alert"
            data-engine-operation-error
            className="shrink-0 max-h-48 overflow-y-auto space-y-2 bg-destructive/10 p-3 text-sm"
          >
            <p>{t('engines.operationFailed')}</p>
            <p>{t('engines.operationRepair')}</p>
            <details>
              <summary>{commonT('saveState.details')}</summary>
              <p className="break-all whitespace-pre-wrap">
                {engineOperation.error}
              </p>
            </details>
            <Button
              size="sm"
              variant="outline"
              disabled={engineOperation.busy}
              onClick={engineOperation.retry}
            >
              <RefreshCw className="mr-2 h-4 w-4" />
              {t('engines.operationRetry')}
            </Button>
          </div>
        )}
        {(statusError || modelError) && (
          <div
            role="alert"
            data-engine-status-error
            className="shrink-0 max-h-48 overflow-y-auto space-y-2 bg-destructive/10 p-3 text-sm"
          >
            <p>{t('engines.statusReadFailed')}</p>
            <details>
              <summary>{commonT('saveState.details')}</summary>
              <p className="break-all whitespace-pre-wrap">
                {[statusError, modelError].filter(Boolean).join('\n')}
              </p>
            </details>
            <Button size="sm" variant="outline" onClick={handleResourcesUpdate}>
              <RefreshCw className="mr-2 h-4 w-4" />
              {t('engines.operationRetry')}
            </Button>
          </div>
        )}
        <ProviderPersistenceStatus
          state={asr.persistence}
          quiet={!activeCloudView}
        />
        {(engineSettings.persistence.loadError ||
          engineSettings.persistence.error ||
          engineSettings.persistence.isDirty ||
          (!activeCloudView &&
            !isOverview &&
            ['localCli', 'fasterWhisper'].includes(effectiveLocalView))) && (
          <SettingsPersistenceStatus state={engineSettings.persistence} />
        )}
        <div className="grid flex-1 min-h-0 grid-cols-1 gap-2.5 md:grid-cols-[248px_minmax(0,1fr)]">
          <Panel className="min-h-0 overflow-hidden">
            <PanelHeader
              title={t('engines.masterTitle')}
              actions={
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-6 w-6"
                  disabled={!asr.loaded}
                  aria-label={t('cloudAsr.addCustom')}
                  onClick={() => setAddCustomOpen(true)}
                >
                  <Plus className="h-3.5 w-3.5" />
                </Button>
              }
            />
            <nav className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1.5">
              {/* Overview first item: Unified floor-to-ceiling view of three configuration pages */}
              <button
                type="button"
                aria-current={isOverview ? 'true' : undefined}
                onClick={() => setSelectedView('overview' as EngineView)}
                className={cn(
                  'relative flex w-full items-center gap-2 rounded-md px-2 py-2 text-left text-[13px] transition-colors',
                  isOverview
                    ? 'bg-primary/10 font-medium text-primary before:absolute before:inset-y-2 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
                    : 'text-foreground hover:bg-accent',
                )}
              >
                <span
                  className={cn(
                    'flex h-6 w-6 flex-none items-center justify-center rounded-md',
                    isOverview
                      ? 'bg-primary/15 text-primary'
                      : 'bg-muted text-muted-foreground',
                  )}
                >
                  <LayoutGrid className="h-3.5 w-3.5" />
                </span>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{t('engines.overview.name')}</span>
                  <span className="truncate text-[11px] font-normal text-muted-foreground">
                    {t('engines.overview.subtitle')}
                  </span>
                </span>
              </button>

              <div className="label-caps px-2 pb-1 pt-2.5">
                {t('engines.groups.local')}
              </div>
              {LOCAL_ENGINE_VIEWS.map((id) => {
                const active =
                  !activeCloudView && !isOverview && effectiveLocalView === id;
                const tone = engineTone(id);
                const tags = engineTags(id);
                return (
                  <button
                    key={id}
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => setSelectedView(id)}
                    className={cn(
                      'relative flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
                      active
                        ? 'bg-primary/10 font-medium text-primary before:absolute before:inset-y-2 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
                        : 'text-foreground hover:bg-accent',
                    )}
                  >
                    <EngineIcon engine={id} className="mt-1 h-4 w-4 shrink-0" />
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="flex items-center gap-2">
                        <span className="min-w-0 truncate">
                          {engineName(id)}
                        </span>
                        <span className="ml-auto flex shrink-0">
                          <StatusDot tone={tone} label={statusLabel(tone)} />
                        </span>
                      </span>
                      {tags.length > 0 && (
                        <span className="mt-1 flex flex-wrap gap-1">
                          {tags.map((tag) => (
                            <span
                              key={tag}
                              className={cn(
                                'rounded px-1.5 py-0.5 text-[10px] font-normal leading-none',
                                active
                                  ? 'bg-primary/15 text-primary'
                                  : 'bg-muted text-muted-foreground',
                              )}
                            >
                              {tag}
                            </span>
                          ))}
                        </span>
                      )}
                    </span>
                  </button>
                );
              })}

              <div className="label-caps px-2 pb-1 pt-2.5">
                {t('engines.groups.cloud')}
              </div>
              {(asr.loaded ? cloudViews : []).map((v) => {
                const active = activeCloudView?.viewId === v.viewId;
                const tone: StatusTone = v.configured ? 'ready' : 'pending';
                return (
                  <button
                    key={v.viewId}
                    type="button"
                    aria-current={active ? 'true' : undefined}
                    onClick={() => setSelectedView(v.viewId as EngineView)}
                    className={cn(
                      'relative flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[13px] transition-colors',
                      active
                        ? 'bg-primary/10 font-medium text-primary before:absolute before:inset-y-1.5 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
                        : 'text-foreground hover:bg-accent',
                    )}
                  >
                    <ProviderBrandIcon icon={v.icon} iconImg={v.iconImg} />
                    <span className="min-w-0 flex-1 truncate" title={v.label}>
                      {v.label}
                    </span>
                    <StatusDot
                      tone={tone}
                      label={
                        v.configured
                          ? t('engines.cloud.configured')
                          : t('engines.cloud.notConfigured')
                      }
                    />
                  </button>
                );
              })}
              {/* Fixed at the end of the cloud group "Add customization": Access any OpenAI Compatible endpoints */}
              <button
                type="button"
                onClick={() => setAddCustomOpen(true)}
                disabled={!asr.loaded}
                className="flex w-full items-center gap-2 rounded-md border border-dashed border-border-strong px-2 py-1.5 text-left text-[13px] text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
              >
                <span className="flex h-6 w-6 flex-shrink-0 items-center justify-center">
                  <Plus className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1 truncate">
                  {t('cloudAsr.addCustom')}
                </span>
              </button>
            </nav>
          </Panel>

          {/* right column: Select engine runtime / Cloud service provider configuration + Model list (Independent vertical scrolling) */}
          <Panel className="min-h-0 overflow-hidden">
            <div className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-2.5">
              <div className="min-w-0">
                <h2 className="text-[15px] font-semibold leading-tight">
                  {isOverview
                    ? t('engines.overview.name')
                    : activeCloudView
                      ? activeCloudView.kind === 'brand'
                        ? activeCloudView.type.name
                        : activeCloudView.label
                      : engineName(effectiveLocalView)}
                </h2>
                {/* Default slot/Custom entries are subtitled with the full name of the type (Indicate agreement ownership) */}
                {isOverview && (
                  <p className="text-xs text-muted-foreground">
                    {t('engines.overview.subtitle')}
                  </p>
                )}
                {activeCloudView &&
                  (activeCloudView.kind === 'preset' ||
                    activeCloudView.kind === 'custom') && (
                    <p className="text-xs text-muted-foreground">
                      {activeCloudView.type.name}
                    </p>
                  )}
                {!isOverview &&
                  !activeCloudView &&
                  effectiveLocalView === 'sherpa' && (
                    <p className="text-xs text-muted-foreground">
                      {t('engines.sherpa.subtitle')}
                    </p>
                  )}
              </div>
              {!isOverview &&
                (activeCloudView ? (
                  activeCloudView.configured ? (
                    <Badge variant="secondary">
                      {t('engines.cloud.configured')}
                    </Badge>
                  ) : (
                    <Badge
                      variant="outline"
                      className="border-primary/40 text-primary"
                    >
                      {t('engines.cloud.notConfigured')}
                    </Badge>
                  )
                ) : (
                  renderEngineBadge(effectiveLocalView)
                ))}
            </div>

            <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
              {renderRuntimePanel()}

              {/* sherpa The group's model manifest is rendered inline by the group panel; Cloud service provider has no local model list (The model is configured within the panel). */}
              {!isOverview &&
                !activeCloudView &&
                effectiveLocalView !== 'sherpa' && (
                  <div className="border-t pt-4">
                    <ModelLibrarySection
                      engine={effectiveLocalView}
                      systemInfo={systemInfo}
                      systemInfoLoaded={systemInfoLoaded}
                      globalDownloading={globalDownloading}
                      onUpdate={handleResourcesUpdate}
                    />
                  </div>
                )}
            </div>
          </Panel>
        </div>
      </div>

      {/* Add customization OpenAI Compatible instances */}
      <Dialog open={addCustomOpen} onOpenChange={setAddCustomOpen}>
        <DialogContent className="sm:max-w-[400px]">
          <DialogHeader>
            <DialogTitle>{t('cloudAsr.addCustom')}</DialogTitle>
            <DialogDescription>{t('cloudAsr.addCustomDesc')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <label htmlFor="asr-custom-name" className="text-sm font-medium">
                {t('cloudAsr.instanceName')}
                <span className="text-destructive"> *</span>
              </label>
              <Input
                id="asr-custom-name"
                value={customName}
                onChange={(e) => setCustomName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && customName.trim()) handleAddCustom();
                }}
              />
            </div>
            <div className="space-y-2">
              <label htmlFor="asr-custom-url" className="text-sm font-medium">
                {t('cloudAsr.baseUrlOptional')}
              </label>
              <Input
                id="asr-custom-url"
                value={customApiUrl}
                onChange={(e) => setCustomApiUrl(e.target.value)}
                placeholder="https://api.openai.com/v1"
                className="font-mono"
              />
            </div>
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              className="gap-1.5"
              onClick={() => {
                setAddCustomOpen(false);
                setCustomName('');
                setCustomApiUrl('');
              }}
            >
              <X className="h-4 w-4" />
              {commonT('cancel')}
            </Button>
            <Button
              className="gap-1.5"
              disabled={!customName.trim()}
              onClick={handleAddCustom}
            >
              <Plus className="h-4 w-4" />
              {t('cloudAsr.addCustom')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <AlertDialog
        open={showUninstallConfirm}
        onOpenChange={setShowUninstallConfirm}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {t('engines.fasterWhisper.uninstall')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('engines.fasterWhisper.uninstallConfirm')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="gap-1.5">
              <X className="h-4 w-4" />
              {commonT('cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              className="gap-1.5 bg-destructive text-destructive-foreground hover:bg-destructive/90"
              onClick={handleUninstall}
            >
              <Trash2 className="h-4 w-4" />
              {t('engines.fasterWhisper.uninstall')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TooltipProvider>
  );
};

export default EngineModelTab;
