import React from 'react';
import EngineModelTab from '@/components/resources/EngineModelTab';
import { getStaticPaths, makeStaticProperties } from '../../lib/get-static';

/**
 * "Engines & Models" top-level page (originally the engines tab in Resource Center, promoted to a full page).
 * Includes transcription engine runtime management, speech model list, and built-in GPU acceleration (see fold-gpu-into-builtin).
 */
const EnginesPage = () => {
  // Settings page layout: navigation context is handled by top-bar breadcrumbs and panel title; no in-page heading
  return (
    <div className="h-full min-h-0 overflow-hidden p-3">
      <EngineModelTab />
    </div>
  );
};

export default EnginesPage;

export const getStaticProps = makeStaticProperties([
  'common',
  'resources',
  'modelsControl',
  'settings',
  'parameters',
]);
export { getStaticPaths };
