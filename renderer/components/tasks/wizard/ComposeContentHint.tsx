import React from 'react';
import { Info } from 'lucide-react';
import { useTranslation } from 'next-i18next';
import { translateContentLabelKey } from 'lib/translateContentLabel';

interface ComposeContentHintProps {
  /** Whether this task translates; when not translating, the output video uses source subtitles and "Output Content" has no effect. */
  translateOn: boolean;
  composeSubtitle: 'hard' | 'soft' | 'none';
  /** "Output Content" from the form; when unset, matches the main process default of translated text only. */
  translateContent: unknown;
}

/**
 * Output video subtitle priority is "cascaded version -> translated deliverable -> source subtitles" (see pickComposeSubtitle),
 * so when translation is enabled, the text burned into or muxed into the final video uses the style selected in "Output Content".
 * Hard subtitles cannot be reverted once burned into the frame, so we explain this directly in the compose panel to avoid bilingual styling unexpectedly appearing in the output video.
 */
export default function ComposeContentHint({
  translateOn,
  composeSubtitle,
  translateContent,
}: ComposeContentHintProps) {
  const { t } = useTranslation('tasks');
  if (!translateOn || composeSubtitle === 'none') return null;
  return (
    <span className="flex items-center gap-1 text-[11px] text-muted-foreground">
      <Info className="h-3 w-3" />
      {t('wizard.composeContentHint', {
        content: t(`home:${translateContentLabelKey(translateContent)}`),
      })}
    </span>
  );
}
