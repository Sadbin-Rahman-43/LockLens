/**
 * The circular topology of the resource-allocation graph.
 *
 * The drawing is modelled on a network graph console: a free-form canvas
 * where the nodes are circles, the labels float above them on small dark
 * pills, and the edges are thin coloured lines with arrowheads. A node's
 * size carries meaning, and so does the colour of the line leaving it.
 *
 * Two kinds of node share the canvas:
 *
 *   - A **job** is a big circle. A job is a process, so it is a peer of
 *     every other job, and it sits on the outer ring.
 *   - A **lock** is a smaller circle in a cooler colour. A lock is
 *     something a job reaches inward for, so it sits on the inner ring and
 *     the contested ones are the ones nearest the middle.
 *
 * The edges run job → lock (the request) and lock → job (the ownership).
 * Splitting them this way is what makes the picture legible: a reader
 * follows a job inward to the lock it wants, sees who holds it, and follows
 * that holder back out. The deadlock closes into a visible loop of
 * alternating requests and holdings.
 *
 * ## Stable positions
 *
 * A node's place on the ring is decided by its **identity**, not by its
 * current state. A job that is running on one tick and blocked on the next
 * keeps the same angle on both, so the viewer can follow it through the
 * run instead of re-finding it every tick. This is why the layout keeps a
 * stable ordering of the jobs and derives every angle from that ordering
 * rather than from the conflict.
 *
 * ## Sizing
 *
 * A circle's radius says how much the node matters right now. A job in the
 * deadlock cycle is the largest thing on the canvas, a blocked job is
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

export interface TopologyNode {
  id: string
  kind: TopologyNodeKind
  name: string
  /** The label on the pill above the node. */
  shortName: string
  position: TopologyPoint
  /** The radius of the circle drawn for this node. */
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
  /**
   * Which way the label pill floats away from the node.
   *
   * 'up' puts the pill above the circle, 'down' puts it below, and 'left'
   * and 'right' put it beside it. The side grows away from the centre of
   * the map, so a node on the lower half has its pill below it and the
   * pill lands in open space.
   *
   * A sideways pill matters on a narrow field. The bottom of the drawing
   * holds the quiet locks, and their pills are wider than the space
   * between them once the drawing has been pulled in, so they meet. A
   * pill that grows sideways finds the empty space either side of the
   * node instead.
   */
  labelSide: 'up' | 'down' | 'left' | 'right'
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
  /** The radius of the node the edge leaves. */
  fromRadius: number
  /** The radius of the node the edge arrives at. */
  toRadius: number
  /** The job the edge is about. */
  jobId: string
  /** The lock the edge is about, for the edges that touch a lock. */
  resourceId: string
  /**
   * 'request' runs from a job to the lock it wants.
   *
   * 'ownership' runs from a lock to the job that holds it.
   */
  relation: 'request' | 'ownership'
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
  /** The outer radius of the job ring. */
  jobRadius: number
  /** The radius of the lock ring. */
  resourceRadius: number
  /**
   * How far the drawing is pulled in from the sides.
   *
   * The guide rings are drawn with it, so they follow the nodes that sit
   * on them rather than cutting across them.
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
 * The radius of the ring the jobs sit on.
 *
 * The jobs are circles rather than cards, so the ring does not have to be
 * as wide as it was: what has to fit around a circle is the circle and
 * the label pill above it, not a 300px card.
 */
export const JOB_RING_RADIUS = 300

/**
 * The radius of the ring the locks sit on.
 *
 * The gap between the rings is where the request edges live. It is wide
 * enough that two lines leaving the same job do not lie on top of one
 * another.
 */
export const RESOURCE_RING_RADIUS = 168

/**
 * The radius of a lock nobody is waiting for.
 *
 * The locks the viewer came to look at sit on the inner ring, where the
 * requests to them are short and the loop they belong to is tight. A lock
 * nobody is waiting for is pushed out past them, towards the quiet jobs,
 * so it cannot crowd the middle of the drawing.
 */
export const IDLE_RESOURCE_RING_RADIUS = 232

/**
 * How much the rings are squashed vertically.
 *
 * A gentle squash: the canvas is wider than it is tall, and a circle
 * squashed too hard stops reading as a circle.
 */
export const RING_SQUASH = 0.92

/**
 * The narrowest the drawing is allowed to get.
 *
 * A phone gives the field a tall, narrow shape, and the topology is wider
 * than it is tall. Left alone, the fit has to shrink the whole graph to
 * make it fit the width, and the labels end up too small to read. So the
 * drawing narrows instead: the rings are pulled in from the sides while
 * the angles stay the same, which keeps the arrangement and the order of
 * the nodes exactly as they were and only changes the shape of the field
 * they sit in.
 *
 * Below this the field is so narrow that nothing would fit, so the
 * drawing keeps its natural width and the viewer pans.
 */
export const MIN_FIELD_SQUASH = 0.52

/** The radius of a job that is in the deadlock cycle. */
export const CYCLE_JOB_RADIUS = 46

/** The radius of a job that is blocked but not in the cycle. */
export const BLOCKED_JOB_RADIUS = 38

/** The radius of a job that is running. */
export const RUNNING_JOB_RADIUS = 34

/** The radius of a job with nothing to do. */
export const QUIET_JOB_RADIUS = 27

/** The radius of a lock that is part of the deadlock cycle. */
export const CYCLE_LOCK_RADIUS = 25

/** The radius of a lock somebody is waiting for. */
export const CONTENDED_LOCK_RADIUS = 21

/** The radius of a lock nobody is waiting for. */
export const QUIET_LOCK_RADIUS = 15

/**
 * The width of a character in the label font.
 *
 * The label on a pill is 17 user units tall, so a character is much
 * narrower than it was when the name was drawn at 30px inside a card.
 */
export const CHAR_WIDTH = 9.6

/** The padding inside a label pill. */
const PILL_PADDING = 22

/**
 * The width of the pill that carries a label.
 *
 * The pill is measured from the text it has to hold, so a short name gets a
 * short pill and a long one gets a long pill, and neither is clipped.
 */
export function pillWidth(label: string): number {
  return Math.round(label.length * CHAR_WIDTH + PILL_PADDING)
}

/**
 * Shorten a name to the word that tells two nodes apart.
 *
 * The pill is a fixed height and the names are long — "Replica APAC
 * secondary" — so the qualifiers that do not distinguish anything are
 * dropped. The word that survives is the one that does.
 */
export function pillLabel(name: string): string {
  const cleaned = name.replace(/^(WAL |Log |Cluster |Replication )\s*/i, '').trim()
  if (cleaned.length <= 14) return cleaned
  const words = cleaned.split(/\s+/)
  // The last word first: "Replica APAC" reads better as "APAC".
  if (words.length > 1 && words[words.length - 1].length <= 12) {
    return words[words.length - 1]
  }
  return cleaned.slice(0, 13) + '…'
}

/**
 * Choose the side a label pill floats to.
 *
 * A pill is wider than the circle it names, so two pills on nearby nodes
 * touch unless they grow in different directions. Sending every pill the
 * same way puts them all in one horizontal band, which is exactly where
 * they pile up. The side is therefore taken from where the node sits on
 * the map: a node above the middle of the map has its pill above it, and
 * a node below the middle has its pill below it.
 *
 * The locks are the exception, and the two lock rings want opposite
 * things. The contended locks sit on the inner ring, where the job ring
 * is outside them, so a lock pill that grows outwards lands on the job
 * next to it — they send their pills towards the middle instead, where
 * there is nothing to collide with. The quiet locks sit on the outer
 * ring, and the middle is already taken by the contended pills, so they
 * send theirs away from the drawing, into the empty space below.
 *
 * @param y       The vertical position of the node in map coordinates.
 * @param kind    What kind of node the pill belongs to.
 * @param outer   True for a lock on the outer, quiet ring.
 */
function labelSideFor(
  x: number,
  y: number,
  kind: 'job' | 'resource',
  outer = false,
): 'up' | 'down' | 'left' | 'right' {
  // A small dead band in the middle keeps a node at the centre from
  // flicking its pill between the two sides.
  if (Math.abs(y) < 20) return 'up'
  if (kind === 'resource') {
    /*
     * The quiet locks sit at the bottom of the drawing, side by side.
     * Their pills are wider than the gap between them once the drawing
     * has been pulled in to fit a narrow field, so they grow sideways
     * instead — away from each other, into the space either side.
     */
    if (outer) return x >= 0 ? 'right' : 'left'
    return y > 0 ? 'up' : 'down'
  }
  return y > 0 ? 'down' : 'up'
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
        continue
      }
    }
  }

  // A lock whose holder was just cancelled is being handed on.
  if (holder && snapshot.events.some((raw) => raw.startsWith(`${holder} cancelled`))) {
    activity = 'recovered'
  }

  return activity
}

/**
 * A stable order for the jobs, so a node keeps its place between ticks.
 *
 * The order is by name, which does not change during a run. Sorting by
 * anything that depends on the current state — whether the job is in the
 * cycle, whether it is blocked — would move the nodes every tick and the
 * viewer would lose track of them, which is exactly what the drawing has
 * to prevent.
 */
function stableJobOrder(jobIds: string[]): string[] {
  return [...jobIds].sort((a, b) => a.localeCompare(b))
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
   * The locks the run as a whole contends for.
   *
   * These are the locks that go on the inner ring, in the middle of the
   * drawing, and the rest go out to the edge. The set is taken from the
   * whole run rather than from the current tick, because a lock that
   * moves between rings when the conflict reaches it would not stay in
   * one place, and a viewer has to be able to follow it.
   *
   * When it is not given, the locks waited for on this tick are used,
   * which is right for a single frame.
   */
  contendedResourceIds: string[] = [],
  /**
   * How far to pull the drawing in from the sides.
   *
   * One is the natural width. A smaller number narrows the rings
   * horizontally while leaving the angles alone, which is how a tall,
   * narrow field — a phone — gets the whole topology on screen without
   * the labels being shrunk to nothing. The arrangement and the order of
   * the nodes are the same either way; only the shape of the field they
   * sit in changes.
   */
  fieldSquash = 1,
): Topology {
  const inCycle = new Set(cycle)

  /*
   * The locks that belong in the middle of the drawing.
   *
   * The run-wide set is used when it is given, because it is what keeps
   * the locks in one place from tick to tick. Without it, the locks waited
   * for on this tick are used, which is right for a single frame.
   */
  const contendedSet = new Set(
    contendedResourceIds.length > 0
      ? contendedResourceIds
      : snapshot.wait_edges.map((edge) => edge.resource_id),
  )

  const jobById = new Map(snapshot.jobs.map((job) => [job.job_id, job]))

  /*
   * The order is fixed for the whole run, so the angles are too. The cycle
   * is not used to order the jobs: that would spread the loop apart on the
   * tick it forms and move everything again on the tick it breaks.
   */
  const allJobIds = stableJobOrder(snapshot.jobs.map((job) => job.job_id))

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
   * The angle each job sits at.
   *
   * The jobs are not spread evenly around the ring. The jobs taking part
   * in the conflict go on the **upper arc**, and the jobs that are not go
   * on the **lower arc**, so the picture has a shape: the conflict is
   * together at the top where the eye goes first, and the quiet jobs sit
   * below it like a base.
   *
   * Both arcs are filled in a stable order, and the order is decided by
   * name rather than by state. That is what keeps a node in the same
   * place from one tick to the next: a job that joins the conflict moves
   * because its *role* changed, but the two jobs already on the arc do
   * not shuffle round to make room for it.
   */
  const jobAngles = new Map<string, number>()
  {
    /*
     * The jobs are split by whether they are stuck, not by whether they
     * are in the cycle. A job that is blocked is part of the problem even
     * when the cycle does not include it.
     */
    const stuckIds = allJobIds.filter(
      (jobId) =>
        inCycle.has(jobId) ||
        snapshot.jobs.some(
          (job) => job.job_id === jobId && job.state === 'BLOCKED',
        ),
    )
    const quietIds = allJobIds.filter((jobId) => !stuckIds.includes(jobId))

    /*
     * The conflict arc spans the top of the ring.
     *
     * It is wide enough for three jobs and their labels without any of
     * them touching, and it stops short of the sides so a quiet job can
     * never land next to a conflicting one.
     */
    const CONFLICT_ARC = (176 * Math.PI) / 180
    stuckIds.forEach((jobId, index) => {
      jobAngles.set(
        jobId,
        stuckIds.length === 1
          ? -Math.PI / 2
          : -Math.PI / 2 -
              CONFLICT_ARC / 2 +
              (index / (stuckIds.length - 1)) * CONFLICT_ARC,
      )
    })

    /*
     * The quiet jobs take the bottom.
     *
     * The arc is narrower than the conflict's, so they stay low and read
     * as the background of the picture rather than competing with the
     * story. It is wide enough, though, to keep them clear of the quiet
     * locks, which sit at the bottom centre between them.
     */
    const QUIET_ARC = (132 * Math.PI) / 180
    quietIds.forEach((jobId, index) => {
      jobAngles.set(
        jobId,
        quietIds.length === 1
          ? Math.PI / 2
          : Math.PI / 2 -
              QUIET_ARC / 2 +
              (index / (quietIds.length - 1)) * QUIET_ARC,
      )
    })
  }

  const jobs: TopologyNode[] = visibleJobIds.map((jobId) => {
    const job = jobById.get(jobId)
    const angle = jobAngles.get(jobId) ?? 0

    if (!job) {
      return {
        id: jobId,
        kind: 'job' as const,
        name: jobId,
        shortName: pillLabel(jobId),
        position: { x: 0, y: 0 },
        radius: QUIET_JOB_RADIUS,
        tone: 'idle' as const,
        inCycle: false,
        emphasised: false,
        labelSide: 'up' as const,
      }
    }

    const isCyclic = inCycle.has(jobId)
    const isBlocked = job.state === 'BLOCKED'
    const isRunning = job.state === 'RUNNING'

    /*
     * The size is a function of how much the job is involved.
     *
     * The cycle is the biggest thing on the canvas, a blocked job is next,
     * a running job is next, and an idle job is the smallest. The steps
     * between them are wide enough to be seen as a difference.
     */
    const radius = isCyclic
      ? CYCLE_JOB_RADIUS
      : isBlocked
        ? BLOCKED_JOB_RADIUS
        : isRunning
          ? RUNNING_JOB_RADIUS
          : QUIET_JOB_RADIUS

    return {
      id: job.job_id,
      kind: 'job' as const,
      name: job.name,
      shortName: pillLabel(job.name),
      position: {
        x: Math.cos(angle) * JOB_RING_RADIUS * fieldSquash,
        y: Math.sin(angle) * JOB_RING_RADIUS * RING_SQUASH,
      },
      radius,
      tone: isCyclic ? ('cycle' as const) : ('job' as const),
      inCycle: isCyclic,
      emphasised: isCyclic || isBlocked,
      state: job.state,
      activity: activityFor(snapshot, job.job_id),
      labelSide: labelSideFor(
        Math.cos(angle) * JOB_RING_RADIUS * fieldSquash,
        Math.sin(angle) * JOB_RING_RADIUS * RING_SQUASH,
        'job',
      ),
    }
  })

  /*
   * The locks.
   *
   * The locks are placed on the inner ring in a stable order. The ones that
   * are contested are the ones the viewer came to see, so they are spread
   * over the upper arc of the inner ring, where the conflicts are, and the
   * quiet ones sit on the lower arc.
   */
  const wantedResources: string[] = []
  for (const edge of snapshot.wait_edges) {
    if (!wantedResources.includes(edge.resource_id)) {
      wantedResources.push(edge.resource_id)
    }
  }

  const orderedResourceIds = [...resourceIds].filter(
    (id) => showIdle || wantedResources.includes(id),
  )

  /*
   * The full list of locks in the run.
   *
   * The order is the order the locks are defined in, which does not change
   * during a run. The angle of a lock is decided by its place in this
   * list, so a lock never moves around the ring: it changes size and
   * colour when the conflict reaches it, but it stays exactly where it
   * was drawn, which is what lets a viewer follow it through the run.
   *
   * The list that is actually drawn can change — filtering out the idle
   * locks does that — but the slot a lock holds is decided here, so
   * hiding a lock never moves the ones that remain.
   */
  const allResourceIds = [...resourceIds]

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

  /*
   * The angle and the radius each lock sits at.
   *
   * The locks are spread over two rings: the ones the viewer is looking
   * at go on the upper arc of the inner ring, and the ones that are only
   * context go on the lower arc of a tighter ring.
   *
   * Every lock's ring and angle come from its **slot in the run's own
   * order of locks**. The slot never changes, so a lock never moves: it
   * changes size and colour when the conflict reaches it, but it stays
   * exactly where it was drawn, which is what lets a viewer follow it
   * through the run.
   */
  const resourceAngles = new Map<string, number>()
  const resourceRadii = new Map<string, number>()
  {
    /*
     * The two groups of locks.
     *
     * The locks the viewer came to look at are the ones the run fights
     * over. They are spread across the top of the inner ring, where the
     * requests between them and the jobs close into a loop.
     *
     * The locks nobody is waiting for go on the bottom of the outer ring,
     * in the gap between the quiet jobs, where there is nothing else to
     * collide with. Putting them anywhere else put them either in the
     * middle of the deadlock or on top of a quiet job.
     *
     * The split is by **the set of locks the run contends for**, not by
     * what happens to be contended on this tick. That is what keeps a
     * lock in exactly the same place from one tick to the next: it
     * changes size and colour when the conflict reaches it, but it does
     * not move.
     *
     * Both groups keep the order the run defines the locks in, so the
     * angle of a lock inside its group never depends on the size of the
     * other group.
     */
    const upper = allResourceIds.filter((id) =>
      contendedSet.has(id),
    )
    const lower = allResourceIds.filter((id) => !contendedSet.has(id))

    /*
     * The upper arc.
     *
     * It is wide, because a label pill is wider than a lock is and two
     * neighbouring locks whose pills meet would be unreadable.
     */
    const upperSlots = Math.max(upper.length, 1)
    const UPPER_ARC = (150 * Math.PI) / 180
    upper.forEach((id, index) => {
      resourceRadii.set(id, RESOURCE_RING_RADIUS)
      resourceAngles.set(
        id,
        upperSlots === 1
          ? -Math.PI / 2
          : -Math.PI / 2 -
              UPPER_ARC / 2 +
              (index / (upperSlots - 1)) * UPPER_ARC,
      )
    })

    /*
     * The lower arc.
     *
     * It is narrow, so the quiet locks gather in the gap at the bottom of
     * the picture rather than spreading out towards the sides where they
     * would reach the conflict. It stays narrow because a wider arc
     * pushes them out towards the quiet jobs, which sit further out on
     * the job ring.
     */
    const lowerSlots = Math.max(lower.length, 1)
    const LOWER_ARC = (40 * Math.PI) / 180
    lower.forEach((id, index) => {
      resourceRadii.set(id, IDLE_RESOURCE_RING_RADIUS)
      resourceAngles.set(
        id,
        lowerSlots === 1
          ? Math.PI / 2
          : Math.PI / 2 -
              LOWER_ARC / 2 +
              (index / (lowerSlots - 1)) * LOWER_ARC,
      )
    })
  }

  const resources: TopologyNode[] = orderedResourceIds.map((resourceId) => {
    const angle = resourceAngles.get(resourceId) ?? 0
    const radius = resourceRadii.get(resourceId) ?? RESOURCE_RING_RADIUS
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

    return {
      id: resourceId,
      kind: 'resource' as const,
      name: displayName,
      shortName: pillLabel(displayName),
      position: {
        x: Math.cos(angle) * radius * fieldSquash,
        y: Math.sin(angle) * radius * RING_SQUASH,
      },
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
      labelSide: labelSideFor(
        Math.cos(angle) * radius * fieldSquash,
        Math.sin(angle) * radius * RING_SQUASH,
        'resource',
        radius > RESOURCE_RING_RADIUS,
      ),
    }
  })

  const nodeById = new Map<string, TopologyNode>([
    ...jobs.map((job) => [job.id, job] as const),
    ...resources.map((resource) => [resource.id, resource] as const),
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
      fromRadius: from.radius,
      toRadius: to.radius,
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

    const cyclic =
      resource.inCycle &&
      inCycle.has(resource.heldBy)

    edges.push({
      id: `ownership-${resource.id}-${resource.heldBy}`,
      from: resource.position,
      to: holder.position,
      fromRadius: resource.radius,
      toRadius: holder.radius,
      jobId: resource.heldBy,
      resourceId: resource.id,
      relation: 'ownership',
      cyclic,
      emphasised: cyclic,
      activity: resource.activity === 'acquired' ? 'acquired' : undefined,
    })
  }

  /*
   * The bounds.
   *
   * The bounds have to cover the circles and the label pills above them.
   * The pill is wider than the circle and floats away from the centre, so
   * it is what decides how much room the drawing needs on each side.
   */
  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  for (const node of [...jobs, ...resources]) {
    const halfPill = pillWidth(node.shortName) / 2
    const pillOffset = node.radius + 10
    const pillY =
      node.position.y + (node.labelSide === 'down' ? pillOffset : -pillOffset)

    minX = Math.min(minX, node.position.x - halfPill, node.position.x - node.radius)
    maxX = Math.max(maxX, node.position.x + halfPill, node.position.x + node.radius)
    minY = Math.min(minY, node.position.y - node.radius, pillY - 15)
    maxY = Math.max(maxY, node.position.y + node.radius, pillY + 15)
  }

  if (!Number.isFinite(minX)) {
    minX = 0
    minY = 0
    maxX = 0
    maxY = 0
  }

  return {
    jobs,
    resources,
    edges,
    jobRadius: JOB_RING_RADIUS * fieldSquash,
    resourceRadius: RESOURCE_RING_RADIUS * fieldSquash,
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
