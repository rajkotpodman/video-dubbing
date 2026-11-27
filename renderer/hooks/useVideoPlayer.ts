import { useState, useRef, useEffect } from 'react';
import ReactPlayer from 'react-player';
import { Subtitle } from './useSubtitles';

// The formatting time is MM:SS Format
export const formatTime = (seconds: number): string => {
  if (!seconds && seconds !== 0) return '--:--';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
};

// Binary search for subtitles hit at the current time: sorted by startTimeInSeconds,
// find the last row with start <= time, then verify end > time
const findSubtitleIndexAtTime = (subs: Subtitle[], time: number): number => {
  let lo = 0;
  let hi = subs.length - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((subs[mid].startTimeInSeconds ?? 0) <= time) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate === -1) return -1;
  return (subs[candidate].endTimeInSeconds ?? 0) > time ? candidate : -1;
};

export const useVideoPlayer = (
  mergedSubtitles: Subtitle[],
  currentSubtitleIndex: number,
  setCurrentSubtitleIndex: (index: number) => void,
  lockSelection = false,
) => {
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const playerRef = useRef<ReactPlayer>(null);

  // Find active subtitle based on current playback time (binary search to avoid linear scan of the whole list on every progress tick)
  useEffect(() => {
    if (!lockSelection && currentTime >= 0 && mergedSubtitles.length > 0) {
      if (
        typeof document !== 'undefined' &&
        document.activeElement?.closest('[data-subtitle-editor]')
      )
        return;
      const selected = mergedSubtitles[currentSubtitleIndex];
      if (
        selected &&
        (selected.startTimeInSeconds ?? 0) <= currentTime &&
        currentTime < (selected.endTimeInSeconds ?? 0)
      )
        return;
      const index = findSubtitleIndexAtTime(mergedSubtitles, currentTime);
      if (index !== -1 && index !== currentSubtitleIndex) {
        // Update index only; scrolling is delegated to SubtitleList's auto-scroll effect
        // to avoid scroll position conflicts from triggering scrollIntoView in two places simultaneously
        setCurrentSubtitleIndex(index);
      }
    }
  }, [currentTime, mergedSubtitles]);

  // Player progress updates
  const handleProgress = ({ playedSeconds }) => {
    setCurrentTime(playedSeconds);
  };

  const togglePlay = () => {
    setIsPlaying((playing) => !playing);
  };

  // Click on the subtitles to jump to the corresponding time point
  const handleSubtitleClick = (index: number) => {
    if (index >= 0 && index < mergedSubtitles.length) {
      // Update the current subtitle index regardless of whether a video is loaded
      setCurrentSubtitleIndex(index);
      setCurrentTime(mergedSubtitles[index]?.startTimeInSeconds ?? 0);

      // If a video player is mounted, jump to the corresponding time point
      if (playerRef.current) {
        const startTime = mergedSubtitles[index]?.startTimeInSeconds ?? 0;
        // Add a tiny offset (10ms) to avoid landing exactly on the subtitle boundary,
        // ensuring the video player's subtitle track displays only the current subtitle.
        // 'seconds' must be passed explicitly: when amount is in (0, 1) and no type is specified,
        // react-player treats it as a percentage jump (duration * amount), causing the first subtitle (<1s) to jump to the end of the video
        const endTime = mergedSubtitles[index]?.endTimeInSeconds ?? startTime;
        const offset = Math.min(0.01, Math.max(0, (endTime - startTime) / 2));
        playerRef.current.seekTo(startTime + offset, 'seconds');
      }
    }
  };

  // Jump to next subtitle
  const goToNextSubtitle = () => {
    const nextIndex = Math.min(
      currentSubtitleIndex + 1,
      mergedSubtitles.length - 1,
    );
    if (nextIndex !== currentSubtitleIndex && nextIndex >= 0) {
      handleSubtitleClick(nextIndex);
    }
  };

  // Jump to previous subtitle
  const goToPreviousSubtitle = () => {
    const prevIndex = Math.max(currentSubtitleIndex - 1, 0);
    if (prevIndex !== currentSubtitleIndex) {
      handleSubtitleClick(prevIndex);
    }
  };

  // Fast forward and fast rewind
  const seekVideo = (seconds: number) => {
    if (playerRef.current) {
      const currentTime = playerRef.current.getCurrentTime();
      // Also pass 'seconds' explicitly to avoid jumps within the (0, 1) second range being treated as percentage jumps
      playerRef.current.seekTo(currentTime + seconds, 'seconds');
    }
  };

  // Playback speed control
  const changePlaybackRate = (delta: number) => {
    const newRate = Math.max(0.25, Math.min(2, playbackRate + delta));
    setPlaybackRate(newRate);
  };

  return {
    currentTime,
    duration,
    setDuration,
    isPlaying,
    setIsPlaying,
    playbackRate,
    playerRef,
    handleProgress,
    togglePlay,
    handleSubtitleClick,
    goToNextSubtitle,
    goToPreviousSubtitle,
    seekVideo,
    changePlaybackRate,
    setPlaybackRate,
  };
};
