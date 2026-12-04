/**
 * Tests for the per-tick account.
 *
 * The point of the account is that a tick can be read as a sentence rather
 * than decoded from a grid of columns, so the tests check the sentences
 * that come out of it and the order they come out in.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { lineSentence, tellTickStory } from './tickstory.ts'
import type { JobSnapshot, JobState, TickSnapshot } from './types.ts'

const jobNames: Record<string, string> = {
  'replica-apac': 'Replica APAC',
  'replica-eu': 'Replica EU',
  'replica-us': 'Replica US',
}

const resourceNames: Record<string, string> = {
  'log-1': 'WAL segment 1',
  'log-2': 'WAL segment 2',
  'log-3': 'WAL segment 3',
}

/** A job in the given state. */
function job(
  jobId: string,
  state: JobState,
  extra: Partial<JobSnapshot> = {},
): JobSnapshot {
  return {
    job_id: jobId,
    name: jobNames[jobId] ?? jobId,
    state,
    step_index: 0,
    holding: [],
    waiting_for: null,
    priority: 0,
    role: 'replica',
    ...extra,
  }
}

/** A tick with the given events and jobs. */
function tick(
  events: string[],
  jobs: JobSnapshot[] = [],
): TickSnapshot {
  return {
    tick: 1,
    policy: 'unrestricted',
    jobs,
    ownership: {},
    wait_edges: [],
    events,
  }
}

describe('tellTickStory', () => {
  it('reads an acquisition as a sentence with its outcome', () => {
    const story = tellTickStory(
      tick(['replica-eu acquired log-1']),
      jobNames,
      resourceNames,
    )

    assert.equal(story.lines.length, 1)
    assert.equal(story.lines[0].actor, 'Replica EU')
    assert.equal(story.lines[0].action, 'acquired')
    assert.equal(story.lines[0].resource, 'WAL segment 1')
    assert.equal(story.lines[0].outcome, 'lock taken')
    assert.equal(
      story.headline,
      'Replica EU acquired WAL segment 1 — lock taken',
    )
  })

  it('names the waiter, the lock and the holder of a block', () => {
    const story = tellTickStory(
      tick(['replica-apac blocked on log-2 held by replica-eu']),
      jobNames,
      resourceNames,
    )

    assert.equal(story.lines[0].actor, 'Replica APAC')
    assert.equal(story.lines[0].action, 'was blocked on')
    assert.equal(story.lines[0].resource, 'WAL segment 2')
    assert.equal(story.lines[0].outcome, 'held by Replica EU')
    assert.equal(
      story.headline,
      'Replica APAC was blocked on WAL segment 2 — held by Replica EU',
    )
  })

  it('carries the ordering reason on a refusal', () => {
    const story = tellTickStory(
      tick(['replica-us refused log-3: breaks global resource ordering']),
      jobNames,
      resourceNames,
    )

    assert.equal(story.lines[0].action, 'was refused')
    assert.equal(story.lines[0].outcome, 'breaks global resource ordering')
    assert.match(story.headline, /breaks global resource ordering/)
  })

  it('puts a detected cycle first and names every job in the loop', () => {
    const story = tellTickStory(
      tick([
        'replica-eu acquired log-1',
        'wait-for cycle detected: replica-apac -> replica-eu -> replica-us',
        'replica-apac blocked on log-2 held by replica-eu',
      ]),
      jobNames,
      resourceNames,
    )

    // The cycle and the block both carry weight; the cycle outranks them.
    assert.match(story.lines[0].action, /deadlock/i)
    assert.match(story.lines[0].outcome, /Replica APAC/)
    assert.match(story.lines[0].outcome, /Replica EU/)
    assert.match(story.lines[0].outcome, /Replica US/)
  })

  it('leads with the block rather than the release that followed it', () => {
    const story = tellTickStory(
      tick([
        'replica-eu released log-1',
        'replica-apac blocked on log-2 held by replica-eu',
      ]),
      jobNames,
      resourceNames,
    )

    assert.equal(story.lines[0].role, 'block')
    assert.equal(story.lines[1].role, 'release')
  })

  it('states the cluster consequence when the tick did not explain itself', () => {
    const story = tellTickStory(
      tick(['replica-us finished'], [job('replica-us', 'DONE')]),
      jobNames,
      resourceNames,
    )

    assert.ok(story.consequence)
    assert.match(story.consequence, /finished/i)
  })

  it('does not repeat the cluster state under a block', () => {
    const story = tellTickStory(
      tick(
        ['replica-apac blocked on log-2 held by replica-eu'],
        [job('replica-apac', 'BLOCKED', { waiting_for: 'replica-eu' })],
      ),
      jobNames,
      resourceNames,
    )

    // The block's own outcome says it, so no consequence is added.
    assert.equal(story.consequence, null)
  })

  it('gives an empty tick a sensible story rather than an empty one', () => {
    const story = tellTickStory(tick([]), jobNames, resourceNames)

    assert.equal(story.lines.length, 0)
    assert.ok(story.headline.length > 0)
    assert.match(story.headline, /nothing/i)
  })

  it('never leaves the outcome blank on a parsed event', () => {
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
      const story = tellTickStory(tick([sentence]), jobNames, resourceNames)
      assert.equal(story.lines.length, 1, `lost the event "${sentence}"`)
      assert.ok(
        story.lines[0].outcome.length > 0,
        `no outcome for "${sentence}"`,
      )
      assert.ok(
        story.lines[0].action.length > 0,
        `no action for "${sentence}"`,
      )
    }
  })

  it('keeps every event on a tick with several of them', () => {
    const story = tellTickStory(
      tick([
        'replica-eu acquired log-1',
        'replica-us finished',
        'replica-eu released log-1',
      ]),
      jobNames,
      resourceNames,
    )

    assert.equal(story.lines.length, 3)
  })
})

describe('lineSentence', () => {
  it('sets the outcome off with a dash', () => {
    assert.equal(
      lineSentence({
        actor: 'Replica EU',
        action: 'released',
        resource: 'WAL segment 1',
        outcome: 'lock freed',
        role: 'release',
      }),
      'Replica EU released WAL segment 1 — lock freed',
    )
  })

  it('reads a cluster event as a statement about the cluster', () => {
    assert.equal(
      lineSentence({
        actor: 'Cluster',
        action: 'detected a deadlock',
        resource: null,
        outcome: 'Replica APAC -> Replica EU',
        role: 'refuse',
      }),
      'detected a deadlock — Replica APAC -> Replica EU',
    )
  })

  it('reads an event that named nobody as its label alone', () => {
    // A compute or stage step records only its label, so there is no actor
    // to name and the label is the sentence.
    assert.equal(
      lineSentence({
        actor: '—',
        action: 'ran a step',
        resource: null,
        outcome: 'scan segments',
        role: 'neutral',
      }),
      'scan segments',
    )
  })
})
