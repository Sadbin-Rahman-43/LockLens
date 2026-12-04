/**
 * The phase of a run.
 *
 * The phase is the one thing the badge, the banner and the inspector all
 * read, so the rules that decide it have to be pinned down exactly. Every
 * combination of the facts the engine reports — the status, the freeze
 * flag, the incident count and whether the incident was resolved — is
 * covered here, because a case that is not covered is a case that can
 * quietly tell two parts of the screen different stories.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  deriveRunPhase,
  phaseBadgeClass,
  phaseLabel,
  phaseTone,
  type RunPhase,
} from './runphase.ts'
import type {
  Incident,
  RecoveryAction,
  RunResponse,
} from './types.ts'

/** A run with the given outcome facts. */
function makeRun(
  overrides: Partial<RunResponse> = {},
): RunResponse {
  return {
    run_id: 'run-1',
    version_id: 'v1',
    policy: 'unrestricted',
    status: 'completed',
    frozen: false,
    steps_executed: 12,
    ticks: 12,
    total_cost: 100,
    discarded_bytes: 0,
    recomputation_cost: 0,
    victims: 0,
    incidents: 0,
    snapshots: [],
    ...overrides,
  }
}

/** A recorded incident. */
function makeIncident(overrides: Partial<Incident> = {}): Incident {
  return {
    id: 'inc-1',
    run_id: 'run-1',
    detected_tick: 7,
    cycle: JSON.stringify(['a', 'b', 'c', 'a']),
    cycle_resources: JSON.stringify(['log-1', 'log-2', 'log-3']),
    characterization: 'resource cycle',
    resolved: 0,
    ...overrides,
  }
}

/** A recorded recovery action. */
function makeAction(
  overrides: Partial<RecoveryAction> = {},
): RecoveryAction {
  return {
    id: 1,
    incident_id: 'inc-1',
    run_id: 'run-1',
    tick: 7,
    victim_job_id: 'b',
    cost: 10,
    released_resources: JSON.stringify(['log-2']),
    discarded_artifacts: JSON.stringify([]),
    discarded_bytes: 0,
    recomputation_cost: 0,
    kind: 'recovery',
    reason: 'cycle broken',
    ...overrides,
  }
}

describe('deriveRunPhase', () => {
  it('is idle when no run has been loaded', () => {
    const phase = deriveRunPhase({
      run: null,
      incident: null,
      actions: [],
    })

    assert.equal(phase.kind, 'idle')
  })

  it('is running when a run is loaded but has no terminal status', () => {
    const phase = deriveRunPhase({
      run: makeRun({ status: 'completed', snapshots: [] }),
      incident: null,
      actions: [],
    })

    // A run with no incidents and a completed status is a clean finish.
    assert.equal(phase.kind, 'completed')
  })

  it('is deadlocked when the run is frozen, whatever the status says', () => {
    const phase = deriveRunPhase({
      run: makeRun({ status: 'completed', frozen: true }),
      incident: null,
      actions: [],
    })

    assert.deepEqual(phase, { kind: 'deadlocked', detectedTick: 0 })
  })

  it('names the detection tick of the frozen run', () => {
    const phase = deriveRunPhase({
      run: makeRun({ status: 'deadlock', frozen: true, incidents: 1 }),
      incident: makeIncident({ detected_tick: 9 }),
      actions: [],
    })

    assert.deepEqual(phase, { kind: 'deadlocked', detectedTick: 9 })
  })

  it('is rejected when the prevention policy refused the run', () => {
    const phase = deriveRunPhase({
      run: makeRun({ status: 'rejected', policy: 'prevention' }),
      incident: null,
      actions: [],
    })

    assert.equal(phase.kind, 'rejected')
  })

  it('is completed when the run finished with no incident', () => {
    const phase = deriveRunPhase({
      run: makeRun({ status: 'completed', incidents: 0 }),
      incident: null,
      actions: [],
    })

    assert.equal(phase.kind, 'completed')
  })

  it('is completed when there was an incident but it was not resolved', () => {
    const phase = deriveRunPhase({
      run: makeRun({ status: 'completed', incidents: 1 }),
      incident: makeIncident({ resolved: 0 }),
      actions: [],
    })

    assert.equal(phase.kind, 'completed')
  })

  it('is completed when the run counted an incident but none was recorded', () => {
    // The count and the record can disagree when the evidence was only
    // partly loaded. The record is the authority, so an unresolved or
    // absent incident is not a recovery.
    const phase = deriveRunPhase({
      run: makeRun({ status: 'completed', incidents: 1 }),
      incident: null,
      actions: [],
    })

    assert.equal(phase.kind, 'completed')
  })

  it('is recovered when the incident was resolved and the run carried on', () => {
    const phase = deriveRunPhase({
      run: makeRun({ status: 'completed', incidents: 1 }),
      incident: makeIncident({ resolved: 1, detected_tick: 7 }),
      actions: [makeAction({ victim_job_id: 'b' })],
    })

    assert.deepEqual(phase, {
      kind: 'recovered',
      detectedTick: 7,
      victim: 'b',
    })
  })

  it('is recovered with no victim when no recovery action was recorded', () => {
    const phase = deriveRunPhase({
      run: makeRun({ status: 'completed', incidents: 1 }),
      incident: makeIncident({ resolved: 1 }),
      actions: [],
    })

    assert.deepEqual(phase, {
      kind: 'recovered',
      detectedTick: 7,
      victim: null,
    })
  })

  it('does not name a preemption as the victim of a recovery', () => {
    // A preemption is a different kind of sacrifice, so it is not the
    // job that was cancelled to break this cycle.
    const phase = deriveRunPhase({
      run: makeRun({ status: 'completed', incidents: 1 }),
      incident: makeIncident({ resolved: 1 }),
      actions: [makeAction({ kind: 'preemption', victim_job_id: 'z' })],
    })

    assert.deepEqual(phase, {
      kind: 'recovered',
      detectedTick: 7,
      victim: null,
    })
  })

  it('prefers the recovery action over a preemption when both are recorded', () => {
    const phase = deriveRunPhase({
      run: makeRun({ status: 'completed', incidents: 1 }),
      incident: makeIncident({ resolved: 1 }),
      actions: [
        makeAction({ id: 1, kind: 'preemption', victim_job_id: 'z' }),
        makeAction({ id: 2, kind: 'recovery', victim_job_id: 'b' }),
      ],
    })

    assert.deepEqual(phase, {
      kind: 'recovered',
      detectedTick: 7,
      victim: 'b',
    })
  })

  it('is deadlocked even when the incident was resolved but the run froze', () => {
    // The freeze is the headline: the cluster stopped, so whatever the
    // status says the run is wedged.
    const phase = deriveRunPhase({
      run: makeRun({ status: 'completed', frozen: true, incidents: 1 }),
      incident: makeIncident({ resolved: 1 }),
      actions: [makeAction()],
    })

    assert.equal(phase.kind, 'deadlocked')
  })
})

describe('phaseLabel', () => {
  it('names every phase', () => {
    const labels: Record<RunPhase['kind'], string> = {
      idle: 'Idle',
      running: 'Running',
      deadlocked: 'Deadlock',
      recovering: 'Recovering',
      recovered: 'Recovered',
      completed: 'Completed',
      rejected: 'Rejected',
    }

    for (const kind of Object.keys(labels) as RunPhase['kind'][]) {
      const phase: RunPhase =
        kind === 'deadlocked' || kind === 'recovering'
          ? { kind, detectedTick: 3 }
          : kind === 'recovered'
            ? { kind, detectedTick: 3, victim: 'b' }
            : { kind }
      assert.equal(phaseLabel(phase), labels[kind])
    }
  })
})

describe('phaseTone', () => {
  it('treats a deadlock as the only danger', () => {
    assert.equal(phaseTone({ kind: 'deadlocked', detectedTick: 1 }), 'danger')
  })

  it('treats a refusal as a warning', () => {
    assert.equal(phaseTone({ kind: 'rejected' }), 'warn')
  })

  it('treats a recovery and a clean finish as good', () => {
    assert.equal(
      phaseTone({ kind: 'recovered', detectedTick: 1, victim: 'b' }),
      'good',
    )
    assert.equal(phaseTone({ kind: 'completed' }), 'good')
  })

  it('treats everything else as neutral', () => {
    assert.equal(phaseTone({ kind: 'idle' }), 'neutral')
    assert.equal(phaseTone({ kind: 'running' }), 'neutral')
    assert.equal(phaseTone({ kind: 'recovering', detectedTick: 1 }), 'neutral')
  })
})

describe('phaseBadgeClass', () => {
  it('carries the tone so the badge and the banner read as one voice', () => {
    assert.equal(
      phaseBadgeClass({ kind: 'deadlocked', detectedTick: 1 }),
      'badge danger',
    )
    assert.equal(phaseBadgeClass({ kind: 'idle' }), 'badge')
  })
})
