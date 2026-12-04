/**
 * Tests for the event timeline's sentence parser.
 *
 * The engine writes each event as one plain sentence. The parser turns
 * those sentences into structured rows, so a mis-parsed sentence would show
 * up in the timeline as a blank or misleading row.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { parseEvent } from './events.ts'

const jobNames: Record<string, string> = {
  'replica-apac': 'Replica APAC',
  'replica-eu': 'Replica EU',
  'replica-us': 'Replica US',
  monitor: 'Cluster monitor',
}

const resourceNames: Record<string, string> = {
  'log-1': 'WAL segment 1',
  'log-2': 'WAL segment 2',
  'disk-a': 'Disk group A',
}

describe('parseEvent participants', () => {
  it('names the job and the lock of an acquisition', () => {
    const event = parseEvent('replica-eu acquired log-1', 1, jobNames, resourceNames)
    assert.deepEqual(event.participants, ['replica-eu', 'log-1'])
  })

  it('names the waiter, the lock and the holder of a block', () => {
    const event = parseEvent(
      'replica-apac blocked on log-1 held by replica-eu',
      1,
      jobNames,
      resourceNames,
    )
    assert.deepEqual(event.participants, ['replica-apac', 'log-1', 'replica-eu'])
  })

  it('names the winner, the victim and the lock of a preemption', () => {
    const event = parseEvent(
      'replica-eu preempted replica-us for log-3',
      1,
      jobNames,
      resourceNames,
    )
    assert.deepEqual(event.participants, ['replica-eu', 'replica-us', 'log-3'])
  })

  it('names every job in a detected cycle', () => {
    const event = parseEvent(
      'wait-for cycle detected: replica-apac -> replica-eu -> replica-us -> replica-apac',
      19,
      jobNames,
      resourceNames,
    )
    assert.deepEqual(event.participants, [
      'replica-apac',
      'replica-eu',
      'replica-us',
      'replica-apac',
    ])
  })

  it('names nobody for a step that mentions no job', () => {
    const event = parseEvent('scan segments', 2, jobNames, resourceNames)
    assert.deepEqual(event.participants, [])
  })
})

describe('parseEvent', () => {
  it('reads an acquisition', () => {
    const event = parseEvent(
      'replica-eu acquired log-1',
      3,
      jobNames,
      resourceNames,
    )
    assert.equal(event.jobId, 'replica-eu')
    assert.equal(event.jobName, 'Replica EU')
    assert.equal(event.action, 'Acquire')
    assert.equal(event.resource, 'WAL segment 1')
    assert.equal(event.role, 'acquire')
  })

  it('reads a release', () => {
    const event = parseEvent(
      'replica-eu released log-1',
      4,
      jobNames,
      resourceNames,
    )
    assert.equal(event.action, 'Release')
    assert.equal(event.role, 'release')
  })

  it('reads a block and names the holder', () => {
    const event = parseEvent(
      'replica-apac blocked on log-1 held by replica-eu',
      5,
      jobNames,
      resourceNames,
    )
    assert.equal(event.jobName, 'Replica APAC')
    assert.equal(event.action, 'Blocked')
    assert.equal(event.resource, 'WAL segment 1')
    assert.equal(event.result, 'held by Replica EU')
    assert.equal(event.role, 'block')
  })

  it('reads a refusal', () => {
    const event = parseEvent(
      'replica-us refused log-3: breaks global resource ordering',
      6,
      jobNames,
      resourceNames,
    )
    assert.equal(event.action, 'Refused')
    assert.equal(event.role, 'refuse')
  })

  it('reads a preemption and names the victim', () => {
    const event = parseEvent(
      'replica-eu preempted replica-us for log-3',
      7,
      jobNames,
      resourceNames,
    )
    assert.equal(event.action, 'Preempted')
    assert.equal(event.result, 'Replica US was sacrificed')
    assert.equal(event.role, 'preempt')
  })

  it('reads a completion', () => {
    const event = parseEvent('replica-us finished', 8, jobNames, resourceNames)
    assert.equal(event.action, 'Finished')
    assert.equal(event.role, 'done')
  })

  it('names the cluster when a cycle is detected', () => {
    const event = parseEvent(
      'wait-for cycle detected: replica-apac -> replica-eu -> replica-us -> replica-apac',
      19,
      jobNames,
      resourceNames,
    )
    assert.equal(event.jobName, 'Cluster')
    assert.equal(event.action, 'Deadlock')
    assert.equal(event.resource, null)
    assert.equal(
      event.result,
      'Replica APAC -> Replica EU -> Replica US -> Replica APAC',
    )
    assert.equal(event.role, 'refuse')
  })

  it('names the cluster when the wedge is recorded', () => {
    const event = parseEvent(
      'cluster wedged: replica-apac -> replica-eu -> replica-us',
      19,
      jobNames,
      resourceNames,
    )
    assert.equal(event.jobName, 'Cluster')
    assert.equal(event.action, 'Frozen')
    assert.equal(event.result, 'Replica APAC -> Replica EU -> Replica US')
  })

  it('explains a wedge with no provable cycle', () => {
    const event = parseEvent(
      'all jobs blocked with no provable cycle',
      12,
      jobNames,
      resourceNames,
    )
    assert.equal(event.jobName, 'Cluster')
    assert.equal(event.action, 'Frozen')
    assert.equal(event.role, 'block')
  })

  it('falls back to the label for an unrecognised event', () => {
    const event = parseEvent('scan segments', 9, jobNames, resourceNames)
    assert.equal(event.jobName, '—')
    assert.equal(event.action, 'Step')
    assert.equal(event.result, 'scan segments')
  })

  it('keeps the tick it was given', () => {
    const event = parseEvent('scan segments', 42, jobNames, resourceNames)
    assert.equal(event.tick, 42)
  })

  it('never loses an event', () => {
    // Every sentence the engine can write still produces a row.
    const sentences = [
      'replica-eu acquired log-1',
      'replica-eu released log-1',
      'replica-apac blocked on log-1 held by replica-eu',
      'replica-us refused log-3: breaks global resource ordering',
      'replica-apac cancelled; discarded 1024 bytes from 2 staged artifacts',
      'replica-eu preempted replica-us for log-3',
      'replica-us finished',
      'wait-for cycle detected: replica-apac -> replica-eu -> replica-us',
      'cluster wedged: replica-apac -> replica-eu -> replica-us',
      'all jobs blocked with no provable cycle',
      'scan segments',
    ]
    for (const sentence of sentences) {
      const event = parseEvent(sentence, 1, jobNames, resourceNames)
      assert.ok(event.result.length > 0, `no result for "${sentence}"`)
      assert.ok(event.action.length > 0, `no action for "${sentence}"`)
      assert.equal(event.raw, sentence)
    }
  })
})
