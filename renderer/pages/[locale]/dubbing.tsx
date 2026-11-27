/**
 * Dubbing workbench page (thin shell): subtitles + optional video → line-by-line TTS → timeline alignment → export.
 * Supports `?subtitle=&video=` query prefill (handoff from main process completion banner),
 * and `?session=&workItem=` restore parameters for reopening a session from recent tasks.
 */
import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/router';
import { getStaticPaths, makeStaticProperties } from '../../lib/get-static';
import { DubbingPanel } from '@/components/dubbing';

export default function DubbingPage() {
  const router = useRouter();
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  // Wait until query is ready before mounting the panel so handoff prefill parameters enter the initial state
  if (!mounted || !router.isReady) return null;

  const queryString = (key: string) =>
    typeof router.query[key] === 'string'
      ? (router.query[key] as string)
      : undefined;
  const initialSubtitlePath = queryString('subtitle');
  const initialVideoPath = queryString('video');
  const initialSessionId = queryString('session');
  const initialProofreadDataFile = queryString('proofreadData');
  const workItemId = queryString('workItem');
  // Inspector mode: pipeline context for dubbing confirmation gate (remount panel via key when switching inspected file)
  const gateProject = queryString('gateProject');
  const gateFile = queryString('gateFile');

  // Editor page layout: no in-page heading (navigation context is handled by top-bar breadcrumbs); content area is the work panel itself
  return (
    <div className="h-full overflow-hidden p-3">
      <DubbingPanel
        key={`${initialSessionId ?? ''}:${gateFile ?? ''}`}
        initialSubtitlePath={initialSubtitlePath}
        initialVideoPath={initialVideoPath}
        initialSessionId={initialSessionId}
        initialProofreadDataFile={initialProofreadDataFile}
        workItemId={workItemId}
        gateProject={gateProject}
        gateFile={gateFile}
      />
    </div>
  );
}

export const getStaticProps = makeStaticProperties([
  'common',
  'dubbing',
  'voiceClone',
]);
export { getStaticPaths };
