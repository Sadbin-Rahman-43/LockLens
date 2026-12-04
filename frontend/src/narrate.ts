/**
 * Plain-English narration of a simulation tick.
 *
 * The visualization shows the topology; this says what it means in one short
 * line plus a supporting sentence. A viewer should be able to read it in a
 * second and know who is stuck, on what, and who is holding it — without
 * decoding the diagram first.
 *
 * The narration is policy-aware. That matters because the four policies end
 * in genuinely different ways, and each deserves its own explanation:
 *
 *   - a deadlock, where the cycle is named
 *   - a prevention refusal, where the ordering rule is named
 *   - a preemption, where the priority is named
 *   - a recovery, where the victim and the cost are named
 *   - a clean finish, where the absence of a cycle is the point
 *
 * The function is pure and has no React dependency, so every rule below is
 * unit-testable without a browser.
 */

import {
  findCycleFrameInSnapshot,
  normaliseCycle,
  type CycleFrame,
} from './layout.ts'
import type { Policy, TickSnapshot } from './types.ts'

export type NarrationKind =
  | 'deadlock'
  | 'deadlock-recovered'
  | 'blocked'
  | 'refused'
  | 'preempted'
  | 'recovered'
  | 'running'
  | 'progress'
  | 'idle'
  | 'done'

/**
 * A known incident, described to the narrator.
 *
 * Under detect-and-recover the engine breaks the cycle in the same tick it
 * detects it: the victim is cancelled and the wait edges are cleared
 * before the frame is recorded. So the detection-tick snapshot no longer
 * contains the loop, and the deadlock itself was never narrated — the
 * viewer was told a job had been cancelled and never heard that a
 * deadlock had happened at all.
 *
 * The caller knows the cycle from the recorded incident, so it is passed
 * in here and the deadlock can be narrated at the tick it was detected.
 */
export interface IncidentContext {
  /** The cycle the engine recorded, as the job ids it named. */
  cycle: string[]
  /** The tick the deadlock was detected on. */
  detectedTick: number
  /** The job that was sacrificed to break the cycle. */
  victim?: string | null
}

export interface Narration {
  kind: NarrationKind
  /** One short line, suitable for a headline. */
  headline: string
  /** The full explanation, for the detail panel. */
  detail: string
  /** A short label for the state chip, e.g. "Deadlock". */
  label: string
  /** The semantic tone the workspace should adopt. */
  tone: 'danger' | 'warn' | 'good' | 'neutral'
  /**
   * The wait relationships, as ordered steps.
   *
   * The `detail` string explains the situation in a sentence, but a
   * sentence has to be re-read to be understood. These steps are the same
   * information arranged so the eye can follow it: who wants what, and from
   * whom. The workspace renders them as a chain, which is also how the
   * edges in the graph are drawn, so the words and the picture say the same
   * thing in the same order.
   */
  chain: ChainStep[]
}

/** One link in the wait chain. */
export interface ChainStep {
  /** The job that wants the resource. */
  requester: string
  /** The resource being waited for. */
  resource: string
  /** The job holding the resource, when somebody holds it. */
  holder: string | null
  /** True when this link is part of the deadlock cycle. */
  cyclic: boolean
}

/** Compact a resource display name so it reads naturally in a sentence. */
function resourceLabel(name: string): string {
  const cleaned = name.replace(/^(WAL|Log)\s+/i, '').trim()
  return cleaned || name
}

/**
 * Build the chain of waits shown beside the headline.
 *
 * The chain is derived from the wait edges themselves rather than from the
 * prose, so it always matches what the graph is drawing. Cycle edges come
 * first, because they are the ones that explain the tick; the rest follow.
 */
function buildChain(
  snapshot: TickSnapshot,
  cycle: CycleFrame,
): ChainStep[] {
  const cycleEdges = new Set(
    cycle.edges.map(([from, to]) => `${from}>${to}`),
  )

  const ordered = [...snapshot.wait_edges].sort((a, b) => {
    const aCyclic = cycleEdges.has(`${a.requester}>${a.holder}`) ? 0 : 1
    const bCyclic = cycleEdges.has(`${b.requester}>${b.holder}`) ? 0 : 1
    return aCyclic - bCyclic
  })

  return ordered.map((edge) => ({
    requester: edge.requester,
    resource: edge.resource_id,
    holder: edge.holder,
    cyclic: cycleEdges.has(`${edge.requester}>${edge.holder}`),
  }))
}

function detectIncidentNarration(
  snapshot: TickSnapshot,
  incident: IncidentContext | null,
  nameOf: (jobId: string) => string,
): Narration | null {
  if (!incident) return null
  if (incident.detectedTick !== snapshot.tick) return null

  // The engine records the cycle as a closed chain, repeating the first job
  // at the end. The repeat is dropped so no job is named twice.
  const cycle = normaliseCycle(incident.cycle.filter((jobId) => jobId.length > 0))
  if (cycle.length < 2) return null

  const names = cycle.map((jobId) => nameOf(jobId))
  const victim = incident.victim ? nameOf(incident.victim) : null

  return {
    kind: 'deadlock-recovered',
    label: 'Recovered',
    tone: 'good',
    headline: `Deadlock detected — ${names.length} jobs stuck in a loop`,
    detail: victim
      ? `${names.join(', ')} formed a cycle of waits. It was broken by cancelling ${victim}, and the run carried on.`
      : `${names.join(', ')} formed a cycle of waits. It was broken and the run carried on.`,
    chain: [],
  }
}

/**
 * Describe the current tick.
 *
 * The headline is short enough to read at a glance; the detail carries the
 * full chain for anyone who wants it.
 */
export function narrate(
  snapshot: TickSnapshot,
  resourceNames: Record<string, string> = {},
  jobNames: Record<string, string> = {},
  incident: IncidentContext | null = null,
): Narration {
  const nameOf = (jobId: string) => jobNames[jobId] ?? jobId
  const resourceOf = (resourceId: string) =>
    resourceLabel(resourceNames[resourceId] ?? resourceId)

  const cycle = findCycleFrameInSnapshot(snapshot)
  const chain = buildChain(snapshot, cycle)
  if (cycle.jobs.length > 1) {
    const names = cycle.jobs.map((jobId) => nameOf(jobId))
    const parts = cycle.edges.map(([from, to, resourceId]) => {
      return `${nameOf(from)} wants ${resourceOf(resourceId)} from ${nameOf(to)}`
    })
    return {
      kind: 'deadlock',
      label: 'Deadlock',
      tone: 'danger',
      headline: `Deadlock — ${names.length} jobs stuck in a loop`,
      detail: `${parts.join(', then ')}. Nobody can proceed.`,
      chain,
    }
  }

  /*
   * The deadlock that was detected on this tick.
   *
   * The engine recovers in the same step it detects, so by the time the
   * frame was recorded the loop was already broken and the snapshot above
   * holds no cycle. The recorded incident is the only place the deadlock
   * still exists, so it is narrated here rather than being lost.
   */
  const detected = detectIncidentNarration(
    snapshot,
    incident,
    nameOf,
  )
  if (detected) return detected

  // A refused job is the prevention policy at work: the acquire broke the
  // global ordering, so the engine refused it and the job was dropped.
  const refused = snapshot.jobs.filter((job) => job.state === 'CANCELLED')
  if (refused.length > 0 && snapshot.policy === 'prevention') {
    const names = refused.map((job) => nameOf(job.job_id)).join(' and ')
    return {
      kind: 'refused',
      label: 'Refused',
      tone: 'warn',
      headline: `${names} refused the lock`,
      detail:
        'The acquire broke the global resource order, so it was refused and no cycle could form.',
      chain,
    }
  }

  const blocked = snapshot.jobs.filter(
    (job) => job.state === 'BLOCKED' && job.waiting_for,
  )
  if (blocked.length > 0) {
    const first = blocked[0]
    const resourceId = first.waiting_for as string
    const holder = snapshot.ownership[resourceId] ?? null
    const detail = blocked
      .map((job) => {
        const id = job.waiting_for as string
        const owner = snapshot.ownership[id] ?? null
        return owner
          ? `${nameOf(job.job_id)} wants ${resourceOf(id)} from ${nameOf(owner)}`
          : `${nameOf(job.job_id)} wants ${resourceOf(id)}`
      })
      .join(', then ')

    return {
      kind: 'blocked',
      label: 'Blocked',
      tone: 'warn',
      headline: holder
        ? `${nameOf(first.job_id)} is blocked on ${resourceOf(resourceId)}`
        : `${nameOf(first.job_id)} is blocked`,
      detail: `${detail}.`,
      chain,
    }
  }

  if (refused.length > 0) {
    const names = refused.map((job) => nameOf(job.job_id)).join(' and ')
    // The policy tells us why the job went away, which is the difference
    // between "refused by the ordering rule" and "sacrificed to break a
    // cycle" — two very different outcomes.
    if (snapshot.policy === 'preemption') {
      return {
        kind: 'preempted',
        label: 'Preempted',
        tone: 'warn',
        headline: `${names} preempted`,
        detail:
          'A higher-priority job needed the resource it held, so it was sacrificed.',
        chain,
      }
    }
    if (snapshot.policy === 'detect_recover') {
      return {
        kind: 'recovered',
        label: 'Recovered',
        tone: 'good',
        headline: `${names} cancelled to break the deadlock`,
        detail:
          'The job was rolled back to break the deadlock so the rest of the cluster could continue.',
        chain,
      }
    }
    return {
      kind: 'recovered',
      label: 'Cancelled',
      tone: 'warn',
      headline: `${names} cancelled`,
      detail: 'The job was rolled back so the rest of the cluster could continue.',
      chain,
    }
  }

  const running = snapshot.jobs.filter((job) => job.state === 'RUNNING')
  if (running.length > 0) {
    const first = running[0]
    return {
      kind: 'running',
      label: 'Running',
      tone: 'neutral',
      headline: `${nameOf(first.job_id)} is working`,
      detail: running
        .map(
          (job) =>
            `${nameOf(job.job_id)} is at step ${job.step_index + 1}`,
        )
        .join(', '),
      chain,
    }
  }

  const done = snapshot.jobs.filter((job) => job.state === 'DONE')
  if (done.length === snapshot.jobs.length && done.length > 0) {
    return {
      kind: 'done',
      label: 'Completed',
      tone: 'good',
      headline: 'All jobs finished',
      detail: `The cluster completed ${done.length} jobs with no deadlock.`,
      chain,
    }
  }

  if (done.length > 0) {
    return {
      kind: 'progress',
      label: 'Progress',
      tone: 'good',
      headline: `${done.length} of ${snapshot.jobs.length} done`,
      detail: `${done
        .map((job) => nameOf(job.job_id))
        .join(', ')} have finished.`,
      chain,
    }
  }

  const ready = snapshot.jobs.filter((job) => job.state === 'READY')
  if (ready.length > 0) {
    const first = ready[0]
    return {
      kind: 'progress',
      label: 'Progress',
      tone: 'neutral',
      headline: `${nameOf(first.job_id)} is starting`,
      detail: `${ready.length} ${ready.length === 1 ? 'job is' : 'jobs are'} ready to run.`,
      chain,
    }
  }

  return {
    kind: 'idle',
    label: 'Idle',
    tone: 'neutral',
    headline: 'Waiting for a free slot',
    detail: 'No job can be scheduled right now.',
    chain,
  }
}

/**
 * The headline for a policy, used in the configuration panel.
 *
 * Each policy answers a different question, so each gets a distinct name
 * rather than all four being labelled "Policy A".
 */
export const POLICY_HEADLINES: Record<Policy, string> = {
  unrestricted: 'Reproduce the deadlock',
  prevention: 'Refuse the out-of-order acquire',
  preemption: 'Let priority settle the conflict',
  detect_recover: 'Detect the cycle and recover',
}
