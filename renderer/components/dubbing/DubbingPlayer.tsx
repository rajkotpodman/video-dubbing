/**
 * Preview player (media:// local protocol): renders aspect-preserving video;
 * for audio-only (imported audio / navigated from audio task), renders a compact audio bar without a large black block.
 * Reports playback progress back to the cue list for bidirectional sync.
 */
import React, {
  useRef,
  useCallback,
  useImperativeHandle,
  forwardRef,
} from 'react';
import ReactPlayer from 'react-player';
import { isAudioPath } from 'lib/utils';

export interface DubbingPlayerHandle {
  seekToMs: (ms: number) => void;
}

interface DubbingPlayerProps {
  videoPath: string;
  onProgressMs: (ms: number) => void;
}

const DubbingPlayer = forwardRef<DubbingPlayerHandle, DubbingPlayerProps>(
  function DubbingPlayer({ videoPath, onProgressMs }, ref) {
    const playerRef = useRef<ReactPlayer>(null);

    useImperativeHandle(ref, () => ({
      seekToMs: (ms: number) => {
        playerRef.current?.seekTo(ms / 1000, 'seconds');
      },
    }));

    const handleProgress = useCallback(
      (state: { playedSeconds: number }) => {
        onProgressMs(Math.round(state.playedSeconds * 1000));
      },
      [onProgressMs],
    );

    // Audio-only: compact playback bar (no video frame, no black placeholder block)
    if (isAudioPath(videoPath)) {
      return (
        <div className="rounded-md bg-muted/30 p-1.5">
          <ReactPlayer
            ref={playerRef}
            url={`media://${encodeURIComponent(videoPath)}`}
            width="100%"
            height="54px"
            controls
            progressInterval={100}
            onProgress={handleProgress}
            config={{ file: { forceAudio: true } }}
          />
        </div>
      );
    }

    return (
      <div className="flex h-[32vh] items-center justify-center bg-black">
        <ReactPlayer
          ref={playerRef}
          url={`media://${encodeURIComponent(videoPath)}`}
          width="100%"
          height="100%"
          controls
          progressInterval={100}
          onProgress={handleProgress}
          config={{
            file: {
              attributes: {
                // Aspect-preserving scaling: video element uses contain inside container without stretching
                style: {
                  width: '100%',
                  height: '100%',
                  objectFit: 'contain',
                },
              },
            },
          }}
        />
      </div>
    );
  },
);

export default DubbingPlayer;
