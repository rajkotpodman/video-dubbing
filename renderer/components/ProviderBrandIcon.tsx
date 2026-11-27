import React from 'react';
import { Plug } from 'lucide-react';
import { cn } from 'lib/utils';

/**
 * Provider brand icon (shared by cloud ASR / TTS provider lists): logos are placed on a white rounded background
 * (matching the translation provider list's ProviderIcon convention) to ensure clear visibility in dark mode
 * and selected states with consistent cross-platform rendering; falls back to emoji if no logo, and to a generic
 * plug icon for custom/orphan entries (without an icon definition).
 */
const ProviderBrandIcon: React.FC<{
  icon?: string;
  iconImg?: string;
  className?: string;
}> = ({ icon, iconImg, className }) => (
  <span
    className={cn(
      'flex h-6 w-6 flex-shrink-0 items-center justify-center rounded-md bg-white ring-1 ring-black/[0.08] dark:ring-white/20',
      className,
    )}
  >
    {iconImg ? (
      <img src={iconImg} alt="" className="h-4 w-4 object-contain" />
    ) : icon ? (
      <span className="text-sm leading-none">{icon}</span>
    ) : (
      <Plug className="h-3.5 w-3.5 text-zinc-500" />
    )}
  </span>
);

export default ProviderBrandIcon;
