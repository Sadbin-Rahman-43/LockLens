/**
 * Playback transport over a snapshot stream.
 *
 * The engine is a batch producer: it records one snapshot per tick. This
 * module is the player. It is deliberately framework-agnostic and pure of
 * React so the timing semantics can be unit-tested without a browser.
 *
 * Timing uses an accumulator so playback speed is decoupled from frame rate:
 * a slow frame advances more ticks, a fast frame advances fewer.
 */

export interface PlaybackState {
  /** Current tick, 1-based. */
  tick: number
  /** Whether the transport is advancing. */
  playing: boolean
  /** Ticks advanced per second. */
  speed: number
  /** Total ticks available. */
  total: number
  /** True once the transport has reached the end of the stream. */
  finished: boolean
  /**
   * True once this run has been played through.
   *
   * A run loads parked on the frame that tells the story, so the transport
   * is usually not at the first tick when it arrives. Before the run has
   * been played, play means "show me the run from the beginning"; after it
   * has been played, play means "carry on from here". The play button says
   * which of the two it is about to do.
   */
  started: boolean
  /**
   * True while a playback that began at the first tick is running.
   *
   * This is what tells a run that was watched through from the start
   * apart from one that was resumed part way along. The first is left
   * on the frame that tells the story when it ends; the second is left
   * where it stopped, because the viewer chose that tick.
   */
  playedFromStart: boolean
}

export type PlaybackListener = (state: PlaybackState) => void

export const SPEEDS = [0.5, 1, 2, 4] as const

export const DEFAULT_SPEED = 1

/**
 * Frame scheduler.
 *
 * Injectable so the transport can be driven headlessly in tests. The default
 * uses the browser's animation frame; Node has no such API.
 */
export type FrameScheduler = {
  request: (callback: (now: number) => void) => number
  cancel: (handle: number) => void
}

const browserScheduler: FrameScheduler = {
  request: (callback) => requestAnimationFrame(callback),
  cancel: (handle) => cancelAnimationFrame(handle),
}

export class Playback {
  private state: PlaybackState
  private listeners = new Set<PlaybackListener>()
  private rafId: number | null = null
  private lastTime: number | null = null
  private accumulator = 0
  private scheduler: FrameScheduler
  /*
   * Whether this run has been played through yet.
   *
   * This is what tells "replay the run" apart from "carry on from where
   * I paused". The transport is parked on the frame that tells the story
   * when a run loads, which is usually not the first tick, so pressing
   * play there has to start the run over rather than walk the few
   * remaining ticks and stop. Once the run has actually been played,
   * though, a pause and a play are a resume and the position is kept.
   */
  constructor(
    total: number,
    speed: number = DEFAULT_SPEED,
    scheduler: FrameScheduler = browserScheduler,
  ) {
    this.state = {
      tick: 1,
      playing: false,
      speed,
      total: Math.max(1, total),
      finished: false,
      started: false,
      playedFromStart: false,
    }
    this.scheduler = scheduler
  }

  getState(): PlaybackState {
    return this.state
  }

  subscribe(listener: PlaybackListener): () => void {
    this.listeners.add(listener)
    listener(this.state)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(): void {
    for (const listener of this.listeners) listener(this.state)
  }

  private set(patch: Partial<PlaybackState>): void {
    this.state = { ...this.state, ...patch }
    this.emit()
  }

  /** Move to an absolute tick, clamped to the stream bounds. */
  seek(tick: number): void {
    const clamped = Math.min(Math.max(Math.round(tick), 1), this.state.total)
    this.set({ tick: clamped, finished: clamped >= this.state.total })
  }

  /** Advance one tick. Stops at the end of the stream. */
  stepForward(): void {
    if (this.state.tick >= this.state.total) {
      this.pause()
      this.set({ tick: this.state.total, finished: true })
      return
    }
    this.set({ tick: this.state.tick + 1, finished: false })
  }

  /** Go back one tick. */
  stepBack(): void {
    if (this.state.tick <= 1) {
      this.set({ tick: 1, finished: false })
      return
    }
    this.set({ tick: this.state.tick - 1, finished: false })
  }

  play(): void {
    if (this.state.playing) return
    /*
     * Starting over from the beginning.
     *
     * Before the run has been played, the transport is sitting wherever it
     * was parked — on the frame that shows the cycle, most of the time —
     * and play means "show me the run". Once the run has been played and
     * paused, play means "carry on from here", so the position is kept.
     *
     * A transport that has run out of stream is also rewound, because
     * there is nothing left to carry on from.
     */
    if (!this.state.started || this.state.tick >= this.state.total) {
      this.state = { ...this.state, tick: 1, finished: false }
      this.set({ playing: true, started: true, playedFromStart: true })
    } else {
      this.set({ playing: true, started: true })
    }
    this.lastTime = null
    this.accumulator = 0
    this.loop()
  }

  pause(): void {
    if (this.rafId !== null) {
      this.scheduler.cancel(this.rafId)
      this.rafId = null
    }
    this.set({ playing: false })
  }

  /**
   * Start the run again from the first tick and play it.
   *
   * This is what a fresh run does. The engine produces the whole run at
   * once and the browser is the player, so a run that has just been
   * executed is played back from the top rather than dropped on the frame
   * that shows the outcome. The viewer watches the cluster move, and the
   * outcome is what they are left looking at when it stops.
   */
  restart(): void {
    if (this.rafId !== null) {
      this.scheduler.cancel(this.rafId)
      this.rafId = null
    }
    this.state = { ...this.state, tick: 1, finished: false }
    this.set({ playing: true, started: true, playedFromStart: true })
    this.lastTime = null
    this.accumulator = 0
    this.loop()
  }

  toggle(): void {
    if (this.state.playing) this.pause()
    else this.play()
  }

  setSpeed(speed: number): void {
    this.set({ speed })
  }

  /**
   * Feed wall-clock time to the transport.
   *
   * This is the only place time enters the transport, which keeps the
   * accumulator testable: a test can call `advance` with synthetic
   * timestamps instead of waiting for real frames.
   */
  advance(now: number): void {
    if (!this.state.playing) return

    // `lastTime` is null until the first frame establishes a baseline. A
    // zero timestamp is a valid time, so it cannot double as the sentinel.
    if (this.lastTime === null) {
      this.lastTime = now
      return
    }

    const elapsed = (now - this.lastTime) / 1000
    this.lastTime = now
    this.accumulator += elapsed * this.state.speed

    // Consume whole ticks; a leftover fraction carries to the next frame.
    while (this.accumulator >= 1) {
      this.accumulator -= 1
      if (this.state.tick >= this.state.total) {
        this.pause()
        this.set({ tick: this.state.total, finished: true })
        return
      }
      this.set({ tick: this.state.tick + 1, finished: false })
    }
  }

  private loop = (): void => {
    if (!this.state.playing) return
    this.rafId = this.scheduler.request((now) => {
      this.advance(now)
      this.loop()
    })
  }

  /** Release the animation frame. Safe to call when not playing. */
  dispose(): void {
    this.pause()
    this.listeners.clear()
  }
}
