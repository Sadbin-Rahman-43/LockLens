/**
 * Semantic tokens shared by the CSS layer and the SVG visualizations.
 *
 * The palette carries exactly one meaning per hue:
 *
 *   blue   = interactive / selected / currently running
 *   red    = a real conflict, a deadlock, a frozen job
 *   amber  = blocked, refused, preempted, or rolled back
 *   green  = healthy, completed, recovered
 *   slate  = neutral or inactive
 *
 * The CSS custom properties in `console.css` are the source of truth for the
 * application chrome. This module mirrors them for the SVG visualizations,
 * which cannot read a custom property out of the stylesheet when they are
 * painted by the geometry code, so the values are repeated here.
 *
 * Keeping both in one file stops the diagram and the panels from drifting
 * apart: a node that means "blocked" is the same amber as the badge that
 * means "blocked".
 */

/** Ink on the dark field, per semantic role. */
export const FIELD = {
  /** The deepest charcoal, at the edge of the field. */
  backdrop: '#070a0f',
  /** The chrome tone. */
  ground: '#0d1117',
  /** A raised surface — a card, a chip, an input. */
  surface: '#12181f',
  /** A raised surface one step further, for the active state. */
  surfaceHigh: '#1c242e',
  /** A hairline on the field. */
  line: '#30363d',
  /** Primary text on the field. */
  ink: '#e6edf3',
  /** Secondary text on the field. */
  inkMuted: '#9aa7b4',
  /** Tertiary text on the field. */
  inkFaint: '#7d8b99',
} as const

/** Semantic colours as they appear on the dark visualization field. */
export const FIELD_SEMANTIC = {
  /** Interactive, selected, running. */
  accent: '#60a5fa',
  /** A real conflict: deadlock, frozen job, cycle edge. */
  danger: '#f87171',
  /** Blocked, refused, preempted, rolled back. */
  warn: '#f59e0b',
  /** Healthy, completed, recovered. */
  good: '#4ade80',
  /** Neutral or inactive. */
  neutral: '#94a3b8',
} as const

/**
 * Job-state colours on the dark field.
 *
 * Blue is reserved for "running" because it reads as the live accent.
 * Amber means "blocked", red means "cancelled", green means "finished",
 * and slate means "not started yet".
 *
 * These are the variants that clear 4.5:1 against the dark diagram field,
 * which is where they are painted. The same hues on a light panel use the
 * darker inks from the stylesheet.
 */
export const STATE_COLORS: Record<string, string> = {
  READY: '#94a3b8',
  RUNNING: '#60a5fa',
  BLOCKED: '#f59e0b',
  DONE: '#4ade80',
  CANCELLED: '#f87171',
}

/**
 * Job identity colours for the wait-for graph.
 *
 * These are identity colours only — they say which job is which, never
 * what state it is in, so they stay clear of the semantic palette above.
 * Each one clears 4.5:1 against the dark diagram field.
 */
export const JOB_COLORS = [
  '#818cf8',
  '#c084fc',
  '#e879f9',
  '#2dd4bf',
  '#fbbf24',
  '#38bdf8',
]

/** Pick a stable identity colour for a job id. */
export function jobColor(jobId: string, jobIds: string[]): string {
  const index = jobIds.indexOf(jobId)
  return JOB_COLORS[(index < 0 ? 0 : index) % JOB_COLORS.length]
}

/** The semantic hue for a job state, used for the state dot on a node. */
export function stateColor(state: string): string {
  return STATE_COLORS[state] ?? FIELD_SEMANTIC.neutral
}

/**
 * The semantic role of an engine event, derived from its text.
 *
 * The engine writes plain detail strings such as "replica-eu acquired log-1"
 * or "replica-apac refused log-1: breaks global resource ordering". This
 * maps those to a role so the timeline can colour them consistently without
 * the engine having to emit a taxonomy it does not need.
 */
export type EventRole = 'acquire' | 'release' | 'block' | 'refuse' | 'preempt' | 'recover' | 'done' | 'neutral'

const ROLE_PATTERNS: Array<[RegExp, EventRole]> = [
  [/\brefused\b|\bbreaks global resource ordering\b/i, 'refuse'],
  [/\bpreempt(ed)?\b/i, 'preempt'],
  [/\bcancell?ed\b|\brolled back\b|\brecovery\b/i, 'recover'],
  [/\bblocked on\b/i, 'block'],
  [/\bacquired\b/i, 'acquire'],
  [/\breleased\b/i, 'release'],
  [/\bfinished\b|\bjob_done\b/i, 'done'],
]

/** Classify an engine event string into a semantic role. */
export function eventRole(detail: string): EventRole {
  for (const [pattern, role] of ROLE_PATTERNS) {
    if (pattern.test(detail)) return role
  }
  return 'neutral'
}

/** The CSS modifier suffix for an event role, e.g. `role-block`. */
export function roleModifier(role: EventRole): string {
  return `role-${role}`
}
