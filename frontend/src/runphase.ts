/**
 * The one authoritative phase of a run.
 *
 * The workspace shows a run's outcome in several places: the badge in the
 * map toolbar, the banner above the field, the verdict in the inspector.
 * Those used to be derived separately, so a run that had deadlocked could
 * still be described as "completed" in one of them. This module is the
 * single place the phase is decided, and everything else reads from it.
 *
 * The derivation is deliberately made from the facts the engine already
 * reports — the status, the freeze flag, the incident count and whether the
 * incident was resolved — rather than from a new persisted status. The
 * engine's `status` column is persisted, so adding a value to it would
 * mean a migration for a fact that is already derivable.
 *
 * It is a pure module with no React dependency, so the rules below are
 * unit-testable without a browser.
 */

import type { Incident, RecoveryAction, RunResponse } from './types.ts'

export type RunPhase =
  | { kind: 'idle' }
  | { kind: 'running' }
  | { kind: 'deadlocked'; detectedTick: number }
  | { kind: 'recovering'; detectedTick: number }
  | { kind: 'recovered'; detectedTick: number; victim: string | null }
  | { kind: 'completed' }
  | { kind: 'rejected' }

/** The facts the phase is derived from. */
export interface RunPhaseInput {
  /** The run itself, when one has been loaded. */
  run: RunResponse | null
  /** The incident the engine recorded, when there was one. */
  incident: Incident | null
  /** The recovery actions the engine took. */
  actions: RecoveryAction[]
}

/**
 * The tick the deadlock was detected on.
 *
 * The incident is the authority. When there is no incident the freeze still
 * happened, but the engine did not say when, so tick zero stands for
 * "unknown" rather than inventing a number.
 */
function detectionTick(incident: Incident | null): number {
  return incident?.detected_tick ?? 0
}

/**
 * The job that was sacrificed to break the cycle.
 *
 * The recovery action names the victim; the preemption action names a
 * different kind of sacrifice, so only a recovery counts here.
 */
function recoveryVictim(actions: RecoveryAction[]): string | null {
  const recovery = actions.find((action) => action.kind === 'recovery')
  return recovery?.victim_job_id ?? null
}

/**
 * Decide the phase of the run.
 *
 * The order of the rules matters. A frozen run is wedged, and that is the
 * headline whatever the last tick happened to contain: the cluster stopped
 * moving, so the events on the final tick are not the story.
 */
export function deriveRunPhase({
  run,
  incident,
  actions,
}: RunPhaseInput): RunPhase {
  if (!run) return { kind: 'idle' }

  // The cluster is wedged. Nothing else about the run matters as much.
  if (run.frozen) {
    return { kind: 'deadlocked', detectedTick: detectionTick(incident) }
  }

  if (run.status === 'rejected') {
    return { kind: 'rejected' }
  }

  if (run.status === 'completed') {
    // An incident that was resolved means the cycle was detected and
    // broken, and the run carried on to the end.
    if (run.incidents > 0 && incident?.resolved) {
      return {
        kind: 'recovered',
        detectedTick: detectionTick(incident),
        victim: recoveryVictim(actions),
      }
    }
    return { kind: 'completed' }
  }

  // A run that is loaded but has no terminal status yet is still running.
  return { kind: 'running' }
}

/**
 * The short label for a phase.
 *
 * The badge and the banner read the same word, so the two can never
 * disagree about what the run is doing.
 */
export function phaseLabel(phase: RunPhase): string {
  switch (phase.kind) {
    case 'idle':
      return 'Idle'
    case 'running':
      return 'Running'
    case 'deadlocked':
      return 'Deadlock'
    case 'recovering':
      return 'Recovering'
    case 'recovered':
      return 'Recovered'
    case 'completed':
      return 'Completed'
    case 'rejected':
      return 'Rejected'
  }
}

/**
 * The semantic tone for a phase.
 *
 * A deadlock is the only outright bad outcome, so it is the only danger.
 * A refusal is a warning, a recovery and a clean finish are both good, and
 * everything else is neutral.
 */
export function phaseTone(
  phase: RunPhase,
): 'danger' | 'warn' | 'good' | 'neutral' {
  switch (phase.kind) {
    case 'deadlocked':
      return 'danger'
    case 'rejected':
      return 'warn'
    case 'recovered':
    case 'completed':
      return 'good'
    case 'idle':
    case 'running':
    case 'recovering':
      return 'neutral'
  }
}

/**
 * The badge class for a phase.
 *
 * The map toolbar's badge is styled by the same tone vocabulary the banner
 * uses, so the two read as one voice.
 */
export function phaseBadgeClass(phase: RunPhase): string {
  const tone = phaseTone(phase)
  return tone === 'neutral' ? 'badge' : `badge ${tone}`
}
