import { useEffect } from 'react';
import { useRouter } from 'next/router';
import { RefreshCw } from 'lucide-react';
import { getStaticPaths, makeStaticProperties } from '../../lib/get-static';

/**
 * The resource center has been split into "Engines and Models" (`/engines`) and "Translation Services" (`/translation`) as two top-level pages
 * (see split-resource-center-nav). This page is downgraded to a thin redirect, keeping legacy `/resources?tab=*` deep links / bookmarks:
 *
 *   no tab / overview / engines / models → /engines
 *   providers                            → /translation
 *   acceleration                         → /engines (GPU folded into builtin, preselects builtin)
 */
const ResourcesRedirect = () => {
  const router = useRouter();

  useEffect(() => {
    if (!router.isReady) return;
    const locale = router.query.locale as string;
    const tab = router.query.tab as string | undefined;

    if (tab === 'providers') {
      router.replace(`/${locale}/translation`);
      return;
    }

    if (tab === 'acceleration') {
      try {
        localStorage.setItem(
          'engineModelSelectedView',
          JSON.stringify('builtin'),
        );
      } catch {
        // ignore: still redirect when localStorage is unavailable; EngineModelTab falls back to default builtin
      }
    }
    router.replace(`/${locale}/engines`);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [router.isReady]);

  return (
    <div className="flex h-full items-center justify-center py-8">
      <RefreshCw className="h-5 w-5 animate-spin text-muted-foreground" />
    </div>
  );
};

export default ResourcesRedirect;

export const getStaticProps = makeStaticProperties(['common']);
export { getStaticPaths };
