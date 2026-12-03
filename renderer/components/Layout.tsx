import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import Link from 'next/link';
import Image from 'next/image';
import { Button } from '@/components/ui/button';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  AlertCircle,
  AudioLines,
  BookOpenText,
  Boxes,
  Captions,
  CheckCircle2,
  Clapperboard,
  CloudDownload,
  Compass,
  Cpu,
  Github,
  HelpCircle,
  Home,
  Keyboard,
  Languages,
  Loader2,
  MessageCircleQuestion,
  Mic,
  PenLine,
  RefreshCw,
  Search,
  ScrollText,
  Settings,
  Sparkles,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { ThemeToggle } from './ThemeToggle';
import ActivityCenter from './ActivityCenter';
import AssistantPanel from './assistant/AssistantPanel';
import { useAssistant } from '../context/AssistantContext';
import CommandPalette from './CommandPalette';
import { cn, openUrl } from 'lib/utils';
import { hasAnyModelAnyEngine } from 'lib/engineModels';
import { isProviderConfigured } from '../../types/provider';
import { isAsrProviderConfigured } from '../../types/asrProvider';
import { isTtsProviderConfigured } from '../../types/ttsProvider';
import { TASK_TYPES } from 'lib/taskTypes';
import { useRouter } from 'next/router';
import { toast } from 'sonner';
import { Toaster } from '@/components/ui/sonner';
import { useTranslation } from 'next-i18next';
import { useTheme } from 'next-themes';
import { UpdateDialog } from './UpdateDialog';
import { LogDialog } from './LogDialog';
import { DiagnosticsDialog } from './diagnostics/DiagnosticsDialog';
import { PreviousRunNoticeToast } from './diagnostics/PreviousRunNoticeToast';
import OnboardingDialog from './onboarding/OnboardingDialog';
import ShortcutsHelpDialog from './ShortcutsHelpDialog';
import FaqDialog from './FaqDialog';
import { useHotkeys, isMacPlatform } from 'hooks/useHotkeys';
import { useRadixPointerEventsGuard } from 'hooks/useRadixPointerEventsGuard';
import packageInfo from '../../package.json';
import { deriveGpuDisplayState } from '@/components/settings/gpu/gpuDisplayState';
import { backendDisplay } from '@/components/settings/gpu/gpuUtils';
import type { GpuMode } from '../../types/addon';
import {
  MAC_SIDEBAR_TRAFFIC_LIGHT_CLEARANCE,
  WIN_CAPTION_BUTTONS_WIDTH,
} from '../../types/windowChrome';

// Type definition for update status
interface UpdateStatus {
  status: string;
  version?: string;
  progress?: number;
  error?: string;
  releaseNotes?: string;
}

interface NavItemDef {
  href: string;
  labelKey: string;
  icon: LucideIcon;
  isActive: (asPath: string) => boolean;
}

/** Task group: ordered by creative pipeline (Launchpad → Download → Subtitles → Proofread → Compose → Dubbing) */
const NAV_TASK_ITEMS: NavItemDef[] = [
  {
    href: 'home',
    labelKey: 'nav.launchpad',
    icon: Home,
    isActive: (p) =>
      p.includes('home') ||
      p.includes('recent-tasks') ||
      p.includes('/processing-result'),
  },
  {
    href: 'download',
    labelKey: 'nav.download',
    icon: CloudDownload,
    isActive: (p) => p.includes('/download'),
  },
  {
    href: 'tasks/generate-translate',
    labelKey: 'nav.subtitles',
    icon: Captions,
    isActive: (p) => p.includes('/tasks/'),
  },
  {
    href: 'proofread',
    labelKey: 'nav.proofread',
    icon: PenLine,
    isActive: (p) => p.includes('proofread'),
  },
  {
    href: 'subtitleMerge',
    labelKey: 'nav.compose',
    icon: Clapperboard,
    isActive: (p) => p.includes('subtitleMerge'),
  },
  {
    href: 'dubbing',
    labelKey: 'nav.dubbing',
    icon: Mic,
    isActive: (p) => p.includes('/dubbing'),
  },
  {
    href: 'toolbox',
    labelKey: 'nav.toolbox',
    icon: Boxes,
    isActive: (p) => p.includes('/toolbox'),
  },
];

/** Configuration group: Engines / Translation / Glossary / Voices */
const NAV_CONFIG_ITEMS: NavItemDef[] = [
  {
    href: 'engines',
    labelKey: 'nav.engines',
    icon: Cpu,
    // Resource center has been split: /engines and legacy /resources, /modelsControl redirects all land here.
    isActive: (p) =>
      p.includes('/engines') ||
      p.includes('/resources') ||
      p.includes('/modelsControl'),
  },
  {
    href: 'translation',
    labelKey: 'nav.translation',
    icon: Languages,
    isActive: (p) =>
      p.includes('/translation') || p.includes('/translateControl'),
  },
  {
    href: 'glossary',
    labelKey: 'nav.glossary',
    icon: BookOpenText,
    isActive: (p) => p.includes('/glossary'),
  },
  {
    href: 'ttsServices',
    labelKey: 'nav.voices',
    icon: AudioLines,
    isActive: (p) => p.includes('ttsServices'),
  },
];

const NAV_SETTINGS_ITEM: NavItemDef = {
  href: 'settings',
  labelKey: 'nav.settings',
  icon: Settings,
  isActive: (p) => p.includes('settings'),
};

/** Flat list: for breadcrumb positioning and route prefetching */
const NAV_ITEMS: NavItemDef[] = [
  ...NAV_TASK_ITEMS,
  ...NAV_CONFIG_ITEMS,
  NAV_SETTINGS_ITEM,
];

// i18n language packs used by all pages: preload once when idle after initial render to avoid per-page on-demand fetch switching delays
const PREFETCH_NAMESPACES = [
  'common',
  'home',
  'tasks',
  'launchpad',
  'settings',
  'translateControl',
  'glossary',
  'resources',
  'subtitleMerge',
  'parameters',
  'modelsControl',
  'download',
  'toolbox',
];

/** Vertical navigation item: icon on top, text below (P0 navigation spec), selected state = subtle background + left edge indicator bar */
function NavItem({
  item,
  locale,
  asPath,
  label,
  hrefOverride,
  onClick,
}: {
  item: NavItemDef;
  locale: string;
  asPath: string;
  label: string;
  hrefOverride?: string;
  onClick?: (e: React.MouseEvent) => void;
}) {
  const Icon = item.icon;
  const active = item.isActive(asPath);
  const targetHref = hrefOverride ?? item.href;
  return (
    <Link
      href={`/${locale}/${targetHref}`}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      className={cn(
        'titlebar-no-drag relative flex h-12 w-[52px] shrink-0 flex-col items-center justify-center gap-1 rounded-lg transition-colors [@media(max-height:760px)]:h-10',
        active
          ? 'bg-primary/10 text-primary before:absolute before:inset-y-3 before:-left-1.5 before:w-[3px] before:rounded-r-full before:bg-primary'
          : 'text-muted-foreground hover:bg-accent hover:text-foreground',
      )}
    >
      <Icon className="h-[19px] w-[19px] flex-shrink-0" strokeWidth={1.8} />
      <span className="text-[11px] font-medium leading-none">{label}</span>
    </Link>
  );
}

// Radix: opening a Dialog synchronously inside DropdownMenuItem competes with the menu closing for body
// pointer-events; defer opening until the end of the current event loop (after menu starts closing) to avoid leftover lock breaking the whole page
const openAfterMenuClose = (open: () => void) => setTimeout(open, 0);

const Layout = ({ children }) => {
  const assistant = useAssistant();
  const { t, i18n } = useTranslation('common');
  const { resolvedTheme } = useTheme();
  const locale = i18n.language;
  const router = useRouter();
  // Clean up any leftover Radix body pointer-events lock (prevents the whole page from freezing after opening and closing a dialog from the help menu)
  useRadixPointerEventsGuard();
  const gpuModeLabel = (mode: GpuMode) =>
    t(
      mode === 'auto'
        ? 'gpuModeAuto'
        : mode === 'gpu-only'
          ? 'gpuModeGpuOnly'
          : 'gpuModeCpuOnly',
    );
  const { asPath } = router;
  // Top bar "page context": section name derived from the current route matching the nav item (chrome breadcrumb,
  // distinct from the hub page PageHeader content title — the former is persistent shell positioning, the latter is page content)
  const activeNav = NAV_ITEMS.find((item) => item.isActive(asPath));
  const currentSectionLabel = activeNav ? t(activeNav.labelKey) : '';
  const [updateAvailable, setUpdateAvailable] = useState(false);
  const [newVersion, setNewVersion] = useState('');
  const [releaseNotes, setReleaseNotes] = useState('');
  const [showUpdateDialog, setShowUpdateDialog] = useState(false);
  const [accelBadge, setAccelBadge] = useState<{
    mode: 'accel' | 'cpu' | 'pending' | 'warning';
    label: string;
    gpuMode: GpuMode;
  } | null>(null);
  const [showLogs, setShowLogs] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [showFaq, setShowFaq] = useState(false);
  const [showOnboarding, setShowOnboarding] = useState(false);
  const [showCommandPalette, setShowCommandPalette] = useState(false);
  const [lastSubtitleSlug, setLastSubtitleSlug] =
    useState('generate-translate');

  useEffect(() => {
    const syncFromStorage = () => {
      try {
        const saved = localStorage.getItem('lastSubtitleTaskType');
        if (
          saved &&
          ['generate-translate', 'generate', 'translate'].includes(saved)
        ) {
          setLastSubtitleSlug(saved);
        }
      } catch {
        /* ignore */
      }
    };

    syncFromStorage();

    const handleCustomChange = (e: CustomEvent<string>) => {
      if (
        e.detail &&
        ['generate-translate', 'generate', 'translate'].includes(e.detail)
      ) {
        setLastSubtitleSlug(e.detail);
      }
    };

    const handleStorageChange = (e: StorageEvent) => {
      if (
        e.key === 'lastSubtitleTaskType' &&
        e.newValue &&
        ['generate-translate', 'generate', 'translate'].includes(e.newValue)
      ) {
        setLastSubtitleSlug(e.newValue);
      }
    };

    window.addEventListener(
      'last-subtitle-task-type-changed',
      handleCustomChange as EventListener,
    );
    window.addEventListener('storage', handleStorageChange);

    return () => {
      window.removeEventListener(
        'last-subtitle-task-type-changed',
        handleCustomChange as EventListener,
      );
      window.removeEventListener('storage', handleStorageChange);
    };
  }, []);

  // Keep SSR / static export initial render consistent: write platform-specific layout values only after mount to avoid hydration mismatches
  const [modKey, setModKey] = useState('⌘');
  const [isMac, setIsMac] = useState(false);
  const [usesTitleBarOverlay, setUsesTitleBarOverlay] = useState(false);
  const [onboardingResumeStep, setOnboardingResumeStep] = useState<
    number | null
  >(null);
  const onboardingPausedRef = useRef(false);
  const [downloadPill, setDownloadPill] = useState<{
    model: string;
    progress: number;
    status: string;
  } | null>(null);
  const [taskRunning, setTaskRunning] = useState(false);
  // Multi-dimensional health status: whether local models exist and whether cloud providers are configured
  const [hasLocalModels, setHasLocalModels] = useState<boolean | null>(null);
  const [hasCloudProviders, setHasCloudProviders] = useState<boolean | null>(
    null,
  );
  const [healthError, setHealthError] = useState(false);
  const [cloudHealth, setCloudHealth] = useState<
    Array<{ name: string; status: string }>
  >([]);
  // Global online video download summary (status bar pill; main process broadcasts only when content changes)
  const [videoDownload, setVideoDownload] = useState<{
    running: boolean;
    activeCount: number;
    progress: number;
  } | null>(null);
  // Manual update check session: holds loading toast id while waiting for update-status terminal state
  const manualCheckRef = useRef<{ toastId: string | number } | null>(null);

  const checkUpdatesManually = useCallback(() => {
    if (manualCheckRef.current) return;
    manualCheckRef.current = {
      toastId: toast.loading(t('checkingForUpdates')),
    };
    window?.ipc?.invoke('check-for-updates').catch(() => {
      // Failure final state consists of update-status error The event ends uniformly
    });
  }, [t]);

  useEffect(() => {
    const mac = window?.ipc?.platform === 'darwin' || isMacPlatform();
    const overlayPlatform =
      window?.ipc?.platform === 'win32' || window?.ipc?.platform === 'linux';
    setModKey(mac ? '⌘' : 'Ctrl');
    setIsMac(mac);
    setUsesTitleBarOverlay(overlayPlatform);
  }, []);

  // Win/Linux: sync title bar overlay color with light/dark theme
  useEffect(() => {
    if (!usesTitleBarOverlay) return;
    const theme = resolvedTheme === 'light' ? 'light' : 'dark';
    void window?.ipc?.invoke('sync-title-bar-overlay', theme);
  }, [resolvedTheme, usesTitleBarOverlay]);

  useEffect(() => {
    // First launch (no installed models and not marked completed): automatically open onboarding guide
    (async () => {
      try {
        const settings = await window?.ipc?.invoke('getSettings');
        if (settings?.onboardingCompleted || settings?.useLocalWhisper) return;
        const info = await window?.ipc?.invoke('getSystemInfo', null);
        // Cross-engine readiness check: any engine with any model counts as ready, avoiding re-triggering onboarding when another engine already has a model installed
        if (!hasAnyModelAnyEngine(info)) {
          setShowOnboarding(true);
        }
      } catch (error) {
        console.error('Failed to check onboarding state:', error);
      }
    })();
  }, []);

  useEffect(() => {
    // Listen for message notifications
    const cleanupMessage = window?.ipc?.on('message', (res: string) => {
      toast(t('notification'), {
        description: t(res),
      });
      console.log(res);
    });

    // Monitor update status
    const cleanupUpdateStatus = window?.ipc?.on(
      'update-status',
      (status: UpdateStatus) => {
        if (status.status === 'available') {
          setUpdateAvailable(true);
          setNewVersion(status.version || '');
          setReleaseNotes(status.releaseNotes || '');
        }
        // Close manual check session: open dialog on available, show up-to-date toast on not-available, stay silent on error (global error toast already shown)
        if (
          manualCheckRef.current &&
          ['available', 'not-available', 'error'].includes(status.status)
        ) {
          toast.dismiss(manualCheckRef.current.toastId);
          manualCheckRef.current = null;
          if (status.status === 'available') {
            setShowUpdateDialog(true);
          } else if (status.status === 'not-available') {
            toast.success(t('alreadyLatestVersion'));
          }
        }
      },
    );

    // Application menu/Manual update check triggered by settings page
    const cleanupMenuCheck = window?.ipc?.on('menu-check-updates', () => {
      checkUpdatesManually();
    });
    const handleAppCheckUpdates = () => checkUpdatesManually();
    window.addEventListener('app-check-updates', handleAppCheckUpdates);
    // Triggered from the Settings "About" card to view logs
    const handleAppOpenLogs = () => setShowLogs(true);
    window.addEventListener('app-open-logs', handleAppOpenLogs);
    // Triggered from Settings "About" card, stall notices, and crash prompts to export diagnostics bundle
    const handleAppOpenDiagnostics = () => setShowDiagnostics(true);
    window.addEventListener('app-open-diagnostics', handleAppOpenDiagnostics);

    const backendLabels: Record<string, string> = {
      cuda: 'CUDA',
      vulkan: 'Vulkan',
      cpu: 'CPU',
      metal: 'Metal',
      coreml: 'CoreML',
      custom: 'Custom',
    };

    // Check acceleration status (all platforms: mac shows positive Metal/CoreML badge, CPU uses neutral wording)
    const checkGpuStatus = async () => {
      try {
        const env = await window?.ipc?.invoke('get-gpu-environment');
        if (!env) {
          setAccelBadge(null);
          return;
        }

        const settings = await window?.ipc?.invoke('getSettings');
        const active = await window?.ipc?.invoke('get-active-backend');
        const selected = await window?.ipc?.invoke(
          'get-selected-addon-version',
        );
        const customPath = await window?.ipc?.invoke('get-custom-addon-path');
        const gpuMode: GpuMode = settings?.gpuMode || 'auto';
        const state = deriveGpuDisplayState(
          env,
          gpuMode,
          active,
          selected,
          customPath,
        );

        if (state.isDarwin) {
          if (!active) {
            setAccelBadge(null);
          } else if (active.backend === 'cpu') {
            setAccelBadge({ mode: 'cpu', label: '', gpuMode });
          } else {
            setAccelBadge({
              mode: 'accel',
              label: backendDisplay(active),
              gpuMode,
            });
          }
          return;
        }

        switch (state.overviewKind) {
          case 'running':
            setAccelBadge({
              mode: 'accel',
              label: state.accelerationLabel,
              gpuMode,
            });
            break;
          case 'gpuOnlyOnCpu':
            setAccelBadge({ mode: 'warning', label: '', gpuMode });
            break;
          case 'gpuOnlyPending':
          case 'autoPending':
            setAccelBadge({ mode: 'pending', label: '', gpuMode });
            break;
          case 'cpuManual':
          case 'cpuFallback':
            setAccelBadge({ mode: 'cpu', label: '', gpuMode });
            break;
          default:
            setAccelBadge(null);
        }
      } catch (error) {
        console.error('Failed to check GPU status:', error);
      }
    };

    checkGpuStatus();

    // One-time migration notice (notification when gpuMode is auto-enabled)
    const checkMigrationNotice = async () => {
      try {
        const settings = await window?.ipc?.invoke('getSettings');
        if (settings?.gpuMigrationNotified === false) {
          toast.info(t('gpuMigrationNotice'), { duration: 10000 });
          await window?.ipc?.invoke('setSettings', {
            gpuMigrationNotified: true,
          });
        }
      } catch (error) {
        console.error('Failed to check migration notice:', error);
      }
    };
    checkMigrationNotice();

    // Fallback event toast (main process deduplicates same-reason events within a session)
    const cleanupFallback = window?.ipc?.on(
      'addon-fallback',
      (event: { expected: string; actual: string; reason: string }) => {
        toast.warning(
          t('gpuFallbackToast', {
            backend: backendLabels[event.actual] || event.actual,
          }),
          { duration: 8000 },
        );
        checkGpuStatus();
      },
    );

    // Backend change push (refresh header badge after transcribe actually loads)
    const cleanupBackendChanged = window?.ipc?.on(
      'active-backend-changed',
      () => {
        checkGpuStatus();
      },
    );

    // Listen for GPU settings change events (triggered by settings page)
    const handleGpuSettingsChanged = () => {
      checkGpuStatus();
    };
    window.addEventListener('gpu-settings-changed', handleGpuSettingsChanged);

    // Application menu "View Logs"
    const cleanupMenuLogs = window?.ipc?.on('menu-open-logs', () => {
      setShowLogs(true);
    });

    // Cleanup function
    return () => {
      cleanupMessage?.();
      cleanupUpdateStatus?.();
      cleanupFallback?.();
      cleanupBackendChanged?.();
      cleanupMenuLogs?.();
      cleanupMenuCheck?.();
      window.removeEventListener(
        'gpu-settings-changed',
        handleGpuSettingsChanged,
      );
      window.removeEventListener('app-check-updates', handleAppCheckUpdates);
      window.removeEventListener('app-open-logs', handleAppOpenLogs);
      window.removeEventListener(
        'app-open-diagnostics',
        handleAppOpenDiagnostics,
      );
    };
  }, [t, checkUpdatesManually]);

  // Global task running indicator: polling + immediate refresh on taskComplete
  useEffect(() => {
    let disposed = false;
    const refreshTaskRunning = async () => {
      try {
        const status = await window?.ipc?.invoke('getTaskStatus');
        if (!disposed) setTaskRunning(status === 'running');
      } catch {
        if (!disposed) setTaskRunning(false);
      }
    };
    refreshTaskRunning();
    const interval = setInterval(refreshTaskRunning, 4000);
    const cleanupComplete = window?.ipc?.on('taskComplete', () => {
      refreshTaskRunning();
    });
    return () => {
      disposed = true;
      clearInterval(interval);
      cleanupComplete?.();
    };
  }, []);

  // Check engine, model, and service health
  useEffect(() => {
    const ipc = window.ipc;
    if (!ipc) return;

    let disposed = false;
    const checkHealth = async () => {
      try {
        const [info, asrProviders, transProviders, ttsProviders, health] =
          await Promise.all([
            ipc.invoke('getSystemInfo', null),
            ipc.invoke('getAsrProviders'),
            ipc.invoke('getTranslationProviders'),
            ipc.invoke('getTtsProviders'),
            ipc.invoke('getProviderHealth'),
          ]);
        if (!disposed) {
          setHealthError(false);
          setHasLocalModels(hasAnyModelAnyEngine(info));
          const configured = [
            ...(asrProviders || [])
              .filter((p: any) => isAsrProviderConfigured(p))
              .map((p: any) => ({ ...p, kind: 'asr' })),
            ...(transProviders || [])
              .filter((p: any) => isProviderConfigured(p))
              .map((p: any) => ({ ...p, kind: 'translation' })),
            ...(ttsProviders || [])
              .filter((p: any) => isTtsProviderConfigured(p))
              .map((p: any) => ({ ...p, kind: 'tts' })),
          ];
          setHasCloudProviders(configured.length > 0);
          setCloudHealth(
            configured.map((provider) => ({
              name: provider.name,
              status:
                (health || []).find(
                  (result: any) =>
                    result.id === provider.id && result.kind === provider.kind,
                )?.status || 'unverified',
            })),
          );
        }
      } catch (err) {
        console.error('Failed to check health in Layout:', err);
        if (!disposed) setHealthError(true);
      }
    };
    checkHealth();
    const interval = setInterval(checkHealth, 10000);
    const cleanupDownload = ipc.on(
      'downloadProgress',
      (_model: string, progress: number) => {
        if (progress === 1) void checkHealth();
      },
    );
    return () => {
      disposed = true;
      clearInterval(interval);
      cleanupDownload?.();
    };
  }, []);

  // Video download summary (remains visible outside the download page)
  useEffect(() => {
    const unsub = window?.ipc?.on(
      'videoDownload:summary',
      (summary: {
        running: boolean;
        activeCount: number;
        progress: number;
      }) => {
        setVideoDownload(summary?.running ? summary : null);
      },
    );
    return () => unsub?.();
  }, []);

  // Global model download visibility: main process modelDownloadDetail is a global broadcast receivable on any page
  useEffect(() => {
    let hideTimer: NodeJS.Timeout | null = null;
    const unsub = window?.ipc?.on(
      'modelDownloadDetail',
      (model: string, detail: { status: string; progress: number }) => {
        if (!detail) return;
        if (detail.status === 'downloading' || detail.status === 'extracting') {
          if (hideTimer) {
            clearTimeout(hideTimer);
            hideTimer = null;
          }
          setDownloadPill({
            model,
            progress: detail.progress ?? 0,
            status: detail.status,
          });
        } else if (detail.status === 'completed' || detail.status === 'error') {
          setDownloadPill({ model, progress: 100, status: detail.status });
          if (hideTimer) clearTimeout(hideTimer);
          hideTimer = setTimeout(() => setDownloadPill(null), 5000);
        } else {
          setDownloadPill(null); // idle = cancelled, hide immediately
        }
      },
    );
    return () => {
      unsub?.();
      if (hideTimer) clearTimeout(hideTimer);
    };
  }, []);

  // Prefetch page bundles for main routes when idle after initial render: under static export each page is a separate chunk that loads on first visit,
  // causing navigation lag. Local app prefetching has no network cost and makes navigation instant. Silent on failure.
  useEffect(() => {
    if (!locale) return;
    const routes = [
      ...NAV_ITEMS.map((item) => item.href),
      'recent-tasks',
      ...TASK_TYPES.map((tt) => `tasks/${tt.slug}`),
    ];
    const run = () => {
      routes.forEach((r) => {
        void router.prefetch(`/${locale}/${r}`).catch(() => {});
      });
      // Preload all language packs to avoid namespace fetch delay on first visit to a page
      void i18n.loadNamespaces(PREFETCH_NAMESPACES).catch(() => {});
    };
    const w = window as unknown as {
      requestIdleCallback?: (
        cb: () => void,
        opts?: { timeout: number },
      ) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const id =
      typeof w.requestIdleCallback === 'function'
        ? w.requestIdleCallback(run, { timeout: 2000 })
        : (setTimeout(run, 1200) as unknown as number);
    return () => {
      if (typeof w.cancelIdleCallback === 'function') {
        w.cancelIdleCallback(id);
      } else {
        clearTimeout(id);
      }
    };
    // Intentionally omit router from deps to avoid resetting the prefetch timer on every route change; prefetch is idempotent and silent on failure
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [locale]);

  const handleUpdateClick = () => {
    setShowUpdateDialog(true);
  };

  // Global shortcuts: Cmd/Ctrl+, opens settings; ? opens shortcuts help (when not typing in an input)
  useHotkeys([
    {
      combo: 'mod+,',
      allowInInput: true,
      handler: () => router.push(`/${locale}/settings`),
    },
    {
      combo: '?',
      handler: () => setShowShortcuts(true),
    },
    {
      combo: 'mod+k',
      allowInInput: true,
      handler: () => setShowCommandPalette(true),
    },
  ]);

  /** Onboarding navigates to a config page: record paused step and show "Resume onboarding" entry */
  const handleOnboardingPause = (step: number) => {
    onboardingPausedRef.current = true;
    setOnboardingResumeStep(step);
  };

  const handleOnboardingOpenChange = (open: boolean) => {
    setShowOnboarding(open);
    if (open) return;
    if (!onboardingPausedRef.current) {
      // Normal close (complete/skip/X): clear paused state
      setOnboardingResumeStep(null);
    }
    onboardingPausedRef.current = false;
  };

  const dismissOnboardingResume = async () => {
    setOnboardingResumeStep(null);
    try {
      await window?.ipc?.invoke('setSettings', { onboardingCompleted: true });
    } catch (error) {
      console.error('Failed to mark onboarding completed:', error);
    }
  };

  return (
    <div className="grid h-screen w-full pl-16">
      {/* Left vertical navigation rail: fixed 64px, task / config groups separated by divider, Settings pinned at bottom.
          Reserve 26px at bottom for the full-width status bar. */}
      <aside
        className={cn(
          'titlebar-drag fixed left-0 top-0 bottom-[26px] z-20 flex w-16 flex-col items-center gap-0.5 overflow-x-hidden overflow-y-auto border-r border-border bg-chrome px-1.5 pb-2',
          !isMac && 'pt-2.5',
        )}
      >
        {isMac && (
          <div
            className="w-full shrink-0"
            style={{ height: MAC_SIDEBAR_TRAFFIC_LIGHT_CLEARANCE }}
            aria-hidden
          />
        )}
        <Link
          href={`/${locale}/home`}
          aria-label="Home"
          className="titlebar-no-drag mb-2 flex h-9 w-9 shrink-0 items-center justify-center"
        >
          <Image
            src="/images/brand/logo-mark.png"
            alt=""
            width={32}
            height={32}
            className="h-8 w-8 object-contain drop-shadow-[0_2px_5px_rgba(22,104,220,0.35)]"
            priority
          />
        </Link>
        <nav
          className="flex shrink-0 flex-col items-center gap-0.5"
          aria-label="tasks"
        >
          {NAV_TASK_ITEMS.map((item) => {
            const isSubtitles = item.labelKey === 'nav.subtitles';
            const hrefOverride = isSubtitles
              ? `tasks/${lastSubtitleSlug}`
              : undefined;
            const handleClick = (e: React.MouseEvent) => {
              if (isSubtitles && asPath.includes('/tasks/')) {
                // Already on a task page: clicking "Subtitles" in sidebar does not force navigation, keeping the current task page
                e.preventDefault();
              }
            };
            return (
              <NavItem
                key={item.href}
                item={item}
                locale={locale}
                asPath={asPath}
                label={t(item.labelKey)}
                hrefOverride={hrefOverride}
                onClick={handleClick}
              />
            );
          })}
        </nav>
        <div
          className="my-1.5 h-px w-7 shrink-0 bg-border-strong"
          role="separator"
        />
        <nav
          className="flex shrink-0 flex-col items-center gap-0.5"
          aria-label="config"
        >
          {NAV_CONFIG_ITEMS.map((item) => (
            <NavItem
              key={item.href}
              item={item}
              locale={locale}
              asPath={asPath}
              label={t(item.labelKey)}
            />
          ))}
        </nav>
        <div className="flex-1" />
        <div
          className="mb-0.5 h-px w-7 shrink-0 bg-border-strong"
          role="separator"
        />
        <NavItem
          item={NAV_SETTINGS_ITEM}
          locale={locale}
          asPath={asPath}
          label={t(NAV_SETTINGS_ITEM.labelKey)}
        />
      </aside>
      {/* min-w-0: prevents grid children from expanding to content min-width and causing page-level horizontal scrollbars;
          pb reserves space for the full-width bottom status bar */}
      <div className="flex min-w-0 flex-col h-screen pb-[26px]">
        <header
          className={cn(
            'titlebar-drag flex-shrink-0 z-10 flex h-11 items-center gap-1 border-b border-border bg-chrome px-3 overflow-hidden',
          )}
          style={
            usesTitleBarOverlay
              ? { paddingRight: WIN_CAPTION_BUTTONS_WIDTH }
              : undefined
          }
        >
          {currentSectionLabel && (
            <span className="titlebar-no-drag flex-shrink-0 truncate text-sm font-medium text-muted-foreground">
              {currentSectionLabel}
            </span>
          )}
          <button
            type="button"
            onClick={() => setShowCommandPalette(true)}
            aria-label={t('cmd.open')}
            className="titlebar-no-drag mx-auto flex h-7 w-full max-w-sm items-center gap-2 rounded-md border bg-muted/40 px-2.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            <Search className="h-3.5 w-3.5 flex-shrink-0" />
            <span className="truncate">{t('cmd.placeholder')}</span>
            <kbd className="ml-auto flex-shrink-0 rounded border bg-background px-1.5 font-mono text-[10px] leading-relaxed text-muted-foreground">
              {modKey}K
            </kbd>
          </button>
          <div className="titlebar-no-drag flex flex-shrink-0 items-center gap-1">
            {/* Acceleration status indicator (accelerated = positive green badge, CPU = neutral muted) */}
            {accelBadge && (
              <TooltipProvider>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <Button
                      variant="ghost"
                      size="sm"
                      className={`h-7 text-xs gap-1.5 ${
                        accelBadge.mode === 'accel'
                          ? 'text-success hover:text-success/80'
                          : accelBadge.mode === 'warning'
                            ? 'text-warning hover:text-warning/80'
                            : 'text-muted-foreground hover:text-foreground'
                      }`}
                      onClick={() => {
                        // GPU acceleration is tucked into the builtin engine panel: pre-select builtin (write EngineModelTab
                        // selection to localStorage), then navigate to Engines & Models page directly to the builtin acceleration section.
                        try {
                          localStorage.setItem(
                            'engineModelSelectedView',
                            JSON.stringify('builtin'),
                          );
                        } catch {
                          // ignore: navigate even if localStorage is unavailable; EngineModelTab defaults to builtin
                        }
                        router.push(`/${locale}/engines`);
                      }}
                    >
                      <Zap className="w-3.5 h-3.5" />
                      {accelBadge.mode === 'accel'
                        ? accelBadge.label
                          ? t('accelBadgeOn', { backend: accelBadge.label })
                          : t('gpuAccelerationEnabled')
                        : accelBadge.mode === 'pending'
                          ? t('accelBadgePending', {
                              mode: gpuModeLabel(accelBadge.gpuMode),
                            })
                          : accelBadge.mode === 'warning'
                            ? t('accelBadgeGpuOnlyConflict')
                            : t('cpuModeBadge')}
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent>
                    <p>
                      {accelBadge.mode === 'accel'
                        ? t('gpuAccelerationEnabledTip')
                        : accelBadge.mode === 'pending'
                          ? t('accelBadgePendingTip')
                          : accelBadge.mode === 'warning'
                            ? t('accelBadgeGpuOnlyConflictTip')
                            : t('cpuModeTip')}
                    </p>
                    <p className="text-muted-foreground">
                      {t('accelBadgeMode', {
                        mode: gpuModeLabel(accelBadge.gpuMode),
                      })}
                    </p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            )}
            <ActivityCenter
              locale={locale}
              taskRunning={taskRunning}
              download={downloadPill}
              updateAvailable={updateAvailable}
              version={packageInfo.version}
              newVersion={newVersion}
              onShowUpdate={handleUpdateClick}
            />
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className="h-7 w-7 text-muted-foreground hover:text-foreground"
                  aria-label={t('help.menu')}
                >
                  <HelpCircle className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem
                  onClick={() => {
                    onboardingPausedRef.current = false;
                    setOnboardingResumeStep(null);
                    openAfterMenuClose(() => setShowOnboarding(true));
                  }}
                >
                  <Compass className="mr-2 h-4 w-4" />
                  {t('help.reopenOnboarding')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() =>
                    openAfterMenuClose(() => setShowShortcuts(true))
                  }
                >
                  <Keyboard className="mr-2 h-4 w-4" />
                  {t('help.shortcuts')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => openAfterMenuClose(() => setShowFaq(true))}
                >
                  <MessageCircleQuestion className="mr-2 h-4 w-4" />
                  {t('help.faq')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => openAfterMenuClose(() => setShowLogs(true))}
                >
                  <ScrollText className="mr-2 h-4 w-4" />
                  {t('viewLogs')}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={checkUpdatesManually}>
                  <RefreshCw className="mr-2 h-4 w-4" />
                  {t('help.checkUpdates')}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() =>
                    openUrl('https://github.com/rajkotpodman/video-dubbing')
                  }
                >
                  <Github className="mr-2 h-4 w-4" />
                  {t('help.github')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              variant="ghost"
              size="sm"
              aria-label={t('assistant.title')}
              title={`${t('assistant.title')} (${isMac ? '⌘J' : 'Ctrl+J'})`}
              aria-keyshortcuts={isMac ? 'Meta+J' : 'Control+J'}
              data-assistant-toggle
              aria-expanded={assistant?.open || false}
              onClick={() => assistant?.setOpen(!assistant.open)}
            >
              <Sparkles className="mr-1.5 h-4 w-4 text-primary" />
              {t('assistant.title')}
            </Button>
            <ThemeToggle />
          </div>
        </header>
        <div className="flex flex-1 min-h-0 min-w-0 overflow-hidden">
          <main className="flex-1 min-h-0 min-w-0 overflow-auto">
            {children}
          </main>
          <AssistantPanel />
        </div>
        <Toaster position={assistant?.open ? 'top-center' : 'bottom-right'} />
      </div>

      {/* Full-width bottom status bar: decoupled engine model, cloud service, GPU, and queue indicators */}
      <footer className="titlebar-drag fixed bottom-0 inset-x-0 z-20 flex h-[26px] items-center gap-4 border-t border-border bg-chrome px-3 text-[11px] text-muted-foreground">
        {/* local model indication */}
        <button
          type="button"
          onClick={() => router.push(`/${locale}/engines`)}
          className="titlebar-no-drag flex items-center gap-1.5 whitespace-nowrap transition-colors hover:text-foreground"
        >
          <span
            className={cn(
              'h-[7px] w-[7px] rounded-full',
              healthError || hasLocalModels === null
                ? 'bg-muted-foreground/60'
                : hasLocalModels === false
                  ? 'bg-warning shadow-[0_0_0_3px_hsl(var(--warning)/0.15)]'
                  : 'bg-success shadow-[0_0_0_3px_hsl(var(--success)/0.15)]',
            )}
          />
          {healthError
            ? t('statusbar.checkFailed')
            : hasLocalModels === null
              ? t('statusbar.checking')
              : hasLocalModels === false
                ? t('statusbar.modelMissing')
                : t('statusbar.modelReady')}
        </button>

        {/* Cloud service instructions */}
        <button
          type="button"
          onClick={() => router.push(`/${locale}/translation`)}
          title={cloudHealth
            .map(
              (provider) =>
                `${provider.name}: ${t(`statusbar.${provider.status}`)}`,
            )
            .join('\n')}
          className="titlebar-no-drag flex items-center gap-1.5 whitespace-nowrap transition-colors hover:text-foreground"
        >
          <span
            className={cn(
              'h-[7px] w-[7px] rounded-full',
              healthError ||
                cloudHealth.some((provider) => provider.status === 'failed') ||
                !cloudHealth.some((provider) => provider.status === 'connected')
                ? 'bg-muted-foreground/60 shadow-[0_0_0_3px_hsl(var(--muted-foreground)/0.15)]'
                : 'bg-success shadow-[0_0_0_3px_hsl(var(--success)/0.15)]',
            )}
          />
          {healthError
            ? t('statusbar.checkFailed')
            : hasCloudProviders === null
              ? t('statusbar.checking')
              : hasCloudProviders === false
                ? t('statusbar.serviceMissing')
                : cloudHealth.some((provider) => provider.status === 'failed')
                  ? t('statusbar.serviceFailed')
                  : cloudHealth.some(
                        (provider) => provider.status === 'connected',
                      )
                    ? t('statusbar.serviceConnected', {
                        count: cloudHealth.filter(
                          (provider) => provider.status === 'connected',
                        ).length,
                      })
                    : t('statusbar.unverified')}
        </button>

        {/* GPU / Hardware acceleration */}
        {accelBadge && (
          <button
            type="button"
            onClick={() => router.push(`/${locale}/settings`)}
            className="titlebar-no-drag flex items-center gap-1.5 whitespace-nowrap transition-colors hover:text-foreground"
          >
            <span
              className={cn(
                'h-[7px] w-[7px] rounded-full',
                accelBadge.mode === 'accel'
                  ? 'bg-success shadow-[0_0_0_3px_hsl(var(--success)/0.15)]'
                  : accelBadge.mode === 'warning'
                    ? 'bg-warning shadow-[0_0_0_3px_hsl(var(--warning)/0.15)]'
                    : 'bg-muted-foreground/60 shadow-[0_0_0_3px_hsl(var(--muted-foreground)/0.15)]',
              )}
            />
            <span>
              {accelBadge.mode === 'accel' && accelBadge.label
                ? `${t('statusbar.gpuAccel')}: ${accelBadge.label}`
                : accelBadge.mode === 'pending'
                  ? `GPU: ${t('statusbar.gpuPending')}`
                  : t('statusbar.cpuMode')}
            </span>
          </button>
        )}
        {taskRunning && (
          <button
            type="button"
            onClick={() => router.push(`/${locale}/recent-tasks`)}
            aria-label={t('taskRunningPill.aria')}
            className="titlebar-no-drag flex items-center gap-1.5 whitespace-nowrap text-primary transition-colors hover:text-primary/80"
          >
            <Loader2 className="h-3 w-3 animate-spin" />
            {t('taskRunningPill.label')}
          </button>
        )}
        {videoDownload && (
          <button
            type="button"
            onClick={() => router.push(`/${locale}/download`)}
            aria-label={t('videoDownloadPill.aria')}
            className="titlebar-no-drag flex items-center gap-1.5 whitespace-nowrap text-primary transition-colors hover:text-primary/80"
          >
            <CloudDownload className="h-3 w-3" />
            {t('videoDownloadPill.label', {
              count: videoDownload.activeCount,
              progress: videoDownload.progress,
            })}
          </button>
        )}
        {downloadPill && (
          <button
            type="button"
            onClick={() => router.push(`/${locale}/engines`)}
            aria-label={t('downloadPill.aria')}
            className={cn(
              'titlebar-no-drag flex items-center gap-1.5 whitespace-nowrap transition-colors',
              downloadPill.status === 'error'
                ? 'text-destructive hover:text-destructive/80'
                : 'hover:text-foreground',
            )}
          >
            {downloadPill.status === 'error' ? (
              <AlertCircle className="h-3 w-3" />
            ) : downloadPill.status === 'completed' ? (
              <CheckCircle2 className="h-3 w-3 text-success" />
            ) : (
              <Loader2 className="h-3 w-3 animate-spin" />
            )}
            {downloadPill.status === 'completed'
              ? t('downloadPill.done', { model: downloadPill.model })
              : downloadPill.status === 'error'
                ? t('downloadPill.failed', { model: downloadPill.model })
                : downloadPill.status === 'extracting'
                  ? t('downloadPill.extracting', { model: downloadPill.model })
                  : `${downloadPill.model} ${Math.round(downloadPill.progress)}%`}
          </button>
        )}
        <span className="flex-1" />
        <span className="tnum whitespace-nowrap font-mono text-[10.5px] text-faint">
          v{packageInfo.version}
        </span>
      </footer>

      {/* Floating "Resume" entry after onboarding is paused */}
      {onboardingResumeStep !== null && !showOnboarding && (
        <div className="fixed bottom-4 right-4 z-50 flex items-center gap-0.5 rounded-full border bg-background/95 px-1.5 py-1 shadow-lg backdrop-blur">
          <Button
            variant="ghost"
            size="sm"
            className="h-7 gap-1.5 rounded-full text-xs"
            onClick={() => setShowOnboarding(true)}
          >
            <Compass className="h-3.5 w-3.5" />
            {t('onboarding.resume')}
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="h-6 w-6 rounded-full text-muted-foreground"
            aria-label={t('onboarding.resumeDismiss')}
            onClick={dismissOnboardingResume}
          >
            <X className="h-3 w-3" />
          </Button>
        </div>
      )}

      {/* Update Dialog */}
      <UpdateDialog
        open={showUpdateDialog}
        onOpenChange={setShowUpdateDialog}
        version={newVersion}
        releaseNotes={releaseNotes}
      />
      <LogDialog open={showLogs} onOpenChange={setShowLogs} />
      <DiagnosticsDialog
        open={showDiagnostics}
        onOpenChange={setShowDiagnostics}
      />
      <PreviousRunNoticeToast />
      <ShortcutsHelpDialog
        open={showShortcuts}
        onOpenChange={setShowShortcuts}
      />
      <FaqDialog open={showFaq} onOpenChange={setShowFaq} />
      <OnboardingDialog
        open={showOnboarding}
        onOpenChange={handleOnboardingOpenChange}
        initialStep={onboardingResumeStep ?? 0}
        onPause={handleOnboardingPause}
      />
      <CommandPalette
        open={showCommandPalette}
        onOpenChange={setShowCommandPalette}
        locale={locale}
        lastSubtitleSlug={lastSubtitleSlug}
        onCheckUpdates={checkUpdatesManually}
        onOpenLogs={() => setShowLogs(true)}
        onOpenShortcuts={() => setShowShortcuts(true)}
        onOpenFaq={() => setShowFaq(true)}
        onOpenOnboarding={() => {
          onboardingPausedRef.current = false;
          setOnboardingResumeStep(null);
          setShowOnboarding(true);
        }}
      />
    </div>
  );
};

export default Layout;
