/**
 * The state history of a job.
 *
 * The rule that matters is that a tick where nothing changed produces no
 * row: the history is a list of transitions, not a list of ticks.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { stateHistory, stateWord } from './nodehistory.ts'
import type { JobSnapshot, TickSnapshot } from './types.ts'

/** A snapshot whose jobs are all in one state. */
function frame(tick: number, jobs: Array<[string, string]>): TickSnapshot {
  return {
    tick,
    policy: 'unrestricted',
    jobs: jobs.map(([job_id, state]) => ({
      job_id,
      name: job_id,
      state,
      step_index: 0,
      holding: [],
      waiting_for: null,
      priority: 0,
      role: 'replica',
    })) as JobSnapshot[],
    ownership: {},
    wait_edges: [],
    events: [],
  }
}

describe('stateHistory', () => {
  it('records the state a job started the run in', () => {
    const history = stateHistory([frame(1, [['replica-eu', 'READY']])], 'replica-eu')

    assert.deepEqual(history, [{ tick: 1, state: 'READY' }])
  })

  it('records only the ticks where the state changed', () => {
    const history = stateHistory(
      [
        frame(1, [['replica-eu', 'READY']]),
        frame(2, [['replica-eu', 'RUNNING']]),
        frame(3, [['replica-eu', 'RUNNING']]),
        frame(4, [['replica-eu', 'RUNNING']]),
        frame(5, [['replica-eu', 'BLOCKED']]),
      ],
      'replica-eu',
    )

    assert.deepEqual(history, [
      { tick: 1, state: 'READY' },
      { tick: 2, state: 'RUNNING' },
      { tick: 5, state: 'BLOCKED' },
    ])
  })

  it('follows a job through the whole cycle of a deadlock', () => {
    const history = stateHistory(
      [
        frame(1, [['replica-eu', 'READY']]),
        frame(2, [['replica-eu', 'RUNNING']]),
        frame(3, [['replica-eu', 'BLOCKED']]),
        frame(4, [['replica-eu', 'BLOCKED']]),
      ],
      'replica-eu',
    )

    assert.deepEqual(
      history.map((entry) => entry.state),
      ['READY', 'RUNNING', 'BLOCKED'],
    )
  })

  it('ignores the other jobs on the tick', () => {
    const history = stateHistory(
      [frame(1, [['replica-eu', 'READY'], ['replica-us', 'RUNNING']])],
      'replica-eu',
    )

    assert.deepEqual(history, [{ tick: 1, state: 'READY' }])
  })

  it('says nothing about a job that is not in the run', () => {
    const history = stateHistory([frame(1, [['replica-eu', 'READY']])], 'nope')

    assert.deepEqual(history, [])
  })

  it('copes with an empty run', () => {
    assert.deepEqual(stateHistory([], 'replica-eu'), [])
  })
})

describe('stateWord', () => {
  it('matches the word written on the node card', () => {
    assert.equal(stateWord('READY'), 'ready')
    assert.equal(stateWord('RUNNING'), 'running')
    assert.equal(stateWord('BLOCKED'), 'blocked')
    assert.equal(stateWord('DONE'), 'finished')
    assert.equal(stateWord('CANCELLED'), 'cancelled')
  })

  it('falls back to ready for a state it does not know', () => {
    assert.equal(stateWord('SOMETHING'), 'ready')
  })
})
