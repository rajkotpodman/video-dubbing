import React, { useEffect, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { Button } from '@/components/ui/button';
import { Progress } from '@/components/ui/progress';
import { toast } from 'sonner';
import { Download, X } from 'lucide-react';

type UpdateStatus = {
  status:
    | 'checking'
    | 'available'
    | 'not-available'
    | 'downloading'
    | 'downloaded'
    | 'error';
  version?: string;
  releaseNotes?: string;
  progress?: number;
  error?: string;
};

export function UpdateNotification() {
  const { t } = useTranslation('common');
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [showProgressIndicator, setShowProgressIndicator] = useState(false);

  useEffect(() => {
    // Listen for update status messages from the main process
    const removeListener = window?.ipc?.on(
      'update-status',
      (status: UpdateStatus) => {
        console.log('Update status:', status);
        setUpdateStatus(status);

        // Show progress indicator when update download starts
        if (status.status === 'downloading') {
          setShowProgressIndicator(true);
        }

        // Hide progress indicator when download ends (completed or error)
        if (status.status === 'downloaded' || status.status === 'error') {
          setShowProgressIndicator(false);
        }

        // Show notification when update download completes
        if (status.status === 'downloaded') {
          toast(t('updateReady'), {
            description: t('updateReadyDesc', { version: status.version }),
            action: {
              label: t('installNow'),
              onClick: () => installUpdate(),
            },
          });
        }

        // Show notification when an update error occurs
        if (status.status === 'error') {
          toast.error(t('updateError'), {
            description: status.error,
          });
        }
      },
    );

    // Remove listener when component unmounts
    return () => {
      if (removeListener) removeListener();
    };
  }, [t]);

  // Install update
  const installUpdate = async () => {
    try {
      await window?.ipc?.invoke('install-update');
    } catch (error) {
      console.error('Error installing update:', error);
      toast.error(t('updateInstallError'), {
        description: error.message,
      });
    }
  };

  return (
    <>
      {/* Download progress indicator */}
      {showProgressIndicator && updateStatus?.status === 'downloading' && (
        <div className="fixed bottom-4 right-4 z-50 w-80 rounded-lg bg-background p-4 shadow-lg border border-accent animate-in slide-in-from-bottom-5">
          <div className="flex items-center justify-between mb-2">
            <div className="flex items-center gap-2">
              <Download className="size-4 text-primary animate-pulse" />
              <span className="text-sm font-medium">
                {t('downloadingUpdate')}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold">
                {Math.round(updateStatus.progress || 0)}%
              </span>
              <Button
                variant="ghost"
                size="icon"
                className="size-6 p-0 hover:bg-accent hover:text-accent-foreground"
                onClick={() => setShowProgressIndicator(false)}
              >
                <X className="size-4" />
              </Button>
            </div>
          </div>
          <Progress value={updateStatus.progress} className="h-2" />
          <div className="mt-2 text-xs text-muted-foreground">
            {t('downloadingUpdateDesc', { version: updateStatus.version })}
          </div>
        </div>
      )}
    </>
  );
}
