/** Shared visual helpers for the LockLens GUI. */

// The extension is explicit so the file resolves under Node's ESM loader as
// well as Vite: the unit tests import this module directly.
import { JOB_COLORS, STATE_COLORS, jobColor } from './tokens.ts'

export { JOB_COLORS, STATE_COLORS, jobColor }

export const POLICY_LABELS: Record<string, string> = {
  unrestricted: 'Unrestricted',
  prevention: 'Prevention (global ordering)',
  detect_recover: 'Detection + recovery',
  preemption: 'Priority preemption',
}

/**
 * Short policy names for tight spaces — table cells, chips, axis labels.
 */
export const POLICY_SHORT: Record<string, string> = {
  unrestricted: 'Unrestricted',
  prevention: 'Prevention',
  detect_recover: 'Detect + Recover',
  preemption: 'Preemption',
}

/** One-line explanation of what each policy does, shown under the picker. */
export const POLICY_HINTS: Record<string, string> = {
  unrestricted:
    'No constraint. The cluster deadlocks and the run freezes.',
  prevention:
    'Global resource ordering. The offending acquire is refused, so no cycle forms.',
  detect_recover:
    'DFS cycle detection, then the minimum-cost victim is cancelled and rolled back.',
  preemption:
    'A higher-priority job takes the resource from a lower-priority holder. Deadlock still forms when priorities are equal.',
}

/**
 * A short label for a resource kind, used on the resource chip in the
 * topology so the viewer can tell a disk from a log segment.
 */
export const RESOURCE_KIND_LABELS: Record<string, string> = {
  disk: 'disk',
  log_segment: 'log',
  replication_lock: 'lock',
}

export function formatBytes(bytes: number): string {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1,
  )
  const value = bytes / Math.pow(1024, exponent)
  return `${value.toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`
}

export function policyShortName(policy: string): string {
  return POLICY_SHORT[policy] ?? policy
}

/** Parse a JSON-encoded list column from the API. */
export function parseList(value: string | null | undefined): string[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/**
 * Replace raw ids in an engine message with their display names.
 *
 * The engine writes reasons like "preempted by replica-eu: priority 3 > 2",
 * which is precise but reads like a log line. This turns the ids into
 * names without changing the meaning.
 */
export function humanise(
  text: string,
  jobNames: Record<string, string>,
  resourceNames: Record<string, string> = {},
): string {
  let result = text
  const mappings = { ...resourceNames, ...jobNames }
  for (const [id, name] of Object.entries(mappings)) {
    if (id === name) continue
    result = result.replace(new RegExp(`\\b${id}\\b`, 'g'), name)
  }
  return result
}

/**
 * Collapse a shared prefix across a list of resource names.
 *
 * "WAL segment 1, WAL segment 3, WAL segment 2" becomes
 * "WAL segments 1, 3, 2" so a list of contested resources reads as one
 * group rather than a repeated phrase.
 */
export function collapseSharedPrefix(names: string[]): string {
  if (names.length < 2) return names.join(', ')

  // Longest shared word-prefix, e.g. "WAL segment " for three WAL segments.
  let prefix = names[0].split(' ')
  for (const name of names.slice(1)) {
    const words = name.split(' ')
    const next: string[] = []
    for (let i = 0; i < Math.min(prefix.length, words.length); i += 1) {
      if (prefix[i].toLowerCase() !== words[i].toLowerCase()) break
      next.push(prefix[i])
    }
    prefix = next
  }

  // Only collapse when the remainder still identifies each resource.
  if (
    prefix.length === 0 ||
    prefix.length >= names[0].split(' ').length
  ) {
    return names.join(', ')
  }

  const tails = names.map((name) =>
    name.split(' ').slice(prefix.length).join(' '),
  )
  const plural = `${prefix[prefix.length - 1]}s`.replace(/ies$/, 'y')
  const grouped = `${prefix.slice(0, -1).join(' ')} ${plural}`.trim()
  return `${grouped}: ${tails.join(', ')}`
}

/**
 * The human label for a job state, used in badges and legends.
 */
export const STATE_LABELS: Record<string, string> = {
  READY: 'Ready',
  RUNNING: 'Running',
  BLOCKED: 'Blocked',
  DONE: 'Done',
  CANCELLED: 'Cancelled',
}

/**
 * The semantic tone for a job state, used to pick a badge modifier.
 *
 * Blue is reserved for "running" and "selected", so the running state
 * shares the accent rather than inventing a fifth hue.
 */
export function stateTone(state: string): string {
  switch (state) {
    case 'BLOCKED':
      return 'warn'
    case 'CANCELLED':
      return 'bad'
    case 'DONE':
      return 'good'
    case 'RUNNING':
      return 'info'
    default:
      return 'muted'
  }
}

/**
 * The role a job plays, described in the workload explorer.
 */
export const ROLE_LABELS: Record<string, string> = {
  replica: 'Replica',
  compactor: 'Compactor',
  backup: 'Backup',
  monitor: 'Monitor',
}

/**
 * The label for an instruction kind, used in the workload explorer.
 */
export const STEP_LABELS: Record<string, string> = {
  compute: 'Compute',
  acquire: 'Acquire',
  stage: 'Stage',
  release: 'Release',
}
