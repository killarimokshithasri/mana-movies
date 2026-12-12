import { useCallback, useEffect, useRef, useState } from 'react';

const SPEEDS = [0.5, 1, 1.25, 1.5, 2];
const SKIP_SECONDS = 10;

function formatTime(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value < 0) return '00:00';
  const total = Math.floor(value);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return hours ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`;
}

/**
 * Movie player with exact ±10s skipping, playback speed, quality selection,
 * volume, fullscreen and buffered progress. Skipping only moves currentTime, so
 * the video never reloads and keeps playing.
 */
export default function VideoPlayer({ src, poster, title, qualities = [] }) {
  const wrapRef = useRef(null);
  const videoRef = useRef(null);
  const flashTimer = useRef(null);

  const sources = qualities.length ? qualities : [{ label: 'Auto', url: src }];

  const [current, setCurrent] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [quality, setQuality] = useState(sources[0]?.label || 'Auto');
  const [fullscreen, setFullscreen] = useState(false);
  const [flash, setFlash] = useState('');
  const [error, setError] = useState('');

  const flashSkip = useCallback((text) => {
    setFlash(text);
    if (flashTimer.current) clearTimeout(flashTimer.current);
    flashTimer.current = setTimeout(() => setFlash(''), 700);
  }, []);

  const skip = useCallback(
    (delta) => {
      const video = videoRef.current;
      if (!video) return;
      const total = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : Number.MAX_SAFE_INTEGER;
      const next = Math.min(Math.max(0, (video.currentTime || 0) + delta), total);
      video.currentTime = next;
      setCurrent(next);
      flashSkip(delta > 0 ? `⏩ +${SKIP_SECONDS}s` : `⏪ -${SKIP_SECONDS}s`);
    },
    [flashSkip]
  );

  const toggle = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) {
      const result = video.play();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    } else {
      video.pause();
    }
  }, []);

  const toggleFullscreen = useCallback(() => {
    const element = wrapRef.current;
    if (!element) return;
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => {});
    } else {
      element.requestFullscreen?.().catch(() => {});
    }
  }, []);

  useEffect(() => {
    const onChange = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  useEffect(() => {
    return () => {
      if (flashTimer.current) clearTimeout(flashTimer.current);
    };
  }, []);

  const applySpeed = (value) => {
    setSpeed(value);
    if (videoRef.current) videoRef.current.playbackRate = value;
  };

  const changeQuality = (label) => {
    const next = sources.find((entry) => entry.label === label);
    const video = videoRef.current;
    if (!next || !video) return;
    const resumeAt = video.currentTime;
    const wasPlaying = !video.paused;
    setQuality(label);
    video.src = next.url;
    video.load();
    video.currentTime = resumeAt;
    video.playbackRate = speed;
    if (wasPlaying) {
      const result = video.play();
      if (result && typeof result.catch === 'function') result.catch(() => {});
    }
  };

  const onTimeUpdate = () => {
    const video = videoRef.current;
    if (!video) return;
    setCurrent(video.currentTime || 0);
    if (video.buffered && video.buffered.length) {
      try {
        setBuffered(video.buffered.end(video.buffered.length - 1));
      } catch {
        setBuffered(0);
      }
    }
  };

  const onKeyDown = (event) => {
    const tag = (event.target && event.target.tagName) || '';
    if (tag === 'SELECT' || tag === 'INPUT') return;
    switch (event.key) {
      case ' ':
      case 'Spacebar':
        event.preventDefault();
        toggle();
        break;
      case 'ArrowRight':
        event.preventDefault();
        skip(SKIP_SECONDS);
        break;
      case 'ArrowLeft':
        event.preventDefault();
        skip(-SKIP_SECONDS);
        break;
      case 'ArrowUp':
        event.preventDefault();
        setVolume((value) => {
          const next = Math.min(1, Number((value + 0.1).toFixed(2)));
          if (videoRef.current) videoRef.current.volume = next;
          return next;
        });
        break;
      case 'ArrowDown':
        event.preventDefault();
        setVolume((value) => {
          const next = Math.max(0, Number((value - 0.1).toFixed(2)));
          if (videoRef.current) videoRef.current.volume = next;
          return next;
        });
        break;
      case 'm':
      case 'M':
        event.preventDefault();
        setMuted((value) => {
          if (videoRef.current) videoRef.current.muted = !value;
          return !value;
        });
        break;
      case 'f':
      case 'F':
        event.preventDefault();
        toggleFullscreen();
        break;
      default:
        break;
    }
  };

  const progressPercent = duration ? Math.min(100, (current / duration) * 100) : 0;
  const bufferedPercent = duration ? Math.min(100, (buffered / duration) * 100) : 0;

  return (
    <div
      className={`vp ${fullscreen ? 'vp-fullscreen' : ''}`}
      ref={wrapRef}
      tabIndex={0}
      role="group"
      aria-label={title ? `Video player for ${title}` : 'Video player'}
      onKeyDown={onKeyDown}
    >
      <div className="vp-stage">
        <video
          ref={videoRef}
          className="vp-video"
          poster={poster || undefined}
          preload="metadata"
          playsInline
          crossOrigin="anonymous"
          src={sources[0]?.url}
          onClick={toggle}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onTimeUpdate={onTimeUpdate}
          onProgress={onTimeUpdate}
          onDurationChange={() => setDuration(videoRef.current?.duration || 0)}
          onLoadedMetadata={() => {
            const video = videoRef.current;
            if (!video) return;
            setDuration(Number.isFinite(video.duration) ? video.duration : 0);
            video.volume = volume;
            video.playbackRate = speed;
          }}
          onEnded={() => setPlaying(false)}
          onError={() => setError('This video could not be played. It may still be processing.')}
        >
          Your browser does not support the video tag.
        </video>

        {!playing ? (
          <button type="button" className="vp-bigplay" onClick={toggle} aria-label="Play video">
            ▶
          </button>
        ) : null}

        {flash ? (
          <div className="vp-flash" aria-live="polite">
            {flash}
          </div>
        ) : null}

        {error ? <div className="vp-error">{error}</div> : null}
      </div>

      <div className="vp-bar">
        <div className="vp-seek">
          <div className="vp-buffered" style={{ width: `${bufferedPercent}%` }} />
          <div className="vp-played" style={{ width: `${progressPercent}%` }} />
          <input
            className="vp-range"
            type="range"
            min={0}
            max={duration || 0}
            step={0.1}
            value={Math.min(current, duration || 0)}
            aria-label="Seek video"
            onChange={(event) => {
              const next = Number(event.target.value);
              if (videoRef.current) videoRef.current.currentTime = next;
              setCurrent(next);
            }}
          />
        </div>

        <div className="vp-controls">
          <button type="button" className="vp-btn" onClick={toggle} aria-label={playing ? 'Pause' : 'Play'}>
            {playing ? '❚❚' : '▶'}
          </button>
          <button type="button" className="vp-btn vp-skip" onClick={() => skip(-SKIP_SECONDS)} aria-label="Back 10 seconds">
            ⏪ 10
          </button>
          <button type="button" className="vp-btn vp-skip" onClick={() => skip(SKIP_SECONDS)} aria-label="Forward 10 seconds">
            10 ⏩
          </button>

          <span className="vp-time" aria-label="Playback time">
            {formatTime(current)} / {formatTime(duration)}
          </span>

          <div className="vp-right">
            <button
              type="button"
              className="vp-btn"
              aria-label={muted ? 'Unmute' : 'Mute'}
              onClick={() => {
                setMuted((value) => {
                  if (videoRef.current) videoRef.current.muted = !value;
                  return !value;
                });
              }}
            >
              {muted || volume === 0 ? '🔇' : '🔊'}
            </button>
            <input
              className="vp-volume"
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={muted ? 0 : volume}
              aria-label="Volume"
              onChange={(event) => {
                const next = Number(event.target.value);
                setVolume(next);
                setMuted(next === 0);
                if (videoRef.current) {
                  videoRef.current.volume = next;
                  videoRef.current.muted = next === 0;
                }
              }}
            />

            <label className="vp-select">
              <span className="vp-select-label">Speed</span>
              <select value={speed} aria-label="Playback speed" onChange={(event) => applySpeed(Number(event.target.value))}>
                {SPEEDS.map((value) => (
                  <option key={value} value={value}>
                    {value}x
                  </option>
                ))}
              </select>
            </label>

            <label className="vp-select">
              <span className="vp-select-label">Quality</span>
              <select value={quality} aria-label="Video quality" onChange={(event) => changeQuality(event.target.value)}>
                {sources.map((entry) => (
                  <option key={entry.label} value={entry.label}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </label>

            <button type="button" className="vp-btn" onClick={toggleFullscreen} aria-label="Toggle fullscreen">
              {fullscreen ? '⤢' : '⛶'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
