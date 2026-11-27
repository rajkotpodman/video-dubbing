/**
 * Online video download page: batch paste links → preflight → download → handoff task flow.
 */
import React from 'react';
import { getStaticPaths, makeStaticProperties } from '../../lib/get-static';
import DownloadPanel from '@/components/download/DownloadPanel';

export default function DownloadPage() {
  return <DownloadPanel />;
}

export const getStaticProps = makeStaticProperties([
  'common',
  'download',
  'home',
]);
export { getStaticPaths };
