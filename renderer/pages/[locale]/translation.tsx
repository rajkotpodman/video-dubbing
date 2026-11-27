import React from 'react';
import ProvidersTab from '@/components/resources/ProvidersTab';
import { getStaticPaths, makeStaticProperties } from '../../lib/get-static';

/**
 * "Translation Services" top-level page: provider management.
 * The full-text summary prompt is an infrequent setting and is not pinned on the page:
 * open on demand from "More Settings" in Overview or the "Generate Summary" popover
 * in the task config bar (see SummaryPromptDialog).
 * Settings page layout: navigation context is handled by the top bar breadcrumb and panel title, with no large in-page heading.
 */
const TranslationPage = () => {
  return (
    <div className="h-full min-h-0 overflow-hidden p-3">
      <ProvidersTab />
    </div>
  );
};

export default TranslationPage;

export const getStaticProps = makeStaticProperties([
  'common',
  'translateControl',
  'parameters',
]);
export { getStaticPaths };
