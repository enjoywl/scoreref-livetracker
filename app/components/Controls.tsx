import type { LiveTracker, MatchState } from '~/engine/LiveTracker';
import { formatClock } from '~/lib/time';
import { uiText, type Lang } from '~/i18n/translations';

const SPEEDS = [1, 5, 10, 50, 100];
const SEEK_STEP_MS = 5000;

function PlayIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M8.5 5.5v13l10.5-6.5z" fill="currentColor" />
    </svg>
  );
}

function PauseIcon() {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true">
      <path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor" />
    </svg>
  );
}

function RestartIcon() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a9 9 0 1 1-2.64-6.36" />
      <path d="M21 3v6h-6" />
    </svg>
  );
}

interface ControlsProps {
  state: MatchState;
  tracker: LiveTracker;
  lang: Lang;
}

export default function Controls({ state, tracker, lang }: ControlsProps) {
  const { playing, speed } = state;

  const seekBy = (delta: number) => {
    tracker.seek(Math.max(0, Math.min(tracker.totalMs, tracker.t + delta)));
  };

  return (
    <div className="controls">
      <div className="transport">
        <button
          type="button"
          className="icon-btn"
          onClick={() => tracker.seek(0)}
          title={uiText(lang, 'restartReplay')}
          aria-label={uiText(lang, 'restartReplay')}
        >
          <RestartIcon />
        </button>
        <button
          type="button"
          className="icon-btn skip-btn"
          onClick={() => seekBy(-SEEK_STEP_MS)}
          title={uiText(lang, 'back5')}
          aria-label={uiText(lang, 'back5')}
        >
          −5s
        </button>
        <button
          type="button"
          className="play-btn"
          onClick={() => tracker.toggle()}
          title={playing ? uiText(lang, 'pause') : uiText(lang, 'play')}
          aria-label={playing ? uiText(lang, 'pause') : uiText(lang, 'play')}
        >
          {playing ? <PauseIcon /> : <PlayIcon />}
        </button>
        <button
          type="button"
          className="icon-btn skip-btn"
          onClick={() => seekBy(SEEK_STEP_MS)}
          title={uiText(lang, 'forward5')}
          aria-label={uiText(lang, 'forward5')}
        >
          +5s
        </button>
      </div>

      <span className="control-divider" aria-hidden="true" />

      <div className="speed-group">
        <span className="control-label">{uiText(lang, 'speed')}</span>
        <div className="segmented" role="group" aria-label={uiText(lang, 'playbackSpeed')}>
          {SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              className={'seg-btn' + (speed === s ? ' active' : '')}
              aria-pressed={speed === s}
              onClick={() => tracker.setSpeed(s)}
            >
              {s}x
            </button>
          ))}
        </div>
      </div>

      <span className="spacer" />

      <div className="shortcut-hint" aria-hidden="true">
        <kbd className="kbd">Space</kbd>
        <span>{uiText(lang, 'playHint')}</span>
        <span className="hint-sep">·</span>
        <kbd className="kbd">←</kbd>
        <kbd className="kbd">→</kbd>
        <span>{uiText(lang, 'seekHint')}</span>
      </div>

      <div className="stat-bar">
        <div className="stat">
          <span className="stat-label">{uiText(lang, 'tracked')}</span>
          <span className="stat-value">{tracker.trackPts.length}</span>
        </div>
        <div className="stat">
          <span className="stat-label">{uiText(lang, 'events')}</span>
          <span className="stat-value">{tracker.events.length}</span>
        </div>
        <div className="stat">
          <span className="stat-label">{uiText(lang, 'duration')}</span>
          <span className="stat-value">{formatClock(tracker.totalMs)}</span>
        </div>
      </div>
    </div>
  );
}
