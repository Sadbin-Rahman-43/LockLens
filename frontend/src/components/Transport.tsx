/**
 * Playback transport: step, play, scrub, and speed.
 *
 * The transport lives in the dock at the bottom of the window, so it is
 * always reachable without scrolling. The scrubber is the primary control,
 * so it gets the most room and a generous hit area. The tick readout is
 * monospaced and tabular so the numbers do not jitter while the run plays.
 *
 * ## Distinct icons
 *
 * The three buttons have to be told apart at a glance. They used to be a
 * left triangle, a right triangle and a pair of bars, which is a set of
 * glyphs that look alike at 17px and are impossible to name. They are now
 * `⏮`, `▶`/`⏸` and `⏭`: the skip-to-start and skip-to-end shapes are
 * visibly different from a bare play triangle, and the pause is two bars
 * rather than a filled block.
 *
 * ## The annotated scrubber
 *
 * Under the range input there is a track of **tick notches**, one per tick,
 * with two kinds of marker on it:
 *
 *   - an **amber mark** where lock contention begins, so the viewer can see
 *     where the run stopped being peaceful
 *   - a **red `!`** at the exact tick the deadlock was detected, and it is
 *     a button: clicking it seeks to that tick
 *
 * The markers sit in a layer above the input with `pointer-events: none`,
 * so they never block scrubbing. The `!` is the one exception — it is a
 * button, and it has to be clickable.
 */

import { useMemo } from 'react'

import { SPEEDS } from '../playback'
import type { PlaybackState } from '../playback'
import { formatTickCounter } from '../tickformat'
import type { TickSnapshot } from '../types'

interface Props {
  state: PlaybackState
  onToggle: () => void
  onStepForward: () => void
  onStepBack: () => void
  onSeek: (tick: number) => void
  onSpeed: (speed: number) => void
  disabled: boolean
  /**
   * The frames of the run, so the scrubber can be annotated with the
   * ticks where the conflict started and where the deadlock was found.
   */
  snapshots?: TickSnapshot[]
  /** The tick the deadlock was detected on, if there was one. */
  deadlockTick?: number | null
}

export function Transport({
  state,
  onToggle,
  onStepForward,
  onStepBack,
  onSeek,
  onSpeed,
  disabled,
  snapshots = [],
  deadlockTick = null,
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

  /*
   * The ticks where the conflict began.
   *
   * A tick carries contention when it has a wait edge — somebody is
   * waiting for a lock somebody else holds — or when one of its events
   * says a job was blocked, refused or preempted. These are the amber
   * marks on the scrubber.
   */
  const contentionTicks = useMemo(() => {
    const marks = new Set<number>()
    for (const snapshot of snapshots) {
      const blocked = snapshot.wait_edges.length > 0
      const refused = snapshot.events.some(
        (raw) =>
          raw.includes(' blocked on ') ||
          raw.includes(' refused ') ||
          raw.includes(' preempted '),
      )
      if (blocked || refused) marks.add(snapshot.tick)
    }
    return marks
  }, [snapshots])

  /*
   * The position of a tick along the track.
   *
   * The track runs from the first tick to the last, so a tick of `total`
   * sits at the far right and the first tick at the far left. The one
   * frame in between is handled by the same formula, so a single-tick run
   * does not divide by zero.
   */
  const positionOf = (value: number) => {
    if (total <= 1) return 0
    return ((value - 1) / (total - 1)) * 100
  }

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
          <span aria-hidden="true">⏮</span>
        </button>
        <button
          className="dock-btn dock-btn-play"
          onClick={onToggle}
          disabled={disabled}
          title={playLabel}
          aria-label={playAccessibleName}
        >
          <span aria-hidden="true">
            {state.playing ? '⏸' : replaying ? '↺' : '▶'}
          </span>
        </button>
        <button
          className="dock-btn"
          onClick={onStepForward}
          disabled={disabled || state.tick >= total}
          title="Next tick"
          aria-label="Next tick"
        >
          <span aria-hidden="true">⏭</span>
        </button>
      </div>

      <div className="dock-scrub">
        <div className="dock-scrub-track">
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

          {/*
           * The annotation track.
           *
           * It sits under the scrubber and is never interactive, apart from
           * the deadlock badge, which is a button.
           */}
          <div className="dock-annotations" aria-hidden="true">
            {Array.from({ length: total }, (_, index) => index + 1).map(
              (value) => (
                <span
                  key={value}
                  className="dock-notch"
                  style={{ left: `${positionOf(value)}%` }}
                />
              ),
            )}

            {[...contentionTicks].map((value) => (
              <span
                key={`contention-${value}`}
                className="dock-marker dock-marker-contention"
                style={{ left: `${positionOf(value)}%` }}
                title={`Contention at tick ${value}`}
              />
            ))}
          </div>

          {/*
           * The deadlock badge.
           *
           * It is a button, so the viewer can jump straight to the tick the
           * deadlock was found on. It sits outside the `aria-hidden` layer
           * because it is an action, not a decoration.
           */}
          {deadlockTick !== null && deadlockTick >= 1 && deadlockTick <= total && (
            <button
              className="dock-deadlock-badge"
              style={{ left: `${positionOf(deadlockTick)}%` }}
              onClick={() => onSeek(deadlockTick)}
              disabled={disabled}
              title={`The deadlock was detected at tick ${deadlockTick}`}
              aria-label={`Jump to the deadlock at tick ${deadlockTick}`}
            >
              !
            </button>
          )}
        </div>

        <div className="dock-readout">
          <span className="tick mono">{formatTickCounter(tick, total)}</span>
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
