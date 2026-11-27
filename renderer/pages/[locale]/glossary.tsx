import React from 'react';
import GlossaryManager from '@/components/glossary/GlossaryManager';
import { getStaticPaths, makeStaticProperties } from '../../lib/get-static';

/** Global translation glossary: independent of task configuration; all enabled glossaries are automatically provided for AI translation and subtitle optimization. */
const GlossaryPage = () => (
  <div className="h-full min-h-0 overflow-hidden p-3">
    <GlossaryManager />
  </div>
);

export default GlossaryPage;

export const getStaticProps = makeStaticProperties(['common', 'glossary']);
export { getStaticPaths };
