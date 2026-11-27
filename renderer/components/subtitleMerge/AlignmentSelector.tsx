/**
 * Align position selector component
 * 9Select subtitle position in palace grid format
 */

import React from 'react';
import { useTranslation } from 'next-i18next';
import type { SubtitleAlignment } from '../../../types/subtitleMerge';

interface AlignmentSelectorProps {
  value: SubtitleAlignment;
  onChange: (value: SubtitleAlignment) => void;
  disabled?: boolean;
}

// Alignment position mapping (ASS Standard)
// 7 8 9  top
// 4 5 6  middle
// 1 2 3  bottom
const ALIGNMENT_GRID: SubtitleAlignment[][] = [
  [7, 8, 9], // top row
  [4, 5, 6], // middle row
  [1, 2, 3], // bottom row
];

const ALIGNMENT_LABELS: Record<SubtitleAlignment, string> = {
  1: 'lower left',
  2: 'middle to lower',
  3: 'lower right',
  4: 'middle left',
  5: 'center',
  6: 'middle right',
  7: 'upper left',
  8: 'Upper middle',
  9: 'upper right',
};

export default function AlignmentSelector({
  value,
  onChange,
  disabled = false,
}: AlignmentSelectorProps) {
  const { t } = useTranslation('subtitleMerge');

  return (
    <div className="inline-grid grid-cols-3 gap-1 p-1 bg-muted rounded-lg">
      {ALIGNMENT_GRID.map((row, rowIndex) => (
        <React.Fragment key={rowIndex}>
          {row.map((alignment) => (
            <button
              key={alignment}
              type="button"
              onClick={() => onChange(alignment)}
              disabled={disabled}
              title={t(`align${alignment}`) || ALIGNMENT_LABELS[alignment]}
              className={`
                w-8 h-8 rounded flex items-center justify-center text-xs font-medium
                transition-colors
                ${
                  value === alignment
                    ? 'bg-primary text-primary-foreground'
                    : 'bg-background hover:bg-accent'
                }
                ${disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}
              `}
            >
              {/* Use small dots to indicate location */}
              <span
                className={`w-2 h-2 rounded-full ${
                  value === alignment
                    ? 'bg-primary-foreground'
                    : 'bg-muted-foreground'
                }`}
              />
            </button>
          ))}
        </React.Fragment>
      ))}
    </div>
  );
}
