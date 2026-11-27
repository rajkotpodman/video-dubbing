/**
 * Preset style selector component.
 *
 * Each preset renders as a "WYSIWYG" preview card: renders sample text on a dark thumbnail background
 * using the preset's real style (reusing subtitleStyleToCSS, the same mapping as the fallback preview path),
 * and labels the style mode with a corner badge (Outline / Box) so beginners can choose at a glance.
 *
 * "My Presets": users save their current fine-tuned settings as named presets (persisted in store),
 * displayed as cards alongside system defaults and deletable; the task wizard's compose style selector shares these presets.
 */

import React, { useRef, useState } from 'react';
import { useTranslation } from 'next-i18next';
import { BookmarkPlus, X } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import type {
  SubtitleStyle,
  UserStylePreset,
} from '../../../types/subtitleMerge';
import { STYLE_PRESETS } from './constants';
import { subtitleStyleToCSS } from './utils/styleUtils';
import { subtitleTextRuns } from '../../../types/subtitleAppearance';

interface StylePresetsProps {
  activePresetId: string | null;
  onSelectPreset: (presetId: string) => void;
  disabled?: boolean;
  /** User-saved style presets (My Presets); omit to hide this section (read-only view) */
  userPresets?: UserStylePreset[];
  /** Save current style as a user preset (returns null on failure) */
  onSaveStylePreset?: (name: string) => Promise<UserStylePreset | null>;
  onDeleteStylePreset?: (id: string) => Promise<boolean>;
}

/** Scale factor for sample text inside preset cards relative to the full style (scales 22-28px font down to fit the card) */
const CHIP_SCALE = 0.55;

const SAMPLE_TEXT = 'Video Dubbing\nsubtitles Aa';

/** WYSIWYG preset card (shared look for system and user presets); extra badges/delete buttons are injected via overlay */
function PresetCard({
  name,
  style,
  active,
  disabled,
  onSelect,
  overlay,
  modeLabel,
}: {
  name: string;
  style: SubtitleStyle;
  active: boolean;
  disabled: boolean;
  onSelect: () => void;
  overlay?: React.ReactNode;
  modeLabel: string;
}) {
  const chipStyle = subtitleStyleToCSS(style, CHIP_SCALE);
  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      onClick={() => !disabled && onSelect()}
      onKeyDown={(e) => {
        if (disabled || e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onSelect();
        }
      }}
      className={`group/preset relative cursor-pointer overflow-hidden rounded-md border text-left transition-colors ${
        active
          ? 'border-primary ring-1 ring-primary'
          : 'border-border hover:border-primary/50'
      } ${disabled ? 'pointer-events-none opacity-50' : ''}`}
    >
      {/* Preview thumbnail: dark gradient simulates video frame, sample text rendered with preset's real style */}
      <div className="relative flex h-20 items-center justify-center bg-zinc-800 pt-3">
        <span style={chipStyle}>
          {subtitleTextRuns(SAMPLE_TEXT, style).map((run, index) => (
            <span key={index} style={{ color: run.color }}>
              {run.text}
            </span>
          ))}
        </span>
        <span className="absolute right-1 top-1 rounded bg-black/50 px-1 text-[10px] leading-4 text-white/80">
          {modeLabel}
        </span>
        {overlay}
      </div>
      <div
        className={`truncate px-1.5 py-1 text-center text-xs ${
          active ? 'bg-primary/10 font-medium' : 'bg-muted/40'
        }`}
        title={name}
      >
        {name}
      </div>
    </div>
  );
}

export default function StylePresets({
  activePresetId,
  onSelectPreset,
  disabled = false,
  userPresets,
  onSaveStylePreset,
  onDeleteStylePreset,
}: StylePresetsProps) {
  const { t } = useTranslation('subtitleMerge');
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [presetName, setPresetName] = useState('');
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const setDialogOpen = (open: boolean) => {
    if (savingRef.current) return;
    if (open) setSaveError(null);
    setSaveDialogOpen(open);
  };

  const modeLabel = (style: SubtitleStyle) =>
    style.borderStyle === 3 ? t('presetModeBox') : t('presetModeOutline');

  const handleSave = async () => {
    const name = presetName.trim();
    if (!name || savingRef.current || !onSaveStylePreset) return;
    savingRef.current = true;
    setSaving(true);
    try {
      const saved = await onSaveStylePreset(name);
      if (saved) {
        toast.success(t('presetSaved', { name }));
        setSaveDialogOpen(false);
        setPresetName('');
        setSaveError(null);
      } else {
        setSaveError(t('presetSaveFailed'));
      }
    } catch {
      setSaveError(t('presetSaveFailed'));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const handleDelete = async (preset: UserStylePreset) => {
    if (!onDeleteStylePreset) return;
    const ok = await onDeleteStylePreset(preset.id);
    if (ok) toast.success(t('presetDeleted', { name: preset.name }));
  };

  return (
    <div className="space-y-2">
      <label className="label-caps">{t('presets')}</label>
      <div className="grid grid-cols-3 gap-2">
        {STYLE_PRESETS.map((preset) => (
          <PresetCard
            key={preset.id}
            name={t(preset.nameKey) || preset.name}
            style={preset.style}
            active={activePresetId === preset.id}
            disabled={disabled}
            onSelect={() => onSelectPreset(preset.id)}
            modeLabel={modeLabel(preset.style)}
          />
        ))}
      </div>

      {/* My Presets: save entry is always visible; saved presets are listed with the same card style */}
      {userPresets && (
        <>
          <div className="flex items-center justify-between pt-1">
            <label className="label-caps">{t('myPresets')}</label>
            {onSaveStylePreset && (
              <Button
                variant="ghost"
                size="sm"
                className="h-6 gap-1 px-1.5 text-[11px]"
                disabled={disabled}
                onClick={() => setDialogOpen(true)}
              >
                <BookmarkPlus className="h-3 w-3" />
                {t('saveStyleAsPreset')}
              </Button>
            )}
          </div>
          {userPresets.length > 0 ? (
            <div className="grid grid-cols-3 gap-2">
              {userPresets.map((preset) => (
                <PresetCard
                  key={preset.id}
                  name={preset.name}
                  style={preset.style}
                  active={activePresetId === preset.id}
                  disabled={disabled}
                  onSelect={() => onSelectPreset(preset.id)}
                  modeLabel={modeLabel(preset.style)}
                  overlay={
                    onDeleteStylePreset ? (
                      <button
                        type="button"
                        aria-label={t('deletePreset')}
                        disabled={disabled}
                        title={t('deletePreset')}
                        className="absolute left-1 top-1 rounded bg-black/50 p-0.5 text-white/80 opacity-0 transition-opacity hover:bg-black/70 hover:text-white group-hover/preset:opacity-100"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDelete(preset);
                        }}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    ) : undefined
                  }
                />
              ))}
            </div>
          ) : (
            <p className="text-[11px] leading-snug text-muted-foreground">
              {t('myPresetsEmpty')}
            </p>
          )}
        </>
      )}

      {/* Save My Preset: naming dialog */}
      <Dialog open={saveDialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('savePresetDialogTitle')}</DialogTitle>
            <DialogDescription>{t('savePresetDialogDesc')}</DialogDescription>
          </DialogHeader>
          <Input
            value={presetName}
            disabled={saving}
            onChange={(e) => setPresetName(e.target.value)}
            placeholder={t('savePresetNamePlaceholder')}
            autoFocus
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void handleSave();
              }
            }}
          />
          {saveError && (
            <p role="alert" className="text-sm text-destructive">
              {saveError}
            </p>
          )}
          <DialogFooter>
            <Button
              variant="outline"
              disabled={saving}
              onClick={() => setDialogOpen(false)}
            >
              {t('cancel')}
            </Button>
            <Button
              disabled={!presetName.trim() || saving}
              onClick={handleSave}
            >
              {t('savePresetConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
