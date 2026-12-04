/**
 * The narration of a tick.
 *
 * The narration is the words that explain the drawing. The case that
 * matters most is the recovered deadlock: under detect-and-recover the
 * engine breaks the cycle in the same tick it detects it, so the frame
 * that shows the detection no longer holds the loop. Without the
 * recorded incident the viewer was told a job had been cancelled and
 * never heard that a deadlock had happened at all.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { narrate, type IncidentContext } from './narrate.ts'
import type { JobSnapshot, TickSnapshot, WaitEdge } from './types.ts'

/** A minimal snapshot with the given jobs and wait edges. */
function makeSnapshot(
  jobs: Array<Partial<JobSnapshot> & { job_id: string }>,
  waitEdges: WaitEdge[] = [],
  ownership: Record<string, string | null> = {},
  tick = 1,
  policy: TickSnapshot['policy'] = 'unrestricted',
): TickSnapshot {
  return {
    tick,
    policy,
    jobs: jobs.map((job) => ({
      name: job.job_id,
      role: 'replica',
      state: 'READY',
      step_index: 0,
      holding: [],
      waiting_for: null,
      priority: 1,
      ...job,
    })),
    ownership,
    wait_edges: waitEdges,
    events: [],
  }
}

/** The three edges of a closed cycle. */
const CYCLE_EDGES: WaitEdge[] = [
  { requester: 'replica-eu', holder: 'replica-us', resource_id: 'log-3', tick: 4 },
  { requester: 'replica-us', holder: 'replica-apac', resource_id: 'log-2', tick: 4 },
  { requester: 'replica-apac', holder: 'replica-eu', resource_id: 'log-1', tick: 4 },
]

describe('narrate', () => {
  it('names the deadlock when the frame still holds the loop', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu', state: 'BLOCKED' },
        { job_id: 'replica-us', state: 'BLOCKED' },
        { job_id: 'replica-apac', state: 'BLOCKED' },
      ],
      CYCLE_EDGES,
      { 'log-1': 'replica-eu', 'log-2': 'replica-apac', 'log-3': 'replica-us' },
      4,
    )

    const result = narrate(snapshot)

    assert.equal(result.kind, 'deadlock')
    assert.equal(result.tone, 'danger')
    assert.match(result.headline, /3 jobs stuck in a loop/)
    assert.match(result.detail, /Nobody can proceed/)
    assert.equal(result.chain.length, 3)
    assert.ok(result.chain.every((step) => step.cyclic))
  })

  it('narrates a recovered deadlock as detected and broken at the detection tick', () => {
    // The engine cancels the victim in the same step it detects the
    // deadlock, so the frame holds no wait edges at all.
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu', state: 'BLOCKED' },
        { job_id: 'replica-us', state: 'CANCELLED' },
        { job_id: 'replica-apac', state: 'BLOCKED' },
      ],
      [],
      {},
      4,
      'detect_recover',
    )

    const incident: IncidentContext = {
      cycle: ['replica-eu', 'replica-us', 'replica-apac', 'replica-eu'],
      detectedTick: 4,
      victim: 'replica-us',
    }

    const result = narrate(
      snapshot,
      { 'log-1': 'WAL segment 1' },
      { 'replica-us': 'Replica US' },
      incident,
    )

    assert.equal(result.kind, 'deadlock-recovered')
    assert.equal(result.tone, 'good')
    assert.equal(result.label, 'Recovered')
    assert.match(result.headline, /Deadlock detected/)
    assert.match(result.detail, /formed a cycle of waits/)
    assert.match(result.detail, /broken by cancelling Replica US/)
    assert.match(result.detail, /run carried on/)
  })

  it('narration of a recovered deadlock falls back when there was no victim', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'replica-eu', state: 'BLOCKED' }],
      [],
      {},
      4,
      'detect_recover',
    )

    const result = narrate(snapshot, {}, {}, {
      cycle: ['replica-eu', 'replica-apac'],
      detectedTick: 4,
      victim: null,
    })

    assert.equal(result.kind, 'deadlock-recovered')
    assert.match(result.detail, /It was broken and the run carried on/)
  })

  it('does not narrate the deadlock on any other tick', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu', state: 'BLOCKED' },
        { job_id: 'replica-us', state: 'CANCELLED' },
      ],
      [],
      {},
      5,
      'detect_recover',
    )

    const result = narrate(snapshot, {}, {}, {
      cycle: ['replica-eu', 'replica-us'],
      detectedTick: 4,
      victim: 'replica-us',
    })

    assert.notEqual(result.kind, 'deadlock-recovered')
  })

  it('ignores an incident whose cycle is too short to be a loop', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'replica-eu', state: 'BLOCKED' }],
      [],
      {},
      4,
      'detect_recover',
    )

    const result = narrate(snapshot, {}, {}, {
      cycle: ['replica-eu'],
      detectedTick: 4,
      victim: 'replica-eu',
    })

    assert.notEqual(result.kind, 'deadlock-recovered')
  })

  it('names the job that was blocked when nothing is in a cycle', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'replica-eu', state: 'BLOCKED', waiting_for: 'log-1' },
        { job_id: 'replica-us', state: 'RUNNING' },
      ],
      [
        {
          requester: 'replica-eu',
          holder: 'replica-us',
          resource_id: 'log-1',
          tick: 1,
        },
      ],
      { 'log-1': 'replica-us' },
    )

    const result = narrate(
      snapshot,
      { 'log-1': 'WAL segment 1' },
      { 'replica-eu': 'Replica EU', 'replica-us': 'Replica US' },
    )

    assert.equal(result.kind, 'blocked')
    // The narration drops the shared "WAL" prefix so the sentence reads
    // naturally; the map and the ledger keep the full name.
    assert.match(result.headline, /Replica EU is blocked on segment 1/)
    assert.match(result.detail, /Replica EU wants segment 1 from Replica US/)
  })
})
