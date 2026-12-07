/**
 * The state history of one job across a run.
 *
 * The node inspector has to answer "how did this job get to where it is",
 * and the snapshot stream is the only record of that. The engine records
 * one snapshot per tick, and each snapshot carries the state of every job
 * at that tick, so the history is derivable by walking the stream.
 *
 * Only the ticks where the state actually **changed** are kept. A job that
 * sat RUNNING for eight ticks has one transition, not eight: the list is a
 * story of what happened, and a row that repeats the previous one says
 * nothing.
 *
 * This module is pure and has no React dependency, so the rules can be
 * unit-tested without a browser.
 */

import type { TickSnapshot } from './types.ts'

/** One state change. */
export interface StateTransition {
  /** The tick the job changed state on. */
  tick: number
  /** The state it changed to. */
  state: string
}

/**
 * The state changes of one job, in tick order.
 *
 * @param snapshots The run's frames, oldest first.
 * @param jobId     The job to trace.
 */
export function stateHistory(
  snapshots: TickSnapshot[],
  jobId: string,
): StateTransition[] {
  const transitions: StateTransition[] = []
  let previous: string | null = null

  for (const snapshot of snapshots) {
    const job = snapshot.jobs.find((item) => item.job_id === jobId)
    if (!job) continue

    /*
     * The first sighting is a transition too.
     *
     * A job that starts the run RUNNING has not "changed" state, but the
     * reader still needs to see where it was when the run began, so the
     * first state is recorded as the opening line of the history.
     */
    if (job.state !== previous) {
      transitions.push({ tick: snapshot.tick, state: job.state })
      previous = job.state
    }
  }

  return transitions
}

/**
 * The word for a job state, as the inspector shows it.
 *
 * It matches the word written on the node card, so the map and the
 * inspector say the same thing about the same job.
 */
export function stateWord(state: string): string {
  switch (state) {
    case 'RUNNING':
      return 'running'
    case 'BLOCKED':
      return 'blocked'
    case 'DONE':
      return 'finished'
    case 'CANCELLED':
      return 'cancelled'
    default:
      return 'ready'
  }
}
