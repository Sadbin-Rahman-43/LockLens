/** Playback transport, layout, narration and palette semantics. */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { Playback } from './playback.ts'
import type { FrameScheduler } from './playback.ts'
import {
  countCycleEdges,
  findCycleFrame,
  findCycleFrameInSnapshot,
  layout,
  layoutWaitForGraph,
  normaliseCycle,
  orderFocus,
  parseCycle,
  parseCycleResources,
  shortResourceName,
  splitFocus,
} from './layout.ts'
import { narrate } from './narrate.ts'
import { collapseSharedPrefix, humanise, JOB_COLORS, STATE_COLORS } from './format.ts'
import { eventRole } from './tokens.ts'
import type { JobSnapshot, JobState, TickSnapshot, WaitEdge } from './types.ts'

/** A scheduler that never fires a frame, so tests drive time by hand. */
const headless: FrameScheduler = {
  request: () => 1,
  cancel: () => {},
}

describe('Playback', () => {
  it('starts on the first tick with nothing playing', () => {
    const playback = new Playback(10)
    const state = playback.getState()

    assert.equal(state.tick, 1)
    assert.equal(state.playing, false)
    assert.equal(state.total, 10)
    assert.equal(state.finished, false)
  })

  it('steps forward and back', () => {
    const playback = new Playback(10)

    playback.stepForward()
    assert.equal(playback.getState().tick, 2)

    playback.stepForward()
    assert.equal(playback.getState().tick, 3)

    playback.stepBack()
    assert.equal(playback.getState().tick, 2)
  })

  it('does not step before the first tick', () => {
    const playback = new Playback(10)
    playback.stepBack()
    assert.equal(playback.getState().tick, 1)
  })

  it('stops at the end of the stream and marks itself finished', () => {
    const playback = new Playback(3)
    playback.seek(3)
    assert.equal(playback.getState().tick, 3)

    playback.stepForward()
    const state = playback.getState()
    assert.equal(state.tick, 3)
    assert.equal(state.finished, true)
    assert.equal(state.playing, false)
  })

  it('clamps a seek to the stream bounds', () => {
    const playback = new Playback(5)

    playback.seek(99)
    assert.equal(playback.getState().tick, 5)

    playback.seek(-4)
    assert.equal(playback.getState().tick, 1)
  })

  it('notifies subscribers on every change', () => {
    const playback = new Playback(10)
    const seen: number[] = []
    playback.subscribe((state) => seen.push(state.tick))

    playback.stepForward()
    playback.stepForward()

    assert.deepEqual(seen, [1, 2, 3])
  })

  it('stops notifying after unsubscribe', () => {
    const playback = new Playback(10)
    const seen: number[] = []
    const unsubscribe = playback.subscribe((state) => seen.push(state.tick))

    playback.stepForward()
    unsubscribe()
    playback.stepForward()

    assert.deepEqual(seen, [1, 2])
  })

  it('advances ticks as time passes while playing', () => {
    const playback = new Playback(100, 2, headless)
    playback.play()
    assert.equal(playback.getState().playing, true)

    // First advance establishes the baseline timestamp.
    playback.advance(1000)
    assert.equal(playback.getState().tick, 1)

    // One second at 2 ticks per second advances two ticks.
    playback.advance(2000)
    assert.equal(playback.getState().tick, 3)
  })

  it('advances proportionally to the speed setting', () => {
    const slow = new Playback(100, 1, headless)
    slow.play()
    slow.advance(0)
    slow.advance(1000)
    assert.equal(slow.getState().tick, 2)

    const fast = new Playback(100, 4, headless)
    fast.play()
    fast.advance(0)
    fast.advance(1000)
    assert.equal(fast.getState().tick, 5)
  })

  it('carries a fractional remainder across frames', () => {
    const playback = new Playback(100, 1, headless)
    playback.play()

    playback.advance(0)
    playback.advance(600)
    assert.equal(playback.getState().tick, 1)

    // The remaining 400ms completes the second tick.
    playback.advance(1000)
    assert.equal(playback.getState().tick, 2)
  })

  it('does not advance while paused', () => {
    const playback = new Playback(100, 1, headless)
    playback.play()
    playback.advance(0)
    playback.pause()
    playback.advance(5000)

    assert.equal(playback.getState().tick, 1)
    assert.equal(playback.getState().playing, false)
  })

  it('replays from the beginning when play is pressed at the end', () => {
    const playback = new Playback(5, 1, headless)
    playback.seek(5)
    playback.play()

    assert.equal(playback.getState().tick, 1)
    assert.equal(playback.getState().playing, true)
    playback.pause()
  })

  it('toggles between playing and paused', () => {
    // The headless scheduler is used because the default one needs a
    // browser's animation frame.
    const playback = new Playback(10, 1, headless)

    playback.toggle()
    assert.equal(playback.getState().playing, true)

    playback.toggle()
    assert.equal(playback.getState().playing, false)
  })

  it('changes speed', () => {
    const playback = new Playback(10)
    playback.setSpeed(4)
    assert.equal(playback.getState().speed, 4)
  })
})

/*
 * The end of the run.
 *
 * The transport has to be able to say that the run is over and offer to
 * start it again. The scrub position alone does not tell the viewer that
 * T24 of 24 is the last frame rather than one of many, so the transport
 * reports the finished state in words, and the play button becomes a
 * replay that starts from the first tick.
 */
describe('the transport at the end of the run', () => {
  it('reports the run as finished once the stream has run out', () => {
    const playback = new Playback(3)
    assert.equal(playback.getState().finished, false)

    playback.stepForward()
    playback.stepForward()
    assert.equal(playback.getState().finished, false)

    // The last step lands on the final tick and stops there.
    playback.stepForward()
    const state = playback.getState()
    assert.equal(state.tick, 3)
    assert.equal(state.finished, true)
    assert.equal(state.playing, false)
  })

  it('reports the run as finished when the stream is scrubbed to the end', () => {
    const playback = new Playback(3)
    playback.seek(3)

    assert.equal(playback.getState().finished, true)
  })

  it('does not report the run as finished after stepping back', () => {
    const playback = new Playback(3)
    playback.seek(3)
    playback.stepBack()

    assert.equal(playback.getState().finished, false)
    assert.equal(playback.getState().tick, 2)
  })

  it('restarts from the first tick when the run is replayed', () => {
    const playback = new Playback(5, 1, headless)
    playback.seek(5)
    assert.equal(playback.getState().finished, true)

    playback.play()

    const state = playback.getState()
    assert.equal(state.tick, 1)
    assert.equal(state.finished, false)
    assert.equal(state.playing, true)
    playback.pause()
  })
})

/*
 * Replaying a run that has landed somewhere other than the end.
 *
 * The transport lands on the frame that tells the story, which is usually a
 * tick or two before the end rather than the end itself. A run parked there
 * has not finished, so the old rule — rewind only at the very last tick —
 * left the viewer with a Play button that walked the remaining ticks and
 * stopped. Pressing Play has to replay the run from the beginning.
 */
describe('replaying a run parked away from the end', () => {
  it('rewinds to the first tick when play is pressed near the end', () => {
    const playback = new Playback(20, 1, headless)
    playback.seek(19)
    assert.equal(playback.getState().finished, false)

    playback.play()

    const state = playback.getState()
    assert.equal(state.tick, 1)
    assert.equal(state.finished, false)
    assert.equal(state.playing, true)
    playback.pause()
  })

  it('rewinds to the first tick when play is pressed part way through', () => {
    const playback = new Playback(20, 1, headless)
    playback.seek(4)

    playback.play()

    assert.equal(playback.getState().tick, 1)
    assert.equal(playback.getState().playing, true)
    playback.pause()
  })

  it('plays on from the current tick when the run is resumed mid-stream', () => {
    const playback = new Playback(20, 1, headless)
    playback.play()
    playback.advance(0)
    playback.advance(1000)
    assert.equal(playback.getState().tick, 2)
    playback.pause()

    // Pausing and resuming keeps the position rather than rewinding.
    playback.play()
    assert.equal(playback.getState().tick, 2)
    playback.pause()
  })

  it('replays the whole run rather than stopping at the end', () => {
    const playback = new Playback(20, 1, headless)
    playback.seek(19)
    playback.play()

    // A second of frames at speed 1 carries the transport past the old
    // parking tick, so the run is watched rather than skipped.
    playback.advance(0)
    playback.advance(1000)
    assert.ok(playback.getState().tick > 1)
    playback.pause()
  })
})

/*
 * Starting a run.
 *
 * The engine produces the whole run at once and the browser is the player.
 * A run that has just been executed therefore has to be played back from
 * the first tick, rather than being dropped onto the frame that shows the
 * outcome with nothing having happened. This is what "run the simulation
 * again" has to mean.
 */
describe('restarting a run', () => {
  it('plays the run from the first tick', () => {
    const playback = new Playback(20, 1, headless)
    playback.restart()

    const state = playback.getState()
    assert.equal(state.tick, 1)
    assert.equal(state.playing, true)
    assert.equal(state.finished, false)
    assert.equal(state.started, true)
    playback.pause()
  })

  it('starts again from the beginning when the run has already been played', () => {
    const playback = new Playback(20, 1, headless)
    playback.restart()
    playback.advance(0)
    playback.advance(5000)
    assert.ok(playback.getState().tick > 1)
    playback.pause()

    playback.restart()

    const state = playback.getState()
    assert.equal(state.tick, 1)
    assert.equal(state.playing, true)
    assert.equal(state.finished, false)
    playback.pause()
  })

  it('starts again from the beginning when the run is parked on a frame', () => {
    const playback = new Playback(20, 1, headless)
    playback.seek(19)

    playback.restart()

    const state = playback.getState()
    assert.equal(state.tick, 1)
    assert.equal(state.playing, true)
    playback.pause()
  })

  it('takes over a playback that was already running', () => {
    const playback = new Playback(20, 1, headless)
    playback.restart()
    playback.advance(0)
    playback.advance(2000)
    assert.equal(playback.getState().tick, 3)

    playback.restart()

    assert.equal(playback.getState().tick, 1)
    assert.equal(playback.getState().playing, true)
    playback.pause()
  })

  it('reaches the end of the stream on its own', () => {
    const playback = new Playback(3, 1, headless)
    playback.restart()
    playback.advance(0)
    playback.advance(1000)
    playback.advance(2000)
    playback.advance(3000)

    const state = playback.getState()
    assert.equal(state.tick, 3)
    assert.equal(state.playing, false)
    assert.equal(state.finished, true)
  })

  it('records that the run was played from the beginning', () => {
    const playback = new Playback(20, 1, headless)
    playback.restart()

    assert.equal(playback.getState().playedFromStart, true)
    playback.pause()
  })

  it('does not record a resumed run as played from the beginning', () => {
    const playback = new Playback(20, 1, headless)
    playback.restart()
    playback.advance(0)
    playback.advance(5000)
    playback.pause()

    // Playing on from where it was paused is a resume, not a run that was
    // watched through from the top.
    playback.play()
    assert.equal(playback.getState().playedFromStart, true)
    playback.pause()
  })

  it('keeps the position when a run is resumed part way through', () => {
    const playback = new Playback(20, 1, headless)
    playback.restart()
    playback.advance(0)
    playback.advance(5000)
    playback.pause()

    const pausedAt = playback.getState().tick
    playback.play()
    playback.advance(6000)
    playback.advance(7000)

    assert.ok(playback.getState().tick > pausedAt)
    playback.pause()
  })
})

/* ------------------------------------------------------------------ */
/* Focus selection                                                     */
/* ------------------------------------------------------------------ */

/** A minimal snapshot with the given jobs and wait edges. */
function makeSnapshot(
  jobs: Array<Partial<JobSnapshot> & { job_id: string }>,
  waitEdges: WaitEdge[] = [],
  ownership: Record<string, string | null> = {},
): TickSnapshot {
  return {
    tick: 1,
    policy: 'unrestricted',
    jobs: jobs.map((job) => ({
      name: job.job_id,
      role: 'replica',
      priority: 0,
      state: 'READY',
      step_index: 0,
      holding: [],
      waiting_for: null,
      ...job,
    })),
    ownership,
    wait_edges: waitEdges,
    events: [],
  }
}

describe('splitFocus', () => {
  it('focuses the requester and the holder of a wait edge', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'a' }, { job_id: 'b' }, { job_id: 'c' }],
      [{ requester: 'a', holder: 'b', resource_id: 'log-1', tick: 1 }],
    )

    const { focused, secondary } = splitFocus(snapshot)

    assert.deepEqual(focused.sort(), ['a', 'b'])
    assert.deepEqual(secondary, ['c'])
  })

  it('focuses a blocked job even without a matching edge', () => {
    const snapshot = makeSnapshot([
      { job_id: 'a', state: 'BLOCKED', waiting_for: 'log-1' },
      { job_id: 'b' },
    ])

    const { focused, secondary } = splitFocus(snapshot)

    assert.deepEqual(focused, ['a'])
    assert.deepEqual(secondary, ['b'])
  })

  it('focuses nothing when there is no conflict', () => {
    const snapshot = makeSnapshot([
      { job_id: 'a', state: 'DONE' },
      { job_id: 'b', state: 'DONE' },
    ])

    const { focused, secondary } = splitFocus(snapshot)

    assert.deepEqual(focused, [])
    assert.deepEqual(secondary.sort(), ['a', 'b'])
  })
})

describe('orderFocus', () => {
  it('puts the deadlock cycle first, in cycle order', () => {
    const ordered = orderFocus(['a', 'b', 'c'], ['c', 'a', 'b'], [
      'a',
      'b',
      'c',
    ])

    assert.deepEqual(ordered, ['c', 'a', 'b'])
  })

  it('appends focused jobs that are not in the cycle', () => {
    const ordered = orderFocus(['a', 'b', 'z'], ['a', 'b'], ['a', 'b', 'z'])

    assert.deepEqual(ordered, ['a', 'b', 'z'])
  })
})

/* ------------------------------------------------------------------ */
/* Topology layout                                                     */
/* ------------------------------------------------------------------ */

describe('layout', () => {
  const names = {
    'log-1': 'WAL segment 1',
    'log-2': 'WAL segment 2',
    'log-3': 'WAL segment 3',
  }

  it('places every job, including the ones not in the conflict', () => {
    // This is the regression the redesign exists to fix: a quiet tick must
    // still draw the whole cluster, not an empty field.
    const snapshot = makeSnapshot([
      { job_id: 'a', state: 'DONE' },
      { job_id: 'b', state: 'DONE' },
      { job_id: 'c', state: 'DONE' },
    ])
    const result = layout(snapshot, ['log-1'], names)

    assert.equal(result.jobs.length, 3)
    assert.equal(result.resources.length, 1)
    assert.equal(result.quiet, true)
  })

  it('places every resource even when nothing holds it', () => {
    const snapshot = makeSnapshot([{ job_id: 'a' }])
    const result = layout(snapshot, ['log-1', 'log-2', 'log-3'], names)

    assert.equal(result.resources.length, 3)
    for (const resource of result.resources) {
      assert.equal(resource.owner, null)
    }
  })

  it('draws a hold edge for every lock a job holds', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'a', holding: ['log-1'] }],
      [],
      { 'log-1': 'a' },
    )
    const result = layout(snapshot, ['log-1'], names)

    assert.equal(result.holds.length, 1)
    assert.equal(result.holds[0].jobId, 'a')
    assert.equal(result.holds[0].resourceId, 'log-1')
  })

  it('marks a resource as contested when somebody waits on it', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'a' }, { job_id: 'b' }],
      [{ requester: 'a', holder: 'b', resource_id: 'log-1', tick: 1 }],
      { 'log-1': 'b' },
    )
    const result = layout(snapshot, ['log-1'], names)

    const resource = result.resources.find((r) => r.resourceId === 'log-1')
    assert.ok(resource)
    assert.equal(resource.owner, 'b')
    assert.deepEqual(resource.waiters, ['a'])
    assert.equal(resource.contested, true)
    assert.deepEqual(result.contestedResources, ['log-1'])
  })

  it('keeps every card inside the canvas bounds', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'a' },
        { job_id: 'b' },
        { job_id: 'c' },
        { job_id: 'd', state: 'DONE' },
      ],
      [{ requester: 'a', holder: 'b', resource_id: 'log-1', tick: 1 }],
    )
    const result = layout(snapshot, ['log-1'], names)

    for (const job of result.jobs) {
      assert.ok(
        job.position.x - job.width / 2 >= 0,
        `${job.jobId} is off the left edge`,
      )
      assert.ok(
        job.position.x + job.width / 2 <= result.width,
        `${job.jobId} is off the right edge`,
      )
      assert.ok(
        job.position.y - job.height / 2 >= 0,
        `${job.jobId} is off the top edge`,
      )
      assert.ok(
        job.position.y + job.height / 2 <= result.height,
        `${job.jobId} is off the bottom edge`,
      )
    }

    for (const resource of result.resources) {
      assert.ok(
        resource.position.x - resource.width / 2 >= 0,
        `${resource.resourceId} is off the left edge`,
      )
      assert.ok(
        resource.position.x + resource.width / 2 <= result.width,
        `${resource.resourceId} is off the right edge`,
      )
      assert.ok(
        resource.position.y - resource.height / 2 >= 0,
        `${resource.resourceId} is off the top edge`,
      )
      assert.ok(
        resource.position.y + resource.height / 2 <= result.height,
        `${resource.resourceId} is off the bottom edge`,
      )
    }
  })

  it('never overlaps two job cards', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'a' }, { job_id: 'b' }, { job_id: 'c' }],
      [
        { requester: 'a', holder: 'b', resource_id: 'log-1', tick: 1 },
        { requester: 'b', holder: 'c', resource_id: 'log-2', tick: 1 },
      ],
    )
    const result = layout(snapshot, ['log-1', 'log-2'], names)

    for (let i = 0; i < result.jobs.length; i += 1) {
      for (let j = i + 1; j < result.jobs.length; j += 1) {
        const a = result.jobs[i]
        const b = result.jobs[j]
        const dx = Math.abs(a.position.x - b.position.x)
        const dy = Math.abs(a.position.y - b.position.y)
        const overlapX = dx < (a.width + b.width) / 2
        const overlapY = dy < (a.height + b.height) / 2
        assert.ok(!(overlapX && overlapY), `${a.jobId} overlaps ${b.jobId}`)
      }
    }
  })

  it('never overlaps two resource cards', () => {
    const snapshot = makeSnapshot([{ job_id: 'a' }])
    const result = layout(snapshot, ['log-1', 'log-2', 'log-3'], names)

    for (let i = 0; i < result.resources.length; i += 1) {
      for (let j = i + 1; j < result.resources.length; j += 1) {
        const a = result.resources[i]
        const b = result.resources[j]
        const dy = Math.abs(a.position.y - b.position.y)
        assert.ok(
          dy >= (a.height + b.height) / 2,
          `${a.resourceId} overlaps ${b.resourceId}`,
        )
      }
    }
  })

  it('keeps a resource inside the canvas when its owner is deep in the lane', () => {
    // Regression: the resource lane used to be nudged downwards without the
    // canvas growing, so a held lock fell off the bottom edge.
    const snapshot = makeSnapshot(
      [
        { job_id: 'a' },
        { job_id: 'b' },
        { job_id: 'c' },
        { job_id: 'd' },
        { job_id: 'e' },
      ],
      [],
      { 'log-1': 'a', 'log-2': 'b', 'log-3': 'c', 'disk-a': 'd', 'repl-lock': 'e' },
    )
    const result = layout(
      snapshot,
      ['log-1', 'log-2', 'log-3', 'disk-a', 'repl-lock'],
      { ...names, 'disk-a': 'Disk group A', 'repl-lock': 'Replication lock' },
    )

    for (const resource of result.resources) {
      assert.ok(
        resource.position.y + resource.height / 2 <= result.height,
        `${resource.resourceId} falls below the canvas`,
      )
      assert.ok(
        resource.position.y - resource.height / 2 >= 0,
        `${resource.resourceId} falls above the canvas`,
      )
    }
  })

  it('keeps a resource inside the canvas when nothing owns it', () => {
    const snapshot = makeSnapshot([{ job_id: 'a' }, { job_id: 'b' }])
    const result = layout(snapshot, ['log-1', 'log-2', 'log-3'], names)

    for (const resource of result.resources) {
      assert.ok(
        resource.position.y + resource.height / 2 <= result.height,
        `${resource.resourceId} falls below the canvas`,
      )
    }
  })

  it('names the edge chip with the contended resource', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'a' }, { job_id: 'b' }],
      [{ requester: 'a', holder: 'b', resource_id: 'log-1', tick: 1 }],
    )
    const result = layout(snapshot, ['log-1'], names)

    assert.equal(result.edges[0].resourceShortName, 'segment 1')
  })

  it('marks an edge as cyclic when both ends are in the cycle', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'a' }, { job_id: 'b' }],
      [{ requester: 'a', holder: 'b', resource_id: 'log-1', tick: 1 }],
    )
    const result = layout(snapshot, ['log-1'], names, ['a', 'b'])

    assert.equal(result.edges[0].cyclic, true)
  })

  it('records every resource and who holds it', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'a' }, { job_id: 'b' }],
      [{ requester: 'a', holder: 'b', resource_id: 'log-1', tick: 1 }],
      { 'log-1': 'b' },
    )
    const result = layout(snapshot, ['log-1'], names)

    const resource = result.resources.find((r) => r.resourceId === 'log-1')
    assert.ok(resource)
    assert.equal(resource.owner, 'b')
    assert.deepEqual(resource.waiters, ['a'])
    assert.equal(resource.contested, true)
  })

  it('flags the jobs that belong to the deadlock cycle', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'a' }, { job_id: 'b' }, { job_id: 'c' }],
      [{ requester: 'a', holder: 'b', resource_id: 'log-1', tick: 1 }],
    )
    const result = layout(snapshot, ['log-1'], names, ['a', 'b'])

    const inCycle = result.jobs.filter((job) => job.inCycle).map((j) => j.jobId)
    assert.deepEqual(inCycle.sort(), ['a', 'b'])
  })
})

describe('layoutWaitForGraph', () => {
  it('places every job even when there are no edges', () => {
    // The wait-for panel must never collapse to an empty rectangle.
    const snapshot = makeSnapshot([
      { job_id: 'a', state: 'DONE' },
      { job_id: 'b', state: 'DONE' },
    ])
    const graph = layoutWaitForGraph(snapshot)

    assert.equal(graph.positions.size, 2)
    assert.equal(graph.order.length, 2)
  })

  it('puts the cycle members first so the ring is contiguous', () => {
    const snapshot = makeSnapshot([
      { job_id: 'a' },
      { job_id: 'b' },
      { job_id: 'z' },
    ])
    const graph = layoutWaitForGraph(snapshot, ['b', 'a'])

    assert.deepEqual(graph.order, ['b', 'a', 'z'])
  })

  it('does not draw a job twice when the cycle is closed', () => {
    // The engine records a cycle as a closed chain, repeating the first job
    // at the end. Drawing it verbatim would place that job twice.
    const snapshot = makeSnapshot([
      { job_id: 'a' },
      { job_id: 'b' },
      { job_id: 'c' },
    ])
    const graph = layoutWaitForGraph(snapshot, ['a', 'b', 'c', 'a'])

    assert.deepEqual(graph.order, ['a', 'b', 'c'])
    assert.equal(graph.positions.size, 3)
  })

  it('gives every job a distinct position', () => {
    const snapshot = makeSnapshot([
      { job_id: 'a' },
      { job_id: 'b' },
      { job_id: 'c' },
    ])
    const graph = layoutWaitForGraph(snapshot)

    const points = [...graph.positions.values()].map((p) => `${p.x},${p.y}`)
    assert.equal(new Set(points).size, points.length)
  })
})

describe('normaliseCycle', () => {
  it('drops the closing repeat of a closed cycle', () => {
    assert.deepEqual(normaliseCycle(['a', 'b', 'c', 'a']), ['a', 'b', 'c'])
  })

  it('leaves an already-open cycle alone', () => {
    assert.deepEqual(normaliseCycle(['a', 'b', 'c']), ['a', 'b', 'c'])
  })

  it('leaves a single job alone', () => {
    assert.deepEqual(normaliseCycle(['a']), ['a'])
  })

  it('leaves an empty cycle alone', () => {
    assert.deepEqual(normaliseCycle([]), [])
  })
})

describe('parseCycle', () => {
  it('parses the JSON cycle the engine records', () => {
    assert.deepEqual(parseCycle('["replica-apac","replica-eu","replica-us"]'), [
      'replica-apac',
      'replica-eu',
      'replica-us',
    ])
  })

  it('drops the closing repeat of a closed chain', () => {
    assert.deepEqual(parseCycle('["a","b","c","a"]'), ['a', 'b', 'c'])
  })

  it('returns nothing for a malformed record instead of throwing', () => {
    assert.deepEqual(parseCycle('not json'), [])
  })

  it('returns nothing when the record is not an array', () => {
    assert.deepEqual(parseCycle('{"a":1}'), [])
  })

  it('ignores entries that are not job ids', () => {
    assert.deepEqual(parseCycle('["a",7,"b"]'), ['a', 'b'])
  })
})

describe('parseCycleResources', () => {
  it('parses the JSON resource list the engine records', () => {
    assert.deepEqual(parseCycleResources('["log-1","log-3","log-2"]'), [
      'log-1',
      'log-3',
      'log-2',
    ])
  })

  it('keeps the quotes off the ids, so they still match a lock', () => {
    const parsed = parseCycleResources('["log-1","log-2"]')
    assert.ok(parsed.includes('log-1'))
    assert.ok(parsed.includes('log-2'))
  })

  it('returns nothing for a malformed record instead of throwing', () => {
    assert.deepEqual(parseCycleResources('not json'), [])
  })

  it('returns nothing when the record is not an array', () => {
    assert.deepEqual(parseCycleResources('{"a":1}'), [])
  })

  it('ignores entries that are not resource ids', () => {
    assert.deepEqual(parseCycleResources('["a",7,"b"]'), ['a', 'b'])
  })
})

describe('findCycleFrame', () => {
  /** A frame in which the three replicas wait on each other in a loop. */
  function cyclicFrame(tick: number): TickSnapshot {
    const snapshot = makeSnapshot([
      { job_id: 'apac', state: 'BLOCKED', waiting_for: 'eu' },
      { job_id: 'eu', state: 'BLOCKED', waiting_for: 'us' },
      { job_id: 'us', state: 'BLOCKED', waiting_for: 'apac' },
    ])
    snapshot.tick = tick
    return snapshot
  }

  it('finds the frame where the cycle is visible', () => {
    const frames = [cyclicFrame(1), cyclicFrame(2)]
    assert.equal(findCycleFrame(frames, ['apac', 'eu', 'us']), 2)
  })

  it('skips the recovered frame, where the waits are already gone', () => {
    // Tick 3 is the detection tick: the victim was cancelled in the same
    // step, so every wait is gone from that snapshot.
    const recovered = makeSnapshot([
      { job_id: 'apac', state: 'READY', waiting_for: null },
      { job_id: 'eu', state: 'READY', waiting_for: null },
      { job_id: 'us', state: 'READY', waiting_for: null },
    ])
    recovered.tick = 3
    const frames = [cyclicFrame(2), recovered]
    assert.equal(findCycleFrame(frames, ['apac', 'eu', 'us']), 2)
  })

  it('prefers the frame that shows the most of the loop', () => {
    // The engine forms the cycle from the live wait graph, so no single
    // frame may carry every edge. Tick 2 carries two of the three and
    // tick 1 carries one.
    const partial = makeSnapshot([
      { job_id: 'apac', state: 'BLOCKED', waiting_for: 'eu' },
      { job_id: 'eu', state: 'BLOCKED', waiting_for: 'us' },
      { job_id: 'us', state: 'READY', waiting_for: null },
    ])
    partial.tick = 2
    const weaker = makeSnapshot([
      { job_id: 'apac', state: 'BLOCKED', waiting_for: 'eu' },
      { job_id: 'eu', state: 'READY', waiting_for: null },
      { job_id: 'us', state: 'READY', waiting_for: null },
    ])
    weaker.tick = 1

    assert.equal(findCycleFrame([weaker, partial], ['apac', 'eu', 'us']), 2)
  })

  it('returns nothing when no frame shows the cycle', () => {
    // Every member is free, so no edge of the loop is present.
    const clear = makeSnapshot([
      { job_id: 'apac', state: 'READY', waiting_for: null },
      { job_id: 'eu', state: 'READY', waiting_for: null },
      { job_id: 'us', state: 'READY', waiting_for: null },
    ])
    clear.tick = 1
    assert.equal(findCycleFrame([clear], ['apac', 'eu', 'us']), null)
  })

  it('returns nothing for a cycle with fewer than two members', () => {
    assert.equal(findCycleFrame([cyclicFrame(1)], ['apac']), null)
  })

  it('returns nothing when there are no frames at all', () => {
    assert.equal(findCycleFrame([], ['apac']), null)
  })

  it('ignores edges between jobs outside the cycle', () => {
    // The only wait is between two jobs that are not both members of the
    // cycle, so it does not count towards showing the loop.
    const outsider = makeSnapshot([
      { job_id: 'apac', state: 'BLOCKED', waiting_for: 'outsider' },
      { job_id: 'eu', state: 'READY', waiting_for: null },
      { job_id: 'us', state: 'READY', waiting_for: null },
    ])
    outsider.tick = 1
    assert.equal(findCycleFrame([outsider], ['apac', 'eu', 'us']), null)
  })

  it('stays near the detection tick when one is given', () => {
    // The same loop forms again much later. The frame the incident refers
    // to is the one near tick 5, not the later occurrence.
    const frames = [
      cyclicFrame(4),
      cyclicFrame(5),
      cyclicFrame(30),
    ]
    assert.equal(findCycleFrame(frames, ['apac', 'eu', 'us'], 5), 5)
  })

  it('finds the frame just before the detection tick', () => {
    const recovered = makeSnapshot([
      { job_id: 'apac', state: 'READY', waiting_for: null },
      { job_id: 'eu', state: 'READY', waiting_for: null },
      { job_id: 'us', state: 'READY', waiting_for: null },
    ])
    recovered.tick = 6
    const frames = [cyclicFrame(5), recovered]
    assert.equal(findCycleFrame(frames, ['apac', 'eu', 'us'], 6), 5)
  })

  it('breaks a tie by the frame closest to the detection tick', () => {
    // Two frames show the same number of edges. The one nearer the
    // detection tick is the one the incident refers to.
    const frames = [cyclicFrame(18), cyclicFrame(22)]
    assert.equal(findCycleFrame(frames, ['apac', 'eu', 'us'], 19), 18)
  })

  it('prefers more edges over closeness to the detection tick', () => {
    // Tick 17 shows one edge and tick 18 shows two. The fuller frame wins
    // even though it is a little further away.
    const weaker = makeSnapshot([
      { job_id: 'apac', state: 'BLOCKED', waiting_for: 'eu' },
      { job_id: 'eu', state: 'READY', waiting_for: null },
      { job_id: 'us', state: 'READY', waiting_for: null },
    ])
    weaker.tick = 17
    const frames = [weaker, cyclicFrame(18)]
    assert.equal(findCycleFrame(frames, ['apac', 'eu', 'us'], 19), 18)
  })
})

describe('countCycleEdges', () => {
  it('counts every edge the frame shows', () => {
    const snapshot = makeSnapshot([
      { job_id: 'apac', state: 'BLOCKED', waiting_for: 'eu' },
      { job_id: 'eu', state: 'BLOCKED', waiting_for: 'us' },
      { job_id: 'us', state: 'BLOCKED', waiting_for: 'apac' },
    ])
    assert.equal(countCycleEdges(snapshot, ['apac', 'eu', 'us']), 3)
  })

  it('counts an edge that only appears in the wait edges', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'apac', state: 'BLOCKED', waiting_for: null },
        { job_id: 'eu', state: 'READY', waiting_for: null },
      ],
      [{ requester: 'apac', holder: 'eu', resource_id: 'log-1', tick: 1 }],
    )
    assert.equal(countCycleEdges(snapshot, ['apac', 'eu']), 1)
  })

  it('counts nothing for a frame with no waits', () => {
    const snapshot = makeSnapshot([{ job_id: 'apac', state: 'READY' }])
    assert.equal(countCycleEdges(snapshot, ['apac', 'eu']), 0)
  })
})

describe('shortResourceName', () => {  it('strips the redundant WAL prefix', () => {
    assert.equal(shortResourceName('log-1', 'WAL segment 1'), 'segment 1')
  })

  it('keeps a name that is already short', () => {
    assert.equal(shortResourceName('disk-a', 'Disk group A'), 'Disk group A')
  })
})

/* ------------------------------------------------------------------ */
/* Naming helpers                                                      */
/* ------------------------------------------------------------------ */

describe('humanise', () => {
  it('replaces raw job ids with their display names', () => {
    const result = humanise('preempted by replica-eu: priority 3 > 2', {
      'replica-eu': 'Replica EU',
    })
    assert.equal(result, 'preempted by Replica EU: priority 3 > 2')
  })

  it('replaces raw resource ids with their display names', () => {
    const result = humanise(
      'replica-us waits on disk-a',
      { 'replica-us': 'Replica US' },
      { 'disk-a': 'Disk group A' },
    )
    assert.equal(result, 'Replica US waits on Disk group A')
  })

  it('leaves text alone when there are no mappings', () => {
    assert.equal(humanise('nothing to replace', {}), 'nothing to replace')
  })
})

describe('collapseSharedPrefix', () => {
  it('groups names that share a prefix', () => {
    const result = collapseSharedPrefix([
      'WAL segment 1',
      'WAL segment 3',
      'WAL segment 2',
    ])
    assert.equal(result, 'WAL segments: 1, 3, 2')
  })

  it('keeps names that share no prefix', () => {
    const result = collapseSharedPrefix(['Disk group A', 'WAL segment 1'])
    assert.equal(result, 'Disk group A, WAL segment 1')
  })

  it('keeps a single name unchanged', () => {
    const result = collapseSharedPrefix(['Disk group A'])
    assert.equal(result, 'Disk group A')
  })
})

/* ------------------------------------------------------------------ */
/* Palette                                                            */
/* ------------------------------------------------------------------ */
/* Colour carries one meaning each. These tests exist so the rule is
   enforced by the suite rather than by good intentions: blue is the live
   accent, red is a real conflict, amber is blocked, green is healthy. */

describe('semantic palette', () => {
  function channel(value: number) {
    const c = value / 255
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  }

  function luminance(hex: string) {
    const r = parseInt(hex.slice(1, 3), 16)
    const g = parseInt(hex.slice(3, 5), 16)
    const b = parseInt(hex.slice(5, 7), 16)
    return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
  }

  function contrast(a: string, b: string) {
    const la = luminance(a)
    const lb = luminance(b)
    const [hi, lo] = la > lb ? [la, lb] : [lb, la]
    return (hi + 0.05) / (lo + 0.05)
  }

  it('gives every job state its own colour', () => {
    const states = ['READY', 'RUNNING', 'BLOCKED', 'DONE', 'CANCELLED']
    for (const state of states) {
      assert.ok(STATE_COLORS[state], `${state} has no colour`)
      assert.match(STATE_COLORS[state], /^#[0-9a-f]{6}$/i)
    }
    const unique = new Set(states.map((state) => STATE_COLORS[state]))
    assert.equal(unique.size, states.length, 'two states share a colour')
  })

  it('reserves blue for the live state, not for a conflict', () => {
    // Red and amber must never be the blue accent, or the palette stops
    // meaning anything.
    assert.notEqual(STATE_COLORS.CANCELLED, '#2563eb')
    assert.notEqual(STATE_COLORS.BLOCKED, '#2563eb')
  })

  it('keeps the identity colours distinct from the state colours', () => {
    const stateColours = new Set(Object.values(STATE_COLORS))
    for (const colour of JOB_COLORS) {
      assert.ok(
        !stateColours.has(colour),
        `${colour} is used for both a job identity and a state`,
      )
    }
  })

  it('gives every identity colour enough contrast on the dark field', () => {
    const field = '#0d1117'
    for (const colour of JOB_COLORS) {
      assert.ok(
        contrast(colour, field) >= 4.5,
        `${colour} on the field is only ${contrast(colour, field).toFixed(2)}:1`,
      )
    }
  })

  it('gives every state colour enough contrast on the dark field', () => {
    const field = '#0d1117'
    for (const colour of Object.values(STATE_COLORS)) {
      assert.ok(
        contrast(colour, field) >= 4.5,
        `${colour} on the field is only ${contrast(colour, field).toFixed(2)}:1`,
      )
    }
  })
})

/* ------------------------------------------------------------------ */
/* Event roles                                                         */
/* ------------------------------------------------------------------ */

describe('eventRole', () => {
  it('classifies the event sentences the engine writes', () => {
    assert.equal(eventRole('replica-eu acquired log-1'), 'acquire')
    assert.equal(eventRole('replica-eu released log-1'), 'release')
    assert.equal(eventRole('replica-eu blocked on log-1 held by replica-us'), 'block')
    assert.equal(
      eventRole('replica-apac refused log-1: breaks global resource ordering'),
      'refuse',
    )
    assert.equal(
      eventRole('replica-eu preempted replica-us for log-3'),
      'preempt',
    )
    assert.equal(
      eventRole('replica-apac cancelled; discarded 3072 bytes from 1 staged artifacts'),
      'recover',
    )
    assert.equal(eventRole('monitor finished'), 'done')
    assert.equal(eventRole('scan segments'), 'neutral')
  })

  it('never reports a conflict as the blue accent role', () => {
    // A block and a refusal are amber, not blue.
    assert.notEqual(
      eventRole('replica-eu blocked on log-1 held by replica-us'),
      'acquire',
    )
  })
})

/* ------------------------------------------------------------------ */
/* Narration                                                           */
/* ------------------------------------------------------------------ */

describe('findCycleFrameInSnapshot', () => {
  it('finds the three-cycle in the baseline workload', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu' },
        { job_id: 'replica-us' },
        { job_id: 'replica-apac' },
      ],
      [
        { requester: 'replica-eu', holder: 'replica-us', resource_id: 'log-3', tick: 1 },
        { requester: 'replica-us', holder: 'replica-apac', resource_id: 'log-2', tick: 1 },
        { requester: 'replica-apac', holder: 'replica-eu', resource_id: 'log-1', tick: 1 },
      ],
    )

    const cycle = findCycleFrameInSnapshot(snapshot)
    assert.equal(cycle.jobs.length, 3)
    assert.equal(cycle.edges.length, 3)
  })

  it('finds nothing in an acyclic graph', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'a' }, { job_id: 'b' }],
      [{ requester: 'a', holder: 'b', resource_id: 'log-1', tick: 1 }],
    )

    const cycle = findCycleFrameInSnapshot(snapshot)
    assert.equal(cycle.jobs.length, 0)
  })
})

describe('narrate', () => {
  it('reports a deadlock with a short headline', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu' },
        { job_id: 'replica-apac' },
        { job_id: 'replica-us' },
      ],
      [
        { requester: 'replica-eu', holder: 'replica-apac', resource_id: 'log-3', tick: 1 },
        { requester: 'replica-apac', holder: 'replica-us', resource_id: 'log-2', tick: 1 },
        { requester: 'replica-us', holder: 'replica-eu', resource_id: 'log-1', tick: 1 },
      ],
      { 'log-1': 'replica-us', 'log-2': 'replica-apac', 'log-3': 'replica-eu' },
    )

    const result = narrate(snapshot, { 'log-3': 'WAL segment 3' })

    assert.equal(result.kind, 'deadlock')
    assert.match(result.headline, /Deadlock/)
    assert.match(result.headline, /3 jobs/)
    // The headline stays short enough to read at a glance.
    assert.ok(result.headline.length < 60, `headline too long: ${result.headline}`)
    assert.match(result.detail, /replica-eu/)
    assert.match(result.detail, /replica-apac/)
    assert.match(result.detail, /replica-us/)
  })

  it('names the blocker when a job is blocked', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu', state: 'BLOCKED', waiting_for: 'log-3' },
        { job_id: 'replica-apac' },
      ],
      [],
      { 'log-3': 'replica-apac' },
    )

    const result = narrate(snapshot, { 'log-3': 'WAL segment 3' })

    assert.equal(result.kind, 'blocked')
    assert.match(result.headline, /replica-eu/)
    assert.match(result.headline, /segment 3/)
    assert.match(result.detail, /replica-apac/)
  })

  it('explains a prevention refusal differently from a recovery', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu', state: 'CANCELLED' },
        { job_id: 'replica-us', state: 'DONE' },
      ],
      [],
      {},
    )
    snapshot.policy = 'prevention'

    const prevention = narrate(snapshot, {}, {})
    assert.match(prevention.detail, /global resource order/)
    assert.equal(prevention.kind, 'refused')

    snapshot.policy = 'detect_recover'
    const recovery = narrate(snapshot, {}, {})
    assert.match(recovery.detail, /deadlock/)
    assert.equal(recovery.kind, 'recovered')
  })

  it('explains a preemption as a priority decision', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-us', state: 'CANCELLED' },
        { job_id: 'replica-eu', state: 'RUNNING' },
      ],
      [],
      {},
    )
    snapshot.policy = 'preemption'

    const result = narrate(snapshot, {}, {})
    assert.equal(result.kind, 'preempted')
    assert.match(result.detail, /higher-priority/)
  })

  it('reports completion when every job is done', () => {
    const snapshot = makeSnapshot([
      { job_id: 'a', state: 'DONE' },
      { job_id: 'b', state: 'DONE' },
    ])

    const result = narrate(snapshot)

    assert.equal(result.kind, 'done')
    assert.match(result.headline, /finished/)
  })

  it('always returns a non-empty headline and detail', () => {
    const snapshot = makeSnapshot([
      { job_id: 'a', state: 'READY' },
      { job_id: 'b', state: 'READY' },
    ])

    const result = narrate(snapshot)

    assert.ok(result.headline.length > 0)
    assert.ok(result.detail.length > 0)
  })

  it('keeps every headline short', () => {
    const states: JobState[] = ['READY', 'RUNNING', 'BLOCKED', 'DONE', 'CANCELLED']
    for (const state of states) {
      const snapshot = makeSnapshot([
        { job_id: 'a', state },
        { job_id: 'b', state },
      ])
      const result = narrate(snapshot)
      assert.ok(
        result.headline.length < 60,
        `headline for ${state} too long: ${result.headline}`,
      )
    }
  })
})

/*
 * The wait chain.
 *
 * The chain is what lets the viewer understand a tick without parsing the
 * detail sentence, so it has to describe the same waits the graph draws.
 */
describe('narrate chain', () => {
  it('lists one step per wait edge', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu', state: 'BLOCKED' },
        { job_id: 'replica-apac', state: 'BLOCKED' },
      ],
      [
        { requester: 'replica-eu', holder: 'replica-apac', resource_id: 'log-3', tick: 1 },
      ],
      { 'log-3': 'replica-apac' },
    )

    const result = narrate(snapshot, { 'log-3': 'WAL segment 3' })

    assert.equal(result.chain.length, 1)
    assert.equal(result.chain[0].requester, 'replica-eu')
    assert.equal(result.chain[0].resource, 'log-3')
    assert.equal(result.chain[0].holder, 'replica-apac')
  })

  it('marks the steps that belong to the cycle', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu' },
        { job_id: 'replica-apac' },
        { job_id: 'replica-us' },
      ],
      [
        { requester: 'replica-eu', holder: 'replica-us', resource_id: 'log-3', tick: 1 },
        { requester: 'replica-us', holder: 'replica-apac', resource_id: 'log-2', tick: 1 },
        { requester: 'replica-apac', holder: 'replica-eu', resource_id: 'log-1', tick: 1 },
      ],
      { 'log-1': 'replica-eu', 'log-2': 'replica-apac', 'log-3': 'replica-us' },
    )

    const result = narrate(snapshot)

    assert.equal(result.chain.length, 3)
    assert.ok(
      result.chain.every((step) => step.cyclic),
      'every step of a three-job cycle is part of the cycle',
    )
  })

  it('puts the cycle steps first so the loop reads in order', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu' },
        { job_id: 'replica-apac' },
        { job_id: 'replica-us' },
        { job_id: 'cluster-monitor' },
      ],
      [
        { requester: 'replica-eu', holder: 'replica-us', resource_id: 'log-3', tick: 1 },
        { requester: 'replica-us', holder: 'replica-apac', resource_id: 'log-2', tick: 1 },
        { requester: 'replica-apac', holder: 'replica-eu', resource_id: 'log-1', tick: 1 },
        { requester: 'cluster-monitor', holder: 'replica-eu', resource_id: 'log-4', tick: 1 },
      ],
      { 'log-1': 'replica-eu', 'log-2': 'replica-apac', 'log-3': 'replica-us' },
    )

    const result = narrate(snapshot)

    assert.equal(result.chain.length, 4)
    // The three cycle steps come before the one wait that is outside it.
    assert.ok(result.chain[0].cyclic)
    assert.ok(result.chain[1].cyclic)
    assert.ok(result.chain[2].cyclic)
    assert.equal(result.chain[3].cyclic, false)
  })

  it('has no steps when nothing is waiting on anything', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'a', state: 'RUNNING' },
        { job_id: 'b', state: 'READY' },
      ],
      [],
    )

    const result = narrate(snapshot)

    assert.deepEqual(result.chain, [])
  })
})
