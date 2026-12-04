/**
 * Playback transport: step, play, scrub, and speed.
 *
 * The transport lives in the dock at the bottom of the window, so it is
 * always reachable without scrolling. The scrubber is the primary
 * control, so it gets the most room and a generous hit area. The tick
 * readout is monospaced and tabular so the numbers do not jitter while
 * the run plays.
 */

import { SPEEDS } from '../playback'
import type { PlaybackState } from '../playback'

interface Props {
  state: PlaybackState
  onToggle: () => void
  onStepForward: () => void
  onStepBack: () => void
  onSeek: (tick: number) => void
  onSpeed: (speed: number) => void
  disabled: boolean
}

export function Transport({
  state,
  onToggle,
  onStepForward,
  onStepBack,
  onSeek,
  onSpeed,
  disabled,
}: Props) {
  const total = Math.max(state.total, 1)
  const tick = Math.min(state.tick, total)
  const progress = ((tick - 1) / Math.max(total - 1, 1)) * 100

  /*
   * At the end of the stream the play button replays rather than plays.
   *
   * The transport has stopped at the last tick, so pressing play there
   * would do nothing. The button says what it is going to do instead.
   *
   * A run that has loaded but has not been played is in the same position.
   * It is parked on the frame that shows the cycle rather than at the first
   * tick, so pressing play there replays the run from the beginning
   * instead of walking the last tick or two and stopping.
   */
  const replaying = !state.playing && (state.finished || !state.started)
  const playLabel = replaying ? 'Replay' : state.playing ? 'Pause' : 'Play'
  /*
   * The accessible name says what the button does to the playback.
   *
   * The visible label is the short word on the button, which is either
   * "Play" or "Replay". On its own that does not say what the button is
   * for, so the name given to assistive technology names the playback as
   * well.
   *
   * The names are worded so that each can be told apart by the word it
   * starts with. "Pause" and "Play" are a letter apart, and a name that
   * contained the other would be ambiguous to both a reader and a test.
   */
  const playAccessibleName = state.playing
    ? 'Pause the run'
    : replaying
      ? 'Replay the run from the beginning'
      : 'Play the run'

  return (
    <div className="dock-transport">
      <div className="dock-transport-buttons">
        <button
          className="dock-btn"
          onClick={onStepBack}
          disabled={disabled || state.tick <= 1}
          title="Previous tick"
          aria-label="Previous tick"
        >
          <span aria-hidden="true">◀</span>
        </button>
        <button
          className="dock-btn dock-btn-play"
          onClick={onToggle}
          disabled={disabled}
          title={playLabel}
          aria-label={playAccessibleName}
        >
          <span aria-hidden="true">
            {state.playing ? '❚❚' : replaying ? '↺' : '▶'}
          </span>
        </button>
        <button
          className="dock-btn"
          onClick={onStepForward}
          disabled={disabled || state.tick >= total}
          title="Next tick"
          aria-label="Next tick"
        >
          <span aria-hidden="true">▶</span>
        </button>
      </div>

      <div className="dock-scrub">
        <input
          className="dock-scrubber"
          type="range"
          min={1}
          max={total}
          value={tick}
          onChange={(event) => onSeek(Number(event.target.value))}
          disabled={disabled}
          aria-label="Timeline scrubber"
          style={{ ['--scrub-progress' as string]: `${progress}%` }}
        />
        <div className="dock-readout">
          <span className="tick">T{String(tick).padStart(2, '0')}</span>
          <span className="muted">/ {total}</span>
          {/*
           * The end of the stream, said plainly.
           *
           * The scrub position alone does not tell the viewer that the run
           * has finished — T24 of 24 looks the same whether it is the last
           * frame or one of many — so the state is stated in words.
           */}
          {state.finished && (
            <span className="dock-readout-finished">End of run</span>
          )}
        </div>
      </div>

      <div className="dock-speeds" role="group" aria-label="Playback speed">
        {SPEEDS.map((speed) => (
          <button
            key={speed}
            className={state.speed === speed ? 'dock-speed active' : 'dock-speed'}
            onClick={() => onSpeed(speed)}
            disabled={disabled}
            aria-pressed={state.speed === speed}
          >
            {speed}×
          </button>
        ))}
      </div>
    </div>
  )
}
