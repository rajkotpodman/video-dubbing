import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import CudaDownloadSheet from '../settings/gpu/CudaDownloadSheet';
import type { GpuEnvironment, CudaVersion } from '../../../types/addon';
import {
  getDefaultPackageEdition,
  canDownloadLiteEdition,
} from '../settings/gpu/gpuDownloadUtils';

jest.mock('next-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function environment(toolkit: string | null): GpuEnvironment {
  return {
    platform: 'win32',
    appleSilicon: false,
    gpus: [{ name: 'RTX 4070', vendor: 'nvidia' }],
    vulkanRuntime: true,
    builtinVulkanAvailable: true,
    nvidia: {
      cudaToolkit: { installed: toolkit !== null, version: toolkit },
      gpuSupport: {
        supported: true,
        driverVersion: '610.88',
        maxCudaVersion: '13.3',
      },
      recommendation: {
        canUseCuda: true,
        recommendedVersion: '13.0.2',
        needsDlls: true,
        downloadType: 'tar.gz',
      },
    },
  };
}

function setup(
  toolkit: string | null,
  presetVersion: CudaVersion | null = null,
) {
  window.ipc = { invoke: jest.fn(async () => null) } as any;
  const onConfirmDownload = jest.fn();
  render(
    <CudaDownloadSheet
      open
      onOpenChange={() => {}}
      gpuEnv={environment(toolkit)}
      availableCudaVersions={['13.0.2', '12.4.0']}
      usedRemoteFallback={false}
      downloadSource="github"
      onDownloadSourceChange={() => {}}
      presetVersion={presetVersion}
      downloadingVariant={null}
      onConfirmDownload={onConfirmDownload}
    />,
  );
  return onConfirmDownload;
}

const confirmButton = () =>
  screen.getByRole('button', { name: /gpuAcceleration.startDownload/ });

test('Toolkit 12 does not recommend lite edition for CUDA 13; manual CUDA 12 allows lite edition', () => {
  const env = environment('12.6.20');
  expect(getDefaultPackageEdition(env)).toBe('full');
  expect(canDownloadLiteEdition(env)).toBe(false);
  expect(getDefaultPackageEdition(env, '12.4.0')).toBe('lite');
  expect(canDownloadLiteEdition(env, '12.4.0')).toBe(true);
});

test('default download includes full runtime when current Toolkit cannot provide runtime for the CUDA version', async () => {
  const download = setup('12.6.20');
  await waitFor(() => expect(confirmButton()).toBeEnabled());
  fireEvent.click(confirmButton());
  expect(download).toHaveBeenCalledWith('13.0.2', 'tar.gz');
});

test('re-selects compatible package edition after changing CUDA version instead of keeping previous lite choice', async () => {
  const download = setup('12.6.20', '12.4.0');
  fireEvent.click(screen.getByRole('button', { name: /CUDA 13\.0\.2/ }));
  await waitFor(() => expect(confirmButton()).toBeEnabled());
  fireEvent.click(confirmButton());
  expect(download).toHaveBeenCalledWith('13.0.2', 'tar.gz');
});

test('allows lite download when manually switching to a CUDA version matching the Toolkit', async () => {
  const download = setup('12.6.20');
  fireEvent.click(screen.getByRole('button', { name: 'CUDA 12.4.0' }));
  await waitFor(() => expect(confirmButton()).toBeEnabled());
  fireEvent.click(confirmButton());
  expect(download).toHaveBeenCalledWith('12.4.0', 'node.gz');
});

test('disables starting download when an incompatible lite edition is selected', async () => {
  const download = setup('12.6.20');
  fireEvent.click(
    screen.getByRole('button', { name: /^gpuAcceleration.liteEdition / }),
  );
  await waitFor(() => expect(confirmButton()).toBeDisabled());
  fireEvent.click(confirmButton());
  expect(download).not.toHaveBeenCalled();
});
