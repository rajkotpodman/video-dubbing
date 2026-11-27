/**
 * Subtitle preview overlay component
 * Uses CSS to simulate subtitle rendering
 */

import React from 'react';
import type { SubtitleStyle } from '../../../types/subtitleMerge';
import { subtitleTextRuns } from '../../../types/subtitleAppearance';
import {
  subtitleStyleToCSS,
  getSubtitleContainerStyle,
} from './utils/styleUtils';

interface SubtitlePreviewOverlayProps {
  style: SubtitleStyle;
  text: string;
  /** Preview box scale factor (box height / 333) so CSS font size approximates burned-in font size */
  scale?: number;
}

export default function SubtitlePreviewOverlay({
  style,
  text,
  scale = 1,
}: SubtitlePreviewOverlayProps) {
  const containerStyle = getSubtitleContainerStyle(style, 0, 0, scale);
  const textStyle = subtitleStyleToCSS(style, scale);

  return (
    <div className="absolute inset-0 pointer-events-none">
      <div style={containerStyle}>
        <span style={textStyle}>
          {subtitleTextRuns(text, style).map((run, index) => (
            <span key={index} style={{ color: run.color }}>
              {run.text}
            </span>
          ))}
        </span>
      </div>
    </div>
  );
}
