/**
 * The semantic tier layout of the resource-allocation graph.
 *
 * The drawing is a set of **pill-cards** arranged in **semantic tiers**,
 * the way a trace viewer arranges the spans of a request:
 *
 *   - **Storage** at the top — the write-ahead-log segments and the disk
 *     groups. These are the things the cluster writes to.
 *   - **Coordination** in the middle — the replication lock and the jobs
 *     that maintain the cluster (the compactor, the monitor). These are
 *     the things that arbitrate.
 *   - **Replicas** at the bottom — the jobs that replicate. These are the
 *     things that contend.
 *
 * The tiers come from the *workload*, not from the current tick, so the
 * architecture of the cluster is visible from the first frame — before a
 * single lock is contested. The contention is then drawn on top of a
 * structure that was already there.
 *
 * ## Stable positions
 *
 * A node's place is decided by its **identity**, not by its current state.
 * A job that is running on one tick and blocked on the next keeps the
 * same coordinates on both, so the viewer can follow it through the run
 * instead of re-finding it every tick. This is why the layout keeps a
 * stable ordering within each tier and derives every coordinate from that
 * ordering rather than from the conflict.
 *
 * ## Node anatomy
 *
 * Every node is the same shape: a rounded pill carrying an entity icon on
 * the left, the name in the middle, and a status badge on the right. The
 * icon says *what* the node is and the badge says *what state* it is in,
 * so neither has to be inferred from the other.
 *
 * ## Sizing
 *
 * The card's size says how much the node matters right now. A job in the
 * deadlock cycle is the biggest thing on the canvas, a blocked job is
 * smaller than that but larger than an idle one, and a lock nobody is
 * waiting for is the smallest thing there. The size is a continuous
 * function of the node's involvement in the conflict, so a node does not
 * jump when it changes state.
 */

import type { TickSnapshot } from './types.ts'

export interface TopologyPoint {
  x: number
  y: number
}

/** How a node is drawn. */
export type TopologyNodeKind = 'job' | 'resource'

/**
 * The tone of a node, which decides its colour.
 *
 * 'cycle' is the deadlock itself and is the only red on the canvas.
 */
export type TopologyTone = 'job' | 'resource' | 'cycle' | 'idle'

/**
 * The semantic tier a node sits in.
 *
 * The tier decides the band the node is drawn in, and the band decides the
 * architecture the viewer reads off the picture.
 */
export type TopologyTier = 'storage' | 'coordination' | 'replicas'

export interface TopologyNode {
  id: string
  kind: TopologyNodeKind
  name: string
  /** The label on the card. */
  shortName: string
  position: TopologyPoint
  /** The size of the node, in user units. */
  radius: number
  tone: TopologyTone
  /** True when the node is part of the deadlock cycle. */
  inCycle: boolean
  /**
   * True when the node is part of the conflict.
   *
   * A node is emphasised when it is in the cycle, when it is blocked
   * waiting for a lock, or when it holds a lock somebody is waiting for.
   */
  emphasised: boolean
  /** The job state, for jobs only. */
  state?: string
  /** The job waiting for this lock, for locks only. */
  contendedBy?: string
  /** The job holding this lock, for locks only. */
  heldBy?: string
  /** The kind of lock, for locks only. */
  resourceKind?: string
  /** The tier this node is drawn in. */
  tier: TopologyTier
  /** The glyph drawn on the left of the card. */
  icon: string
  /** The status word drawn on the right of the card. */
  statusText: string
  /**
   * The semantic tone of the status badge.
   *
   * It is one of the same five words the legend explains, so the card and
   * the legend can never disagree about what a colour means.
   */
  statusTone: 'ready' | 'running' | 'blocked' | 'cycle' | 'held'
  /** The width of the card, in user units. */
  cardWidth: number
  /** The height of the card, in user units. */
  cardHeight: number
  /**
   * How much the contents of the card have to shrink to fit it.
   *
   * A card is sized to hold its icon, its name and its badge, and the
   * narrow field narrows the card. The text does not narrow on its own —
   * a font size is a font size — so the drawing scales the contents by
   * this factor. At 1 the contents fill the card exactly; below 1 they
   * have been squeezed to fit.
   */
  contentScale: number
  /**
   * The kind of change the node took part in on this tick.
   *
   * It is what the map animates: a node that just acquired a lock pulses
   * in the acquisition colour, one that just blocked pulses in the wait
   * colour, and one that just lost a lock pulses in the recovery colour.
   */
  activity?: TopologyActivity
}

export type TopologyActivity =
  | 'acquired'
  | 'blocked'
  | 'released'
  | 'refused'
  | 'preempted'
  | 'finished'
  | 'cycled'
  | 'recovered'

export interface TopologyEdge {
  id: string
  /** The node the edge leaves. */
  from: TopologyPoint
  /** The node the edge arrives at. */
  to: TopologyPoint
  /** The width of the card the edge leaves. */
  fromWidth: number
  /** The height of the card the edge leaves. */
  fromHeight: number
  /** The width of the card the edge arrives at. */
  toWidth: number
  /** The height of the card the edge arrives at. */
  toHeight: number
  /** The job the edge is about. */
  jobId: string
  /** The lock the edge is about, for the edges that touch a lock. */
  resourceId: string
  /**
   * 'request' runs from a job to the lock it wants.
   *
   * 'ownership' runs from a lock to the job that holds it.
   *
   * 'structure' runs from a job to a lock it has held at some point in the
   * run. It is the architecture, drawn faintly, and it is there before any
   * lock is contested.
   */
  relation: 'request' | 'ownership' | 'structure'
  /** True when the edge is part of the deadlock cycle. */
  cyclic: boolean
  /** True when the edge is part of the conflict. */
  emphasised: boolean
  /** The change this edge carries on this tick, if any. */
  activity?: TopologyActivity
}

export interface Topology {
  jobs: TopologyNode[]
  resources: TopologyNode[]
  edges: TopologyEdge[]
  /** The bands the nodes are drawn in, with their labels. */
  tiers: TopologyBand[]
  /** The half-width of the drawing. */
  jobRadius: number
  /** The half-width of the resource band. */
  resourceRadius: number
  /**
   * How far the drawing is pulled in from the sides.
   *
   * The guide bands are drawn with it, so they follow the nodes that sit
   * in them rather than cutting across them.
   */
  fieldSquash: number
  centre: TopologyPoint
  /** The bounding box of everything, in user units. */
  bounds: {
    minX: number
    minY: number
    maxX: number
    maxY: number
    width: number
    height: number
  }
}

/**
 * One horizontal band of the drawing.
 *
 * The band is the tier: a label, a centre line, and the nodes that sit in
 * it. The label is drawn at the left edge so the architecture reads off
 * the picture without a legend.
 */
export interface TopologyBand {
  /** The tier this band holds. */
  tier: TopologyTier
  /** The word drawn at the left edge of the band. */
  label: string
  /** The vertical centre of the band. */
  y: number
  /** The nodes in the band, in the order they are drawn. */
  nodes: TopologyNode[]
}

/* ------------------------------------------------------------------ */
/* The card metrics                                                     */
/* ------------------------------------------------------------------ */

/**
 * The height of every card.
 *
 * One height for all of them, so a row of cards reads as a row. The
 * width is what carries the name, and it is measured from the text.
 */
export const CARD_HEIGHT = 34

/**
 * The radius of the round end of a card.
 *
 * A card is a pill, so the corner radius is half the height: the two
 * ends are semicircles and the body is a straight edge between them.
 */
export const CARD_RADIUS = CARD_HEIGHT / 2

/** The room the icon takes at the left end of a card. */
export const CARD_ICON_WIDTH = 26

/** The room the status badge takes at the right end of a card. */
export const CARD_BADGE_WIDTH = 46

/** The padding inside a card, at each end and between the parts. */
export const CARD_PADDING = 10

/**
 * The width of a character in the card's label.
 *
 * The label is set at 14px in a 600-weight sans face, so a character is
 * about 7.6 user units wide.
 */
export const CHAR_WIDTH = 7.6

/**
 * The width of the card that carries a label.
 *
 * The width is measured from the text it has to hold, so a short name
 * gets a short card and a long one gets a long card, and neither is
 * clipped. The icon and the badge are added on top of the text because
 * they are drawn beside it.
 */
export function pillWidth(label: string): number {
  return Math.round(
    label.length * CHAR_WIDTH +
      CARD_ICON_WIDTH +
      CARD_BADGE_WIDTH +
      CARD_PADDING * 2,
  )
}

/**
 * The minimum width of a card.
 *
 * A card with no name on it would still have to carry its icon and its
 * badge, so it cannot be narrower than the two of them plus the padding.
 */
export const MIN_CARD_WIDTH =
  CARD_ICON_WIDTH + CARD_BADGE_WIDTH + CARD_PADDING * 2

/* ------------------------------------------------------------------ */
/* The bands                                                            */
/* ------------------------------------------------------------------ */

/**
 * The vertical distance between the centres of two bands.
 *
 * Three bands with this much between them leave room for the cards in
 * one band to sit clear of the cards in the next, and for the structural
 * edges between them to be read as connections rather than as clutter.
 */
export const BAND_SPACING = 132

/**
 * The tier a resource belongs to, from its kind.
 *
 * A disk and a write-ahead-log segment are storage: they are what the
 * cluster writes to. A replication lock arbitrates between the replicas,
 * so it sits in the coordination band.
 */
export function resourceTier(kind: string | undefined): TopologyTier {
  if (kind === 'disk' || kind === 'log_segment') return 'storage'
  return 'coordination'
}

/**
 * The tier a job belongs to, from its role.
 *
 * A replica is the thing that contends for the log segments, so it sits
 * in the bottom band. A compactor and a monitor maintain the cluster
 * rather than replicate it, so they sit with the coordination layer.
 */
export function jobTier(role: string | undefined): TopologyTier {
  if (role === 'replica') return 'replicas'
  return 'coordination'
}

/**
 * The label of a band.
 *
 * The tiers are named for what they are in the cluster's architecture.
 */
export const TIER_LABELS: Record<TopologyTier, string> = {
  storage: 'Storage',
  coordination: 'Coordination',
  replicas: 'Replicas',
}

/**
 * The order the bands are drawn in, top to bottom.
 *
 * Storage is at the top because it is what everything else writes to, and
 * the replicas are at the bottom because they are the ones that reach for
 * it. Reading the picture from the top down is reading it from the
 * resource to the requester.
 */
export const TIER_ORDER: TopologyTier[] = ['storage', 'coordination', 'replicas']

/**
 * Shorten a name to the word that tells two nodes apart.
 *
 * The card is a fixed height and the names are long — "Replica APAC
 * secondary" — so the qualifiers that do not distinguish anything are
 * dropped. The word that survives is the one that does.
 */
export function pillLabel(name: string): string {
  const cleaned = name
    .replace(/^(WAL |Log |Cluster |Replication )\s*/i, '')
    .trim()
  if (cleaned.length <= 14) return cleaned
  const words = cleaned.split(/\s+/)
  // The last word first: "Replica APAC" reads better as "APAC".
  if (words.length > 1 && words[words.length - 1].length <= 12) {
    return words[words.length - 1]
  }
  return cleaned.slice(0, 13) + '…'
}

/**
 * The activity a node took part in on this tick.
 *
 * The engine records events as sentences, and the sentences are what say
 * what actually happened. A node's activity is the strongest thing that
 * happened to it, in the order of how much it changes the picture: the
 * deadlock forming is the biggest, then a block, then a cancellation.
 */
export function activityFor(
  snapshot: TickSnapshot,
  jobId: string,
): TopologyActivity | undefined {
  let activity: TopologyActivity | undefined

  for (const raw of snapshot.events) {
    // "<job> acquired <resource>"
    if (raw.startsWith(`${jobId} acquired `)) {
      activity = 'acquired'
      continue
    }
    // "<job> blocked on <resource> held by <holder>"
    if (raw.startsWith(`${jobId} blocked on `)) {
      activity = 'blocked'
      continue
    }
    // "<job> released <resource>"
    if (raw.startsWith(`${jobId} released `)) {
      activity = activity ?? 'released'
      continue
    }
    // "<job> refused <resource>: ..."
    if (raw.startsWith(`${jobId} refused `)) {
      activity = 'refused'
      continue
    }
    // "<job> preempted <holder> for <resource>"
    if (raw.startsWith(`${jobId} preempted `)) {
      activity = 'preempted'
      continue
    }
    // "<job> cancelled; ..."
    if (raw.startsWith(`${jobId} cancelled`)) {
      activity = 'recovered'
      continue
    }
    // "<job> finished"
    if (raw.startsWith(`${jobId} finished`)) {
      activity = activity ?? 'finished'
    }
  }

  return activity
}

/**
 * The activity of a lock, taken from the events of the jobs around it.
 *
 * A lock changes hands when a job acquires it or releases it, so the
 * lock's activity is the strongest of its neighbours'.
 */
function lockActivity(
  snapshot: TickSnapshot,
  resourceId: string,
  holder: string | null,
): TopologyActivity | undefined {
  let activity: TopologyActivity | undefined

  for (const job of snapshot.jobs) {
    for (const raw of snapshot.events) {
      if (!raw.includes(resourceId)) continue
      if (!raw.startsWith(job.job_id)) continue
      if (raw.includes(' acquired ')) {
        activity = 'acquired'
        continue
      }
      if (raw.includes(' released ')) {
        activity = activity ?? 'released'
        continue
      }
      if (raw.includes(' blocked on ')) {
        activity = activity ?? 'blocked'
      }
    }
  }

  // A lock whose holder was just cancelled is being handed on.
  if (
    holder &&
    snapshot.events.some((raw) => raw.startsWith(`${holder} cancelled`))
  ) {
    activity = 'recovered'
  }

  return activity
}

/**
 * The status badge of a node.
 *
 * A job carries its own state. A lock carries whether it is held and
 * whether it is being fought over, because a lock has no state of its own
 * — what matters about a lock is who has it.
 */
function statusFor(node: {
  kind: TopologyNodeKind
  state?: string
  inCycle: boolean
  contendedBy?: string
  heldBy?: string
}): { statusText: string; statusTone: TopologyNode['statusTone'] } {
  if (node.inCycle) return { statusText: 'cycle', statusTone: 'cycle' }

  if (node.kind === 'job') {
    switch (node.state) {
      case 'RUNNING':
        return { statusText: 'running', statusTone: 'running' }
      case 'BLOCKED':
        return { statusText: 'blocked', statusTone: 'blocked' }
      case 'DONE':
        return { statusText: 'done', statusTone: 'ready' }
      case 'CANCELLED':
        return { statusText: 'cancelled', statusTone: 'cycle' }
      default:
        return { statusText: 'ready', statusTone: 'ready' }
    }
  }

  if (node.contendedBy) return { statusText: 'wanted', statusTone: 'blocked' }
  if (node.heldBy) return { statusText: 'held', statusTone: 'running' }
  return { statusText: 'free', statusTone: 'ready' }
}

/**
 * The glyph drawn on the left of a card.
 *
 * The glyph says what kind of thing the node is, so a viewer never has to
 * infer it from the name. The three shapes are told apart by silhouette as
 * well as by colour.
 */
export function iconFor(node: {
  kind: TopologyNodeKind
  tier: TopologyTier
}): string {
  if (node.kind === 'job') return '◆'
  if (node.tier === 'storage') return '▤'
  return '⬡'
}

/**
 * The size of a node.
 *
 * The size is a function of how much the node is involved in the
 * conflict. The cycle is the biggest thing on the canvas, a blocked node
 * is next, a running node is next, and an idle node is the smallest. The
 * steps between them are wide enough to be seen as a difference.
 */
export const CYCLE_JOB_RADIUS = 46
export const BLOCKED_JOB_RADIUS = 38
export const RUNNING_JOB_RADIUS = 34
export const QUIET_JOB_RADIUS = 27
export const CYCLE_LOCK_RADIUS = 25
export const CONTENDED_LOCK_RADIUS = 21
export const QUIET_LOCK_RADIUS = 15

/**
 * How much the bands are squashed horizontally.
 *
 * A gentle squash: the canvas is wider than it is tall, and a card
 * squashed too hard stops reading as a card.
 */
export const RING_SQUASH = 0.92

/**
 * The narrowest the drawing is allowed to get.
 *
 * A phone gives the field a tall, narrow shape, and the topology is wider
 * than it is tall. Left alone, the fit has to shrink the whole graph to
 * make it fit the width, and the labels end up too small to read. So the
 * drawing narrows instead: the bands are pulled in from the sides while
 * the ordering stays the same, which keeps the arrangement and the order
 * of the nodes exactly as they were and only changes the shape of the field
 * they sit in.
 *
 * Below this the field is so narrow that nothing would fit, so the
 * drawing keeps its natural width and the viewer pans.
 */
export const MIN_FIELD_SQUASH = 0.52

/**
 * The half-width of a band.
 *
 * The band is as wide as the widest card in it plus the gap between
 * cards, and the drawing is as wide as its widest band. The half-width is
 * what each band is centred on.
 */
export const BAND_HALF_WIDTH = 430

/**
 * The gap between two cards in the same band.
 *
 * The cards are pills with rounded ends, so they need room between them
 * or their ends touch.
 */
export const CARD_GAP = 18

/**
 * The point on the boundary of a card, along the line to the other card.
 *
 * The line has to stop at the edge of the card, not at its centre, or the
 * arrowhead disappears under the node. A card is a rectangle, so the
 * boundary is found by walking out from the centre along the direction of
 * the line until the rectangle is left.
 */
export function cardEdgePoint(
  from: TopologyPoint,
  to: TopologyPoint,
  width: number,
  height: number,
): TopologyPoint {
  const dx = to.x - from.x
  const dy = to.y - from.y
  if (dx === 0 && dy === 0) return { x: from.x, y: from.y }

  const halfWidth = width / 2
  const halfHeight = height / 2

  /*
   * How far the line has to travel to leave the rectangle.
   *
   * The line leaves through whichever edge it reaches first: the left or
   * right edge if it is mostly horizontal, the top or bottom edge if it
   * is mostly vertical.
   */
  const scaleX = dx === 0 ? Infinity : halfWidth / Math.abs(dx)
  const scaleY = dy === 0 ? Infinity : halfHeight / Math.abs(dy)
  const scale = Math.min(scaleX, scaleY)

  return {
    x: from.x + dx * scale,
    y: from.y + dy * scale,
  }
}

/**
 * Lay out the topology.
 *
 * @param snapshot      The tick being drawn.
 * @param resourceIds   The locks that exist in this run.
 * @param resourceNames Display names for the locks.
 * @param cycle         The detected deadlock cycle, in order.
 */
export function topologyLayout(
  snapshot: TickSnapshot,
  resourceIds: string[],
  resourceNames: Record<string, string>,
  cycle: string[] = [],
  resourceKinds: Record<string, string> = {},
  focusOnly = false,
  showIdle = true,
  /**
   * How far to pull the drawing in from the sides.
   *
   * One is the natural width. A smaller number narrows the bands
   * horizontally while leaving the ordering alone, which is how a tall,
   * narrow field — a phone — gets the whole topology on screen without
   * the labels being shrunk to nothing.
   */
  fieldSquash = 1,
  /**
   * The resources each job held at some point in the run.
   *
   * These are the structural edges: the architecture of the cluster,
   * drawn faintly, and visible from the first frame rather than only
   * once the conflict has started.
   */
  structuralHolds: Record<string, string[]> = {},
): Topology {
  const inCycle = new Set(cycle)

  /*
   * The owner of each lock.
   *
   * The ownership map is the authority: it says which job holds the lock.
   * The wait edges are read only as a fallback, because a wait edge names
   * the job the requester is waiting *for*, which is not always the job
   * that actually holds the lock — in a deadlock, a job waits for a lock
   * another job holds, and the two are different.
   */
  const resourceById = new Map(
    resourceIds.map((id) => [
      id,
      { owner: null as string | null, known: false },
    ]),
  )
  for (const [id, owner] of Object.entries(snapshot.ownership)) {
    const entry = resourceById.get(id)
    if (entry) {
      entry.owner = owner
      entry.known = true
    }
  }
  for (const job of snapshot.jobs) {
    for (const held of job.holding) {
      const entry = resourceById.get(held)
      if (entry && !entry.known) {
        entry.owner = job.job_id
        entry.known = true
      }
    }
  }
  for (const edge of snapshot.wait_edges) {
    const entry = resourceById.get(edge.resource_id)
    if (entry && !entry.known) {
      entry.owner = edge.holder
      entry.known = true
    }
  }

  const jobById = new Map(snapshot.jobs.map((job) => [job.job_id, job]))

  /*
   * The order is fixed for the whole run, so the places are too. The cycle
   * is not used to order the jobs: that would spread the loop apart on
   * the tick it forms and move everything again on the tick it breaks.
   */
  const allJobIds = [...snapshot.jobs.map((job) => job.job_id)].sort((a, b) =>
    a.localeCompare(b),
  )

  /*
   * The filters.
   *
   * "Only the conflict" drops the jobs that are not waiting on anything and
   * not holding anything anybody wants. They are still on the field in the
   * full view, because a job that finishes quietly is part of the story,
   * but they are noise when the viewer is looking for the deadlock.
   */
  const blockedIds = new Set(
    snapshot.jobs
      .filter((job) => job.state === 'BLOCKED')
      .map((job) => job.job_id),
  )

  const visibleJobIds = focusOnly
    ? allJobIds.filter(
        (jobId) => inCycle.has(jobId) || blockedIds.has(jobId),
      )
    : allJobIds

  /*
   * The locks, in a stable order.
   *
   * The order is the order the locks are defined in, which does not change
   * during a run. The place of a lock inside its band is decided from
   * this, so hiding a lock never moves the ones that remain.
   *
   * Every lock is **placed**, including the idle ones that are not drawn.
   * The idle filter decides what is *drawn*, not what is *placed*, so a
   * hidden lock keeps its slot and the ones around it do not slide along
   * the band.
   */
  const orderedResourceIds = [...resourceIds]

  const wantedResources: string[] = []
  for (const edge of snapshot.wait_edges) {
    if (!wantedResources.includes(edge.resource_id)) {
      wantedResources.push(edge.resource_id)
    }
  }

  /*
   * The bands.
   *
   * Each band holds the nodes of one tier. The nodes are ordered by a
   * stable key, so the coordinates are deterministic: the same workload
   * always draws the same way, whatever the tick is doing.
   */
  const bands: TopologyBand[] = TIER_ORDER.map((tier) => ({
    tier,
    label: TIER_LABELS[tier],
    y: 0,
    nodes: [],
  }))

  /*
   * The jobs.
   */
  const jobs: TopologyNode[] = visibleJobIds.map((jobId) => {
    const job = jobById.get(jobId)
    const tier = jobTier(job?.role)
    const shortName = pillLabel(job?.name ?? jobId)

    if (!job) {
      return {
        id: jobId,
        kind: 'job' as const,
        name: jobId,
        shortName,
        position: { x: 0, y: 0 },
        radius: QUIET_JOB_RADIUS,
        tone: 'idle' as const,
        inCycle: false,
        emphasised: false,
        tier,
        icon: iconFor({ kind: 'job', tier }),
        statusText: 'ready',
        statusTone: 'ready' as const,
        cardWidth: Math.max(pillWidth(shortName), MIN_CARD_WIDTH),
        cardHeight: CARD_HEIGHT,
        contentScale: 1,
      }
    }

    const isCyclic = inCycle.has(jobId)
    const isBlocked = job.state === 'BLOCKED'
    const isRunning = job.state === 'RUNNING'

    const radius = isCyclic
      ? CYCLE_JOB_RADIUS
      : isBlocked
        ? BLOCKED_JOB_RADIUS
        : isRunning
          ? RUNNING_JOB_RADIUS
          : QUIET_JOB_RADIUS

    const status = statusFor({
      kind: 'job',
      state: job.state,
      inCycle: isCyclic,
    })

    return {
      id: job.job_id,
      kind: 'job' as const,
      name: job.name,
      shortName,
      position: { x: 0, y: 0 },
      radius,
      tone: isCyclic ? ('cycle' as const) : ('job' as const),
      inCycle: isCyclic,
      emphasised: isCyclic || isBlocked,
      state: job.state,
      activity: activityFor(snapshot, job.job_id),
      tier,
      icon: iconFor({ kind: 'job', tier }),
      statusText: status.statusText,
      statusTone: status.statusTone,
      cardWidth: Math.max(pillWidth(shortName), MIN_CARD_WIDTH),
      cardHeight: CARD_HEIGHT,
      contentScale: 1,
    }
  })

  /*
   * The locks.
   */
  const resources: TopologyNode[] = orderedResourceIds.map((resourceId) => {
    const owner = resourceById.get(resourceId)?.owner ?? null
    const isContested = wantedResources.includes(resourceId)
    const isCyclic =
      isContested &&
      snapshot.wait_edges.some(
        (edge) =>
          edge.resource_id === resourceId &&
          inCycle.has(edge.requester) &&
          inCycle.has(edge.holder),
      )

    const displayName = resourceNames[resourceId] ?? resourceId
    const shortName = pillLabel(displayName)
    const tier = resourceTier(resourceKinds[resourceId])

    const status = statusFor({
      kind: 'resource',
      inCycle: isCyclic,
      contendedBy: isContested ? 'someone' : undefined,
      heldBy: owner ?? undefined,
    })

    return {
      id: resourceId,
      kind: 'resource' as const,
      name: displayName,
      shortName,
      position: { x: 0, y: 0 },
      radius: isCyclic
        ? CYCLE_LOCK_RADIUS
        : isContested
          ? CONTENDED_LOCK_RADIUS
          : QUIET_LOCK_RADIUS,
      tone: isCyclic
        ? ('cycle' as const)
        : isContested
          ? ('resource' as const)
          : ('idle' as const),
      inCycle: isCyclic,
      emphasised: isCyclic || isContested,
      contendedBy: isContested
        ? (snapshot.wait_edges.find((edge) => edge.resource_id === resourceId)
            ?.requester ?? undefined)
        : undefined,
      heldBy: owner ?? undefined,
      resourceKind: resourceKinds[resourceId],
      activity: lockActivity(snapshot, resourceId, owner),
      tier,
      icon: iconFor({ kind: 'resource', tier }),
      statusText: status.statusText,
      statusTone: status.statusTone,
      cardWidth: Math.max(pillWidth(shortName), MIN_CARD_WIDTH),
      cardHeight: CARD_HEIGHT,
      contentScale: 1,
    }
  })

  /*
   * The locks that are drawn.
   *
   * A lock is **idle** when nobody holds it and nobody is waiting for it.
   * The idle filter decides what is *drawn*, not what is *placed*: an idle
   * lock that is hidden keeps its slot in the band, so the locks around it
   * do not slide along when the filter changes.
   */
  const drawnResources = resources.filter((resource) => {
    if (showIdle) return true
    return Boolean(resource.heldBy) || Boolean(resource.contendedBy)
  })

  /*
   * The nodes are placed in their bands.
   *
   * The nodes of a band are spread along it, in their stable order, and
   * the band is centred on the middle of the drawing.
   *
   * The band is built from **every** node of the tier, including the ones
   * that are filtered out of the drawing. A filtered node keeps its slot,
   * it simply is not drawn, so the nodes that remain do not slide along
   * the band when a filter changes. That is what lets a lock keep its
   * place when the idle ones are hidden.
   */
  const bandMembers = new Map<TopologyTier, TopologyNode[]>()
  for (const tier of TIER_ORDER) bandMembers.set(tier, [])

  /*
   * Every node of the tier, before any filter is applied.
   */
  const allBandMembers = new Map<TopologyTier, TopologyNode[]>()
  for (const tier of TIER_ORDER) allBandMembers.set(tier, [])

  for (const node of drawnResources) {
    bandMembers.get(node.tier)?.push(node)
  }
  for (const node of resources) {
    allBandMembers.get(node.tier)?.push(node)
  }
  for (const node of jobs) {
    bandMembers.get(node.tier)?.push(node)
    allBandMembers.get(node.tier)?.push(node)
  }

  /*
   * Within a band, the nodes are ordered by their identity.
   *
   * The order has to be the same on every tick, whatever the conflict is
   * doing. Putting the contended locks first would move them to the
   * front of their band the moment the conflict reached them, and a
   * viewer has to be able to follow the same lock through the run.
   *
   * The slot of a node is its place in this order, so a node that is
   * hidden takes its slot with it and the ones that remain keep theirs.
   */
  for (const tier of TIER_ORDER) {
    const members = bandMembers.get(tier) ?? []
    bandMembers.set(tier, [...members].sort((a, b) => a.id.localeCompare(b.id)))
    const all = allBandMembers.get(tier) ?? []
    allBandMembers.set(tier, [...all].sort((a, b) => a.id.localeCompare(b.id)))
  }

  /*
   * The bands are placed, top to bottom.
   *
   * The vertical centres are fixed, so a node keeps its place from tick to
   * tick. The horizontal centres are worked out from the widths of the
   * cards in the band, so a band of long names is wider than a band of
   * short ones and the cards never overlap.
   *
   * Every node is placed in a **slot** rather than packed end to end. A
   * slot is a fixed distance along the band, so a node's place is decided
   * by its identity and not by how many nodes happen to be beside it.
   * That is what lets a lock keep its place when the idle ones are
   * hidden: the lock that was fourth in its band is still in the fourth
   * slot, with the empty ones beside it.
   */
  const bandCount = TIER_ORDER.length
  for (const [index, tier] of TIER_ORDER.entries()) {
    const band = bands[index]
    if (!band) continue

    /*
     * The vertical centre.
     *
     * The drawing is centred on zero, so the middle band sits on the
     * centre line and the bands above and below it are one spacing away.
     */
    const y = (index - (bandCount - 1) / 2) * BAND_SPACING
    band.y = y

    const members = bandMembers.get(tier) ?? []
    const allMembers = allBandMembers.get(tier) ?? []
    band.nodes = members

    if (allMembers.length === 0) continue

    /*
     * The slots of the band.
     *
     * The slots are as wide as the widest card in the band plus the gap
     * between two cards, so no two cards ever touch however many of them
     * there are.
     */
    const slotWidth =
      Math.max(...allMembers.map((node) => node.cardWidth)) + CARD_GAP

    /*
     * The slots are centred on the middle of the band.
     */
    const first = -((allMembers.length - 1) * slotWidth) / 2

    for (const node of members) {
      /*
       * The slot is the node's place in the full order, so a node that
       * is filtered out leaves a gap rather than closing it up.
       */
      const slot = allMembers.findIndex((member) => member.id === node.id)
      node.position = {
        x: first + slot * slotWidth + node.cardWidth / 2,
        y,
      }
    }
  }

  /*
   * The squashed drawing.
   *
   * The narrow field pulls the bands in from the sides without changing
   * the order of the nodes inside them.
   *
   * The cards shrink with the positions. If only the positions moved,
   * the cards would be pushed together until they overlapped, which is
   * the one thing the narrow field is meant to prevent.
   */
  /*
   * Every node is squashed, the hidden ones included. A hidden lock that
   * keeps its unsquashed width would change the width of its slot, and the
   * locks around it would slide when the filter came off.
   */
  for (const node of [...jobs, ...resources]) {
    node.position = {
      x: node.position.x * fieldSquash,
      y: node.position.y * RING_SQUASH,
    }
    node.cardWidth = Math.round(node.cardWidth * fieldSquash)
    /*
     * The contents shrink with the card.
     *
     * A font size does not shrink on its own, so without this the name of
     * a card in a narrow field would be wider than the card and would run
     * over its neighbours. The contents are scaled instead, so the card
     * always reads as one unit.
     */
    node.contentScale = fieldSquash
  }
  for (const band of bands) {
    band.y = band.y * RING_SQUASH
  }

  const nodeById = new Map<string, TopologyNode>([
    ...jobs.map((job) => [job.id, job] as const),
    ...drawnResources.map((resource) => [resource.id, resource] as const),
  ])

  const edges: TopologyEdge[] = []

  /*
   * The request edges: a job → the lock it is waiting for.
   *
   * These are the edges that show the conflict, so they are the ones that
   * are drawn in the wait colour and the ones that carry the traveller
   * when a tick animates.
   */
  for (const edge of snapshot.wait_edges) {
    const from = nodeById.get(edge.requester)
    const to = nodeById.get(edge.resource_id)
    if (!from || !to) continue

    const cyclic = inCycle.has(edge.requester) && inCycle.has(edge.holder)
    const requesterIsBlocked = from.kind === 'job' && from.state === 'BLOCKED'

    edges.push({
      id: `request-${edge.requester}-${edge.resource_id}`,
      from: from.position,
      to: to.position,
      fromWidth: from.cardWidth,
      fromHeight: from.cardHeight,
      toWidth: to.cardWidth,
      toHeight: to.cardHeight,
      jobId: edge.requester,
      resourceId: edge.resource_id,
      relation: 'request',
      cyclic,
      emphasised: cyclic || requesterIsBlocked,
      activity: from.activity,
    })
  }

  /*
   * The ownership edges: a lock → the job that holds it.
   *
   * These are the neutral relationships. They are drawn in grey and
   * dashed, so they read as context rather than as the conflict, but they
   * are drawn — because "who holds this lock" is what turns a wait into a
   * deadlock, and it has to be visible for the loop to close.
   */
  for (const resource of resources) {
    if (!resource.heldBy) continue
    const holder = nodeById.get(resource.heldBy)
    if (!holder) continue

    const cyclic = resource.inCycle && inCycle.has(resource.heldBy)

    edges.push({
      id: `ownership-${resource.id}-${resource.heldBy}`,
      from: resource.position,
      to: holder.position,
      fromWidth: resource.cardWidth,
      fromHeight: resource.cardHeight,
      toWidth: holder.cardWidth,
      toHeight: holder.cardHeight,
      jobId: resource.heldBy,
      resourceId: resource.id,
      relation: 'ownership',
      cyclic,
      emphasised: cyclic,
      activity: resource.activity === 'acquired' ? 'acquired' : undefined,
    })
  }

  /*
   * The structural edges: a job → a lock it has held during the run.
   *
   * These are the architecture. They are drawn faintly and they are there
   * from the first frame, so the viewer can see how the cluster is wired
   * before any of it is contended.
   */
  for (const [jobId, held] of Object.entries(structuralHolds)) {
    const from = nodeById.get(jobId)
    if (!from) continue
    for (const resourceId of held) {
      const to = nodeById.get(resourceId)
      if (!to) continue
      /*
       * A live edge between the same two nodes is drawn on its own, so
       * the structural one is not repeated here.
       *
       * The two are compared as a pair rather than by direction, because
       * the ownership edge runs from the lock to the job and the
       * structural one runs from the job to the lock. They are the same
       * relationship drawn both ways.
       */
      if (
        edges.some(
          (edge) =>
            edge.relation !== 'structure' &&
            edge.jobId === jobId &&
            edge.resourceId === resourceId,
        )
      ) {
        continue
      }
      edges.push({
        id: `structure-${jobId}-${resourceId}`,
        from: from.position,
        to: to.position,
        fromWidth: from.cardWidth,
        fromHeight: from.cardHeight,
        toWidth: to.cardWidth,
        toHeight: to.cardHeight,
        jobId,
        resourceId,
        relation: 'structure',
        cyclic: false,
        emphasised: false,
      })
    }
  }

  /*
   * The bounds.
   *
   * The bounds have to cover the cards, and the band labels sit to the
   * left of the leftmost card, so they are inside the bounds too.
   */
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  for (const node of [...jobs, ...drawnResources]) {
    minX = Math.min(minX, node.position.x - node.cardWidth / 2)
    maxX = Math.max(maxX, node.position.x + node.cardWidth / 2)
    minY = Math.min(minY, node.position.y - node.cardHeight / 2)
    maxY = Math.max(maxY, node.position.y + node.cardHeight / 2)
  }

  /*
   * The band labels.
   *
   * They hang off the left edge of the drawing, so they take room to the
   * left of the leftmost card.
   */
  const labelGutter = 74
  for (const band of bands) {
    if (band.nodes.length === 0) continue
    minX = Math.min(minX, -BAND_HALF_WIDTH * fieldSquash - labelGutter)
  }

  if (!Number.isFinite(minX)) {
    minX = 0
    minY = 0
    maxX = 0
    maxY = 0
  }

  return {
    jobs,
    resources: drawnResources,
    edges,
    tiers: bands,
    jobRadius: BAND_HALF_WIDTH * fieldSquash,
    resourceRadius: BAND_HALF_WIDTH * fieldSquash,
    fieldSquash,
    centre: { x: 0, y: 0 },
    bounds: {
      minX,
      minY,
      maxX,
      maxY,
      width: maxX - minX,
      height: maxY - minY,
    },
  }
}
