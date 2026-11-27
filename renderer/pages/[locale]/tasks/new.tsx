/**
 * New task wizard page (thin shell): goal-driven end-to-end task creation.
 * `?recipe=<id>` pre-fills goals/config/gates from a recipe (launchpad recipe card entry);
 * `?preset=full` is kept for legacy entry compatibility and pre-checks all target outputs.
 */
import React, { useEffect, useState } from 'react';
import { useRouter } from 'next/router';
import { getStaticPaths, makeStaticProperties } from '../../../lib/get-static';
import TaskWizard from '@/components/tasks/wizard/TaskWizard';

export default function NewTaskPage() {
  const router = useRouter();
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);
  if (!mounted || !router.isReady) return null;
  return <TaskWizard />;
}

// The `home` namespace is required for legacy InlineConfigBar copy (output content/format dropdowns, etc.);
// `subtitleMerge` is required for merge config style preset names, video quality, and codec copy;
// `translateControl` is required for the summary prompt editor dialog inside the "Generate Summary" popover
export const getStaticProps = makeStaticProperties([
  'common',
  'home',
  'tasks',
  'dubbing',
  'subtitleMerge',
  'translateControl',
]);
export { getStaticPaths };
