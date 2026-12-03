import React from 'react';
import { useTranslation } from 'next-i18next';
import { GpuAccelerationCard } from '@/components/settings';
import CpuAdvisoryNotice from '@/components/diagnostics/CpuAdvisoryNotice';

/**
 * builtin (whisper.cpp) engine panel.
 *
 * GPU speed up (whisper.cpp of CUDA/Vulkan addon) Only serve this engine, Therefore, it is collapsed into this panel and presented inline.
 * (`variant="embedded"`: Compact status summary resident + "management/Advanced" Collapse by default; CUDA Download drawer from within the page
 * open, Never open a drawer nested in a pop-up window).
 */
const BuiltinPanel: React.FC = () => {
  const { t } = useTranslation('resources');
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        {t('engines.builtin.desc')}
      </p>
      <CpuAdvisoryNotice />
      <div className="border-t pt-4">
        <GpuAccelerationCard variant="embedded" />
      </div>
    </div>
  );
};

export default BuiltinPanel;
