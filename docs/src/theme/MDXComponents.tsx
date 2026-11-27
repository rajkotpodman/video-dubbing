import MDXComponents from '@theme-original/MDXComponents';
import ProviderMeta from '@site/src/components/ProviderMeta';

// Globally register custom MDX components so provider setup guide pages can use <ProviderMeta /> directly without per-page imports
export default {
  ...MDXComponents,
  ProviderMeta,
};
