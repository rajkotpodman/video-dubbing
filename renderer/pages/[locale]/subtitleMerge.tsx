/**
 * Video merge subtitles page
 */

import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/router';
import { getStaticPaths, makeStaticProperties } from '../../lib/get-static';
import { SubtitleMergePanel } from '@/components/subtitleMerge';

export default function SubtitleMergePage() {
  const router = useRouter();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // Success/failure results are shown in the panel's preview overlay; no extra toast needed

  // Wait until router.query is ready before mounting the panel so entry-point prefill params populate the initial state
  if (!mounted || !router.isReady) return null;

  const initialVideoPath =
    typeof router.query.video === 'string' ? router.query.video : undefined;
  const initialSubtitlePath =
    typeof router.query.subtitle === 'string'
      ? router.query.subtitle
      : undefined;

  // Editor page layout: no in-page heading (navigation is handled by top-bar breadcrumbs); the content area renders the work panel directly
  return (
    <div className="h-full overflow-hidden p-3">
      <SubtitleMergePanel
        key={JSON.stringify([initialVideoPath, initialSubtitlePath])}
        initialVideoPath={initialVideoPath}
        initialSubtitlePath={initialSubtitlePath}
      />
    </div>
  );
}

export const getStaticProps = makeStaticProperties(['common', 'subtitleMerge']);
export { getStaticPaths };
