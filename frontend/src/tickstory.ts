/**
 * A plain-English account of what happened on one tick.
 *
 * The engine records a sentence for every instruction it executes, and the
 * parser in `events.ts` already breaks those sentences into their parts.
 * What was missing was the sentence itself: the parts were rendered as
 * separate columns, so a row read "Replica EU · RELEASE · WAL segment 1"
 * and the part that carried the meaning — the outcome — was dropped.
 *
 * This module puts the parts back together into an ordered account, so a
 * tick can be read as a sentence rather than decoded from a grid:
 *
 *   "Replica EU released WAL segment 1 — lock freed"
 *
 * The order is by consequence rather than by emission order. The engine
 * emits events as they happen, but the block is the one the reader came
 * for, so it comes first. A cycle detection outranks everything.
 *
 * The function is pure and has no React dependency, so every rule below is
 * unit-testable without a browser.
 */

import { parseEvent } from './events.ts'
import type { EventRole } from './tokens.ts'
import type { TickSnapshot } from './types.ts'

/** One thing that happened, in words. */
export interface TickEventLine {
  /** The actor — a job name, or "Cluster" for a cluster-wide event. */
  actor: string
  /** What it did, in words: "acquired", "was blocked on", "released". */
  action: string
  /** The lock it acted on, when there was one. */
  resource: string | null
  /** The consequence, in words. */
  outcome: string
  /** The semantic role, for colouring. */
  role: EventRole
}

/** The account of a tick. */
export interface TickStory {
  /** One sentence summarising the tick. */
  headline: string
  /** The ordered account of what happened. */
  lines: TickEventLine[]
  /**
   * What the tick meant for the cluster.
   *
   * This is only present when the lines do not already say it. A block
   * names its own consequence; a tick where three jobs finished does not,
   * so the effect on the cluster is stated from the snapshot's own counts.
   */
  consequence: string | null
}

/**
 * How much each kind of event matters.
 *
 * A lower number comes first. The order is what makes the account read
 * from the most consequential thing to the least, rather than in the
 * order the scheduler happened to emit them.
 */
const ROLE_WEIGHT: Record<EventRole, number> = {
  // A cycle is the whole story, so it leads.
  block: 0,
  refuse: 0,
  preempt: 0,
  recover: 1,
  acquire: 2,
  release: 3,
  done: 4,
  neutral: 5,
}

/**
 * The action wording, in a form that reads in a sentence.
 *
 * The parser's action is a label for a column ("Acquire", "Blocked"); the
 * wording here is the verb that fits into "Replica EU <action>".
 */
const ACTION_WORDING: Record<string, string> = {
  Acquire: 'acquired',
  Release: 'released',
  Blocked: 'was blocked on',
  Refused: 'was refused',
  Preempted: 'preempted',
  Cancelled: 'was cancelled',
  Finished: 'finished',
  Deadlock: 'detected a deadlock',
  Frozen: 'froze the cluster',
  Step: 'ran a step',
  Event: 'recorded an event',
}

/**
 * The wording for one action, falling back to the label itself.
 */
function actionWord(action: string): string {
  return ACTION_WORDING[action] ?? action.toLowerCase()
}

/**
 * The name of the actor, or null when the sentence named nobody.
 *
 * A compute or stage step records only its label, so there is no job to
 * name. Saying "— ran a step —" would be worse than saying nothing, so
 * those events are treated as having no actor at all.
 */
function actorName(event: ReturnType<typeof parseEvent>): string | null {
  if (!event.jobName || event.jobName === '—') return null
  return event.jobName
}

/**
 * Build one line from a parsed event.
 *
 * The outcome is the parser's `result` — the part that used to be parsed
 * and then discarded — so the line carries the meaning of the event
 * rather than only its shape.
 */
export function toLine(
  event: ReturnType<typeof parseEvent>,
): TickEventLine {
  return {
    actor: actorName(event) ?? event.jobName,
    action: actionWord(event.action),
    resource: event.resource,
    outcome: event.result,
    role: event.role,
  }
}

/**
 * Read one line as a sentence.
 *
 * This is the form the overlay and the run scope show, because a reader
 * wants "Replica EU released WAL segment 1 — lock freed", not four
 * disconnected columns.
 */
export function lineSentence(line: TickEventLine): string {
  const parts: string[] = []
  const actor = line.actor && line.actor !== '—' ? line.actor : null

  if (actor === 'Cluster') {
    // A cluster-wide event reads better as a statement about the cluster.
    parts.push(line.action)
  } else if (actor) {
    parts.push(`${actor} ${line.action}`)
  } else {
    /*
     * An event that named nobody — a compute or stage step — carries only
     * its label. There is no actor to name, so the label is the sentence
     * rather than a fragment wrapped around it.
     */
    return line.outcome
  }

  if (line.resource) parts.push(line.resource)

  let sentence = parts.join(' ')

  if (line.outcome && line.outcome !== sentence) {
    // The outcome explains the action, so it is set off with a dash.
    sentence = `${sentence} — ${line.outcome}`
  }

  return sentence
}

/**
 * Count the jobs in each state on this tick.
 *
 * The counts come from the snapshot rather than from the events, so the
 * consequence describes the cluster as it actually is at this tick.
 */
function stateCounts(snapshot: TickSnapshot) {
  let running = 0
  let blocked = 0
  let done = 0
  let cancelled = 0

  for (const job of snapshot.jobs) {
    if (job.state === 'RUNNING') running += 1
    else if (job.state === 'BLOCKED') blocked += 1
    else if (job.state === 'DONE') done += 1
    else if (job.state === 'CANCELLED') cancelled += 1
  }

  return { running, blocked, done, cancelled }
}

/**
 * What the tick meant for the cluster.
 *
 * Only stated when the lines do not already carry it. A tick where the
 * interesting event is a block says so in the block's own outcome, so a
 * consequence on top of it would repeat the same fact.
 */
function clusterConsequence(
  snapshot: TickSnapshot,
  lines: TickEventLine[],
): string | null {
  // A block or a refusal already explains itself, so the cluster state is
  // not restated underneath it.
  const explainsItself = lines.some(
    (line) => line.role === 'block' || line.role === 'refuse',
  )
  if (explainsItself) return null

  const counts = stateCounts(snapshot)

  if (counts.blocked > 0) {
    return `The cluster now has ${counts.blocked} blocked ${
      counts.blocked === 1 ? 'job' : 'jobs'
    } and ${counts.running} running.`
  }

  if (counts.running === 0 && counts.done === snapshot.jobs.length) {
    return `Every job finished. The cluster completed ${counts.done} ${
      counts.done === 1 ? 'job' : 'jobs'
    } with no deadlock.`
  }

  if (counts.done > 0) {
    return `${counts.done} of ${snapshot.jobs.length} jobs have finished, and ${
      counts.running
    } ${
      counts.running === 1 ? 'is' : 'are'
    } still running.`
  }

  if (counts.running > 0) {
    return `${counts.running} ${
      counts.running === 1 ? 'job is' : 'jobs are'
    } still working.`
  }

  return null
}

/**
 * The one sentence that sums the tick up.
 *
 * It is the most consequential line on the tick, said plainly. When the
 * tick had nothing worth saying, it falls back to the cluster state.
 */
function storyHeadline(
  snapshot: TickSnapshot,
  lines: TickEventLine[],
): string {
  if (lines.length === 0) {
    const counts = stateCounts(snapshot)
    if (counts.running > 0) {
      return 'The cluster is working; nothing notable happened on this tick.'
    }
    if (counts.blocked > 0) {
      return 'Nothing new happened, but jobs are still blocked.'
    }
    return 'Nothing happened on this tick.'
  }

  return lineSentence(lines[0])
}

/**
 * Tell the story of one tick.
 *
 * @param snapshot      The tick being described.
 * @param jobNames      Display names for the job ids.
 * @param resourceNames Display names for the resource ids.
 */
export function tellTickStory(
  snapshot: TickSnapshot,
  jobNames: Record<string, string> = {},
  resourceNames: Record<string, string> = {},
): TickStory {
  const parsed = snapshot.events.map((raw) =>
    parseEvent(raw, snapshot.tick, jobNames, resourceNames),
  )

  /*
   * The order is by consequence, and the sort is stable, so events of the
   * same kind keep the order the engine emitted them in.
   */
  const ordered = [...parsed].sort(
    (a, b) => ROLE_WEIGHT[a.role] - ROLE_WEIGHT[b.role],
  )

  const lines = ordered.map(toLine)

  return {
    headline: storyHeadline(snapshot, lines),
    lines,
    consequence: clusterConsequence(snapshot, lines),
  }
}
