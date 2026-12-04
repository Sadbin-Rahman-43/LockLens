/**
 * Parsing for the engine's event sentences.
 *
 * The engine writes each event as one plain sentence, for example
 * "replica-eu acquired log-1". The timeline shows those sentences as
 * structured rows — tick, job, action, resource, result — so the parser
 * turns a sentence back into its parts.
 *
 * Parsing is done against the known sentence shapes the engine emits, and
 * anything unrecognised falls through to a single "what happened" row rather
 * than being dropped. The timeline therefore never loses an event.
 *
 * This lives apart from the component so it can be tested without a
 * renderer.
 */

import type { EventRole } from './tokens.ts'

export interface ParsedEvent {
  tick: number
  jobId: string | null
  jobName: string
  action: string
  resource: string | null
  result: string
  role: EventRole
  raw: string
  /**
   * The nodes the event names, by id.
   *
   * A sentence often names more than one party — a block names the waiter,
   * the lock and the holder, and a cycle names every job in the loop — so
   * the ids are collected as the sentence is parsed rather than guessed
   * afterwards. The map uses them to mark what an event was about.
   */
  participants: string[]
}

/**
 * Parse one engine event sentence into its parts.
 *
 * The engine's shapes:
 *   "<job> acquired <resource>"
 *   "<job> released <resource>"
 *   "<job> blocked on <resource> held by <holder>"
 *   "<job> refused <resource>: breaks global resource ordering"
 *   "<job> cancelled; discarded N bytes from M staged artifacts"
 *   "<job> preempted <holder> for <resource>"
 *   "<job> finished"
 *   "wait-for cycle detected: <job> -> <job> -> <job>"
 *   "cluster wedged: <job> -> <job> -> <job>"
 *   "all jobs blocked with no provable cycle"
 *   "<label>" — a compute or stage step, whose text is the label
 */
export function parseEvent(
  raw: string,
  tick: number,
  jobNames: Record<string, string>,
  resourceNames: Record<string, string>,
): ParsedEvent {
  const nameOf = (jobId: string) => jobNames[jobId] ?? jobId
  const resourceOf = (resourceId: string) => resourceNames[resourceId] ?? resourceId

  const base: ParsedEvent = {
    tick,
    jobId: null,
    jobName: '—',
    action: 'Event',
    resource: null,
    result: raw,
    role: 'neutral',
    raw,
    participants: [],
  }

  let match = raw.match(/^(\S+) acquired (\S+)$/)
  if (match) {
    return {
      ...base,
      jobId: match[1],
      jobName: nameOf(match[1]),
      action: 'Acquire',
      resource: resourceOf(match[2]),
      result: 'lock taken',
      role: 'acquire',
      participants: [match[1], match[2]],
    }
  }

  match = raw.match(/^(\S+) released (\S+)$/)
  if (match) {
    return {
      ...base,
      jobId: match[1],
      jobName: nameOf(match[1]),
      action: 'Release',
      resource: resourceOf(match[2]),
      result: 'lock freed',
      role: 'release',
      participants: [match[1], match[2]],
    }
  }

  match = raw.match(/^(\S+) blocked on (\S+) held by (\S+)$/)
  if (match) {
    return {
      ...base,
      jobId: match[1],
      jobName: nameOf(match[1]),
      action: 'Blocked',
      resource: resourceOf(match[2]),
      result: `held by ${nameOf(match[3])}`,
      role: 'block',
      // A block names three parties: the waiter, the lock and the holder.
      participants: [match[1], match[2], match[3]],
    }
  }

  match = raw.match(/^(\S+) refused (\S+):\s*(.+)$/)
  if (match) {
    return {
      ...base,
      jobId: match[1],
      jobName: nameOf(match[1]),
      action: 'Refused',
      resource: resourceOf(match[2]),
      result: match[3],
      role: 'refuse',
      participants: [match[1], match[2]],
    }
  }

  match = raw.match(/^(\S+) preempted (\S+) for (\S+)$/)
  if (match) {
    return {
      ...base,
      jobId: match[1],
      jobName: nameOf(match[1]),
      action: 'Preempted',
      resource: resourceOf(match[3]),
      result: `${nameOf(match[2])} was sacrificed`,
      role: 'preempt',
      // A preemption names the winner, the victim and the lock.
      participants: [match[1], match[2], match[3]],
    }
  }

  match = raw.match(/^(\S+) cancelled;\s*(.+)$/)
  if (match) {
    return {
      ...base,
      jobId: match[1],
      jobName: nameOf(match[1]),
      action: 'Cancelled',
      resource: null,
      result: match[2],
      role: 'recover',
      participants: [match[1]],
    }
  }

  match = raw.match(/^(\S+) finished$/)
  if (match) {
    return {
      ...base,
      jobId: match[1],
      jobName: nameOf(match[1]),
      action: 'Finished',
      resource: null,
      result: 'job complete',
      role: 'done',
      participants: [match[1]],
    }
  }

  /*
   * Cluster-level events. These describe what happened to the cluster as a
   * whole rather than to one job, so they carry no job or resource. The
   * cycle is written out as a chain of job ids, which is shown as the
   * result so the reader sees which jobs were involved.
   */
  match = raw.match(/^wait-for cycle detected:\s*(.+)$/)
  if (match) {
    return {
      ...base,
      jobName: 'Cluster',
      action: 'Deadlock',
      resource: null,
      result: match[1]
        .split('->')
        .map((id) => nameOf(id.trim()))
        .join(' -> '),
      role: 'refuse',
      // The chain names every job in the loop, so selecting this event
      // lights the whole cycle up.
      participants: match[1]
        .split('->')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    }
  }

  match = raw.match(/^cluster wedged:\s*(.+)$/)
  if (match) {
    return {
      ...base,
      jobName: 'Cluster',
      action: 'Frozen',
      resource: null,
      result: match[1]
        .split('->')
        .map((id) => nameOf(id.trim()))
        .join(' -> '),
      role: 'refuse',
      participants: match[1]
        .split('->')
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    }
  }

  match = raw.match(/^all jobs blocked with no provable cycle$/)
  if (match) {
    return {
      ...base,
      jobName: 'Cluster',
      action: 'Frozen',
      resource: null,
      result: 'every job is blocked, but no cycle can be proven',
      role: 'block',
    }
  }

  // A compute or stage step: the engine records the label as the detail.
  // The job is unknown from the sentence alone, so it is left blank rather
  // than guessed.
  return {
    ...base,
    action: 'Step',
    result: raw,
    role: 'neutral',
  }
}
