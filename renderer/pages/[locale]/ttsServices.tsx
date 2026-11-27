import React from 'react';
import TtsServicesTab from '@/components/tts/TtsServicesTab';
import { getStaticPaths, makeStaticProperties } from '../../lib/get-static';

/**
 * "Dubbing Services" top-level page (styled like "Engines & Models"): item-by-item management
 * of local TTS models + online dubbing providers (OpenAI / SiliconFlow / Edge TTS / custom endpoints).
 * Settings page layout: navigation context is handled by the top bar breadcrumb and panel title, with no large in-page heading.
 */
const TtsServicesPage = () => {
  return (
    <div className="h-full min-h-0 overflow-hidden p-3">
      <TtsServicesTab />
    </div>
  );
};

export default TtsServicesPage;

export const getStaticProps = makeStaticProperties([
  'common',
  'resources',
  'voiceClone',
]);
export { getStaticPaths };
