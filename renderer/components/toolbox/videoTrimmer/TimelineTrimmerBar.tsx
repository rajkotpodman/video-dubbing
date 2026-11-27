import React, { useRef, useState, useCallback } from 'react';
import { cn } from 'lib/utils';

export interface TimelineTrimmerBarProps {
  duration: number;
  currentTime: number;
  inPoint: number;
  outPoint: number;
  onSeek: (time: number) => void;
  onChangeRange: (newIn: number, newOut: number) => void;
  disabled?: boolean;
  className?: string;
}

function formatTime(sec: number): string {
  const safe = Math.max(0, sec);
  const h = Math.floor(safe / 3600);
  const m = Math.floor((safe % 3600) / 60);
  const s = Math.floor(safe % 60);
  const ms = Math.floor((safe % 1) * 10);

  const pad = (n: number, l = 2) => String(n).padStart(l, '0');
  if (h > 0) {
    return `${pad(h)}:${pad(m)}:${pad(s)}.${ms}`;
  }
  return `${pad(m)}:${pad(s)}.${ms}`;
}

type DragHandle = 'in' | 'out' | null;

export default function TimelineTrimmerBar({
  duration,
  currentTime,
  inPoint,
  outPoint,
  onSeek,
  onChangeRange,
  disabled = false,
  className,
}: TimelineTrimmerBarProps) {
  const trackRef = useRef<HTMLDivElement>(null);

  // Preview time and abscissa when mouseover
  const [hoverTime, setHoverTime] = useState<number | null>(null);
  const [hoverX, setHoverX] = useState<number>(0);

  // The type of handle being dragged: 'in' | 'out' | null
  const [activeHandle, setActiveHandle] = useState<DragHandle>(null);

  const totalDuration = Math.max(0.1, duration || 1);

  // Convert time to percentage (0 ~ 100)
  const timeToPercent = useCallback(
    (t: number) => {
      const clamped = Math.max(0, Math.min(totalDuration, t));
      return (clamped / totalDuration) * 100;
    },
    [totalDuration],
  );

  // Pixel abscissa converted to time (seconds)
  const clientXToTime = useCallback(
    (clientX: number) => {
      if (!trackRef.current) return 0;
      const rect = trackRef.current.getBoundingClientRect();
      if (rect.width <= 0) return 0;
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return ratio * totalDuration;
    },
    [totalDuration],
  );

  // Hover time prompt when the mouse moves on the track
  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (disabled || activeHandle) return;
    if (!trackRef.current) return;
    const rect = trackRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const t = clientXToTime(e.clientX);
    setHoverTime(t);
    setHoverX(x);
  };

  const handleMouseLeave = () => {
    if (!activeHandle) {
      setHoverTime(null);
    }
  };

  // Start dragging the handles at both ends ('in' or 'out')
  const startDrag = (handle: 'in' | 'out', e: React.MouseEvent) => {
    if (disabled) return;
    e.preventDefault();
    e.stopPropagation();

    setActiveHandle(handle);

    const onWindowMouseMove = (moveEvent: MouseEvent) => {
      moveEvent.preventDefault();
      const currentT = clientXToTime(moveEvent.clientX);

      if (handle === 'in') {
        // Limit: 0 <= newIn <= outPoint - 0.1
        const maxIn = Math.max(0, outPoint - 0.1);
        const newIn = Math.max(0, Math.min(maxIn, currentT));
        onChangeRange(newIn, outPoint);
        onSeek(newIn);
      } else if (handle === 'out') {
        // Limit: inPoint + 0.1 <= newOut <= totalDuration
        const minOut = Math.min(totalDuration, inPoint + 0.1);
        const newOut = Math.max(minOut, Math.min(totalDuration, currentT));
        onChangeRange(inPoint, newOut);
        onSeek(newOut);
      }
    };

    const onWindowMouseUp = (upEvent: MouseEvent) => {
      upEvent.preventDefault();
      setActiveHandle(null);
      setHoverTime(null);
      window.removeEventListener('mousemove', onWindowMouseMove);
      window.removeEventListener('mouseup', onWindowMouseUp);
    };

    window.addEventListener('mousemove', onWindowMouseMove);
    window.addEventListener('mouseup', onWindowMouseUp);
  };

  // Click on an empty space in the track: snap the nearest handle or jump to the playback position within the selection
  const handleTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (disabled || activeHandle) return;
    const clickT = clientXToTime(e.clientX);

    if (clickT < inPoint) {
      // Click to the left of the in point: directly extend the in point to this position
      onChangeRange(clickT, outPoint);
      onSeek(clickT);
    } else if (clickT > outPoint) {
      // Click to the right of the out point: directly extend the out point to this position
      onChangeRange(inPoint, clickT);
      onSeek(clickT);
    } else {
      // Click inside the selection: only jump to the current playback position for preview
      onSeek(clickT);
    }
  };

  const leftPercent = timeToPercent(inPoint);
  const rightPercent = timeToPercent(outPoint);
  const playheadPercent = timeToPercent(currentTime);

  return (
    <div className={cn('relative w-full select-none py-1.5', className)}>
      {/* Mouse hover time bubble */}
      {hoverTime !== null && !activeHandle && (
        <div
          className="pointer-events-none absolute -top-5 z-40 -translate-x-1/2 rounded bg-zinc-900/90 px-1.5 py-0.5 text-[10px] font-mono text-zinc-100 shadow-md backdrop-blur border border-zinc-700/60"
          style={{ left: hoverX }}
        >
          {formatTime(hoverTime)}
        </div>
      )}

      {/* Orbital main container */}
      <div
        ref={trackRef}
        onMouseMove={handleMouseMove}
        onMouseLeave={handleMouseLeave}
        onClick={handleTrackClick}
        className={cn(
          'relative h-9 w-full rounded-lg border border-border/80 bg-muted/50 overflow-hidden cursor-pointer shadow-inner',
          disabled && 'pointer-events-none opacity-50',
        )}
      >
        {/* Background scale ruler micro grid decoration */}
        <div className="absolute inset-0 opacity-10 pointer-events-none bg-[repeating-linear-gradient(90deg,transparent,transparent_19px,currentColor_20px)] text-foreground/50" />

        {/* Non-selected dark screen on the left */}
        <div
          className="absolute top-0 bottom-0 left-0 bg-black/55 pointer-events-none"
          style={{ width: `${leftPercent}%` }}
        />

        {/* Non-selected dark screen on the right */}
        <div
          className="absolute top-0 bottom-0 right-0 bg-black/55 pointer-events-none"
          style={{ width: `${Math.max(0, 100 - rightPercent)}%` }}
        />

        {/* Highlighted selection in the middle */}
        <div
          className="absolute top-0 bottom-0 bg-primary/20 border-y-2 border-primary/60 pointer-events-none flex items-center justify-center overflow-hidden"
          style={{
            left: `${leftPercent}%`,
            width: `${Math.max(0, rightPercent - leftPercent)}%`,
          }}
        >
          <span className="text-[11px] font-mono font-medium text-primary/70 select-none">
            {formatTime(outPoint - inPoint)}
          </span>
        </div>

        {/* Read-only playhead indicator line (does not accept drag events, completely avoiding conflicts with handles) */}
        <div
          className="absolute top-0 bottom-0 w-0.5 -ml-[1px] bg-red-500 pointer-events-none z-10 shadow-[0_0_6px_rgba(239,68,68,0.8)]"
          style={{ left: `${playheadPercent}%` }}
        >
          <div className="absolute -top-0.5 left-1/2 -translate-x-1/2 w-2 h-2 bg-red-500 rotate-45 shadow-sm" />
        </div>

        {/* Left handle: In Handle */}
        <div
          onMouseDown={(e) => startDrag('in', e)}
          className={cn(
            'absolute top-0 bottom-0 w-5 -ml-2.5 flex items-center justify-center rounded-l-md bg-primary text-primary-foreground shadow-md cursor-ew-resize hover:bg-primary/90 transition-transform active:scale-105 z-30 select-none',
            activeHandle === 'in' && 'ring-2 ring-primary ring-offset-1 scale-105',
          )}
          style={{ left: `${leftPercent}%` }}
          title="Press and hold left/Drag right to adjust the starting point of cropping (entry point)"
        >
          <span className="font-mono text-xs font-bold leading-none select-none pointer-events-none">
            [
          </span>
        </div>

        {/* Right handle: Out Handle */}
        <div
          onMouseDown={(e) => startDrag('out', e)}
          className={cn(
            'absolute top-0 bottom-0 w-5 -ml-2.5 flex items-center justify-center rounded-r-md bg-primary text-primary-foreground shadow-md cursor-ew-resize hover:bg-primary/90 transition-transform active:scale-105 z-30 select-none',
            activeHandle === 'out' && 'ring-2 ring-primary ring-offset-1 scale-105',
          )}
          style={{ left: `${rightPercent}%` }}
          title="Press and hold left/Drag to the right to adjust the cropping end point (Make a point)"
        >
          <span className="font-mono text-xs font-bold leading-none select-none pointer-events-none">
            ]
          </span>
        </div>
      </div>
    </div>
  );
}
