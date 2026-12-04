/**
 * Pure layout for the visualization workspace.
 *
 * The workspace has two modes and both are computed here:
 *
 *  1. **Topology** — jobs and resources are both nodes. A job sits in a
 *     column, a resource sits in a lane beside the job column, and a
 *     solid edge means "this job holds this resource". A dashed amber edge
 *     means "this job is waiting for this resource". The contended resource
 *     is the literal thing the jobs fight over, so it is drawn rather than
 *     hidden inside an edge label.
 *
 *  2. **Wait-for graph** — jobs only. A directed edge requester → holder.
 *
 * The layout is deliberately *not* a "focus on the conflict" view. That
 * view was the old behaviour and it had a real failure mode: on a
 * prevention run or a preemption run there is frequently no wait edge at
 * all, so the canvas collapsed to an empty rectangle. Here every job and
 * every resource is always placed, so the acquisition order, the refusals
 * and the releases stay visible on all four policies.
 *
 * All geometry lives here so it can be unit-tested without a browser.
 */

import type { TickSnapshot } from './types.ts'

export interface Point {
  x: number
  y: number
}

export interface JobNode {
  jobId: string
  name: string
  role: string
  priority: number
  state: string
  waitingFor: string | null
  /** Resources the job holds right now. */
  holding: string[]
  position: Point
  width: number
  height: number
  /** Index of the job's step the run is currently on. */
  stepIndex: number
  /** True when the job is part of the current conflict. */
  focused: boolean
  /** True when the job is in the detected deadlock cycle. */
  inCycle: boolean
}

export interface ResourceNode {
  resourceId: string
  name: string
  shortName: string
  kind: string
  owner: string | null
  waiters: string[]
  position: Point
  width: number
  height: number
  contested: boolean
  /** True when the resource belongs to the detected deadlock cycle. */
  inCycle: boolean
}

export interface HoldEdgeShape {
  id: string
  from: Point
  to: Point
  control: Point
  jobId: string
  resourceId: string
}

export interface WaitEdgeShape {
  id: string
  from: Point
  to: Point
  control: Point
  requester: string
  holder: string
  resourceId: string
  resourceName: string
  /** Compact resource name for the chip drawn on the edge. */
  resourceShortName: string
  /** True when this edge belongs to the detected deadlock cycle. */
  cyclic: boolean
  /** True when this edge is part of the current conflict. */
  focused: boolean
}

export interface CanvasLayout {
  /**
   * The bounding box of everything the canvas draws, in user units.
   *
   * The viewport uses this to fit the graph: it is the real extent of the
   * nodes and the edges between them, not a fixed canvas size that only
   * happens to suit one screen size.
   */
  bounds: Bounds
  width: number
  height: number
  jobs: JobNode[]
  resources: ResourceNode[]
  edges: WaitEdgeShape[]
  /** Solid edges: a job holding a resource. */
  holds: HoldEdgeShape[]
  /** Resources that somebody is waiting on right now. */
  contestedResources: string[]
  /** The deadlock cycle, in order, as job ids. */
  cycle: string[]
  /** True when the tick has no conflict at all. */
  quiet: boolean
}

export interface Bounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
  width: number
  height: number
}

/*
 * Node dimensions.
 *
 * The cards are sized to be read at the default fit zoom without the
 * browser's zoom being involved. A job card carries a title, a status
 * line and a priority, so it needs room for three lines of text with
 * breathing space. A resource card carries a glyph, a name and an owner,
 * so it is a little shorter but still wide enough for a full resource
 * name.
 */
export const JOB_WIDTH = 206
export const JOB_HEIGHT = 82
export const RESOURCE_WIDTH = 174
/**
 * The resource card carries a glyph and name, the owner, and — when the
 * resource is contested — a badge on its own line.
 *
 * The three rows are packed tightly so the card still fits inside the
 * 65–80px band a resource node is allowed, and the badge never overlaps
 * the owner line above it.
 */
export const RESOURCE_HEIGHT = 80

/**
 * The room the wait-for ring leaves around each node position.
 *
 * It covers the node card, the arrowhead that lands on the card, and the
 * edge label that sits just outside it. The ring is sized so that nothing
 * it draws has to cross the panel edge.
 */
export const NODE_CLEARANCE = 86

/**
 * Vertical room reserved above the first job row.
 *
 * The narration used to be drawn over the field, so the graph started below
 * it to keep the two from overlapping. The narration is now a strip above
 * the field instead, so the band is no longer needed and the drawing can
 * use the whole height of the field.
 */
const TOP_BAND = 28

/**
 * Height of a single job row.
 *
 * The row is taller than the card, so the wait edges that bow between two
 * rows have somewhere to go without crossing a card.
 */
const ROW_HEIGHT = 124

/**
 * The most cards that are stacked in one column before the block wraps.
 *
 * Three keeps a five-job workload in a two-column block, which is close to
 * the proportions of the wide field the graph is drawn in. A tall single
 * column would have to be scaled down to fit the height of the field, and
 * the text would stop being readable.
 */
const MAX_ROWS = 3

/** Horizontal gap between two columns of job cards. */
const JOB_COLUMN_GAP = 64

/** Horizontal gap between two columns of resource cards. */
const RESOURCE_COLUMN_GAP = 56

/**
 * Horizontal gap between the job column and the resource lane beside it.
 *
 * The gap is wide enough for a hold edge and a wait edge to run side by
 * side without overlapping each other.
 */
const COLUMN_GAP = 108

/** Horizontal gap between the left edge of the layout and the first card. */
const SIDE_BAND = 40

/** Vertical gap below the last card. */
const BOTTOM_BAND = 44

/** How far a wait edge bows away from the straight line between its ends. */
const EDGE_BOW = 46

/**
 * How much deeper each further wait edge from the same job bows.
 *
 * Two edges leaving the same card would otherwise lie on top of each
 * other, and the viewer would only see one of them.
 */
const EDGE_BOW_STEP = 30

/**
 * Split the jobs into the ones that matter right now and the ones that do
 * not.
 *
 * A job is focused when it is waiting for a resource, or when it holds a
 * resource somebody else is waiting for. Those are exactly the jobs whose
 * relationship explains the current tick.
 */
export function splitFocus(snapshot: TickSnapshot): {
  focused: string[]
  secondary: string[]
} {
  const focused = new Set<string>()

  for (const edge of snapshot.wait_edges) {
    focused.add(edge.requester)
    focused.add(edge.holder)
  }
  for (const job of snapshot.jobs) {
    if (job.state === 'BLOCKED' && job.waiting_for) {
      focused.add(job.job_id)
    }
  }

  const secondary: string[] = []
  for (const job of snapshot.jobs) {
    if (!focused.has(job.job_id)) secondary.push(job.job_id)
  }

  return { focused: [...focused], secondary }
}

/**
 * Order the jobs for the topology.
 *
 * The deadlock cycle comes first, in cycle order, because the closed loop is
 * the thing the viewer needs to see. Anything else follows in job order.
 */
export function orderFocus(
  focusedIds: string[],
  cycle: string[],
  allJobIds: string[],
): string[] {
  const focused = new Set(focusedIds)
  const ordered: string[] = []

  for (const jobId of cycle) {
    if (focused.has(jobId) && !ordered.includes(jobId)) ordered.push(jobId)
  }
  for (const jobId of allJobIds) {
    if (focused.has(jobId) && !ordered.includes(jobId)) ordered.push(jobId)
  }
  return ordered
}

/** Map a resource id to a compact label that fits on a chip. */
export function shortResourceName(resourceId: string, name: string): string {
  const cleaned = name.replace(/^(WAL |Log )\s*/i, '').trim()
  if (cleaned && cleaned.length <= 20) return cleaned
  return resourceId
}

/**
 * Lay out the topology.
 *
 * ``cycle`` is the detected deadlock cycle, when there is one. Members of
 * the cycle are placed first, so the closed loop is the first thing read.
 */
export function layout(
  snapshot: TickSnapshot,
  resourceIds: string[],
  resourceNames: Record<string, string>,
  cycle: string[] = [],
  resourceUsers: Record<string, string[]> = {},
  resourceKinds: Record<string, string> = {},
): CanvasLayout {
  const inCycle = new Set(cycle)
  const { focused: focusedIds } = splitFocus(snapshot)

  const jobById = new Map(snapshot.jobs.map((job) => [job.job_id, job]))
  const allJobIds = snapshot.jobs.map((job) => job.job_id)
  const focusOrder = orderFocus(focusedIds, cycle, allJobIds)

  // Every job is placed — the topology shows the whole cluster, not only
  // the conflict. A job that is not in the cycle still sits in the field so
  // the viewer can see it finish.
  const orderedJobIds = [...focusOrder]
  for (const jobId of allJobIds) {
    if (!orderedJobIds.includes(jobId)) orderedJobIds.push(jobId)
  }

  const jobs: JobNode[] = []

  /*
   * The cards are arranged in a block that wraps into columns.
   *
   * A single tall column of five jobs would be far taller than it is wide,
   * which does not suit a wide field: the graph would have to be scaled
   * down to fit the height, leaving empty space at the sides and text too
   * small to read. Wrapping the block instead keeps the whole drawing
   * close to the proportions of the area it is shown in.
   */
  const jobColumns = Math.max(1, Math.ceil(orderedJobIds.length / MAX_ROWS))
  const jobRows = Math.ceil(orderedJobIds.length / jobColumns)

  orderedJobIds.forEach((jobId, index) => {
    const job = jobById.get(jobId)
    if (!job) return
    const column = Math.floor(index / jobRows)
    const row = index % jobRows
    jobs.push({
      jobId: job.job_id,
      name: job.name,
      role: job.role,
      priority: job.priority,
      state: job.state,
      waitingFor: job.waiting_for,
      holding: job.holding,
      stepIndex: job.step_index,
      position: {
        x: SIDE_BAND + JOB_WIDTH / 2 + column * (JOB_WIDTH + JOB_COLUMN_GAP),
        y: TOP_BAND + ROW_HEIGHT * row + ROW_HEIGHT / 2,
      },
      width: JOB_WIDTH,
      height: JOB_HEIGHT,
      focused: focusedIds.includes(job.job_id),
      inCycle: inCycle.has(job.job_id),
    })
  })

  // Resources form a vertical lane to the right of the job column. The
  // lane is placed so a resource sits opposite the job that uses it most,
  // which keeps the hold edges short and mostly horizontal.
  const positionById = new Map(jobs.map((job) => [job.jobId, job.position]))

  const orderedResourceIds: string[] = []
  const seen = new Set<string>()
  for (const id of [...resourceIds, ...Object.keys(resourceUsers)]) {
    if (seen.has(id)) continue
    seen.add(id)
    orderedResourceIds.push(id)
  }

  /*
   * The resource lane sits to the right of the job block and wraps into
   * columns of its own, so a workload with many resources does not turn
   * into one very tall column either.
   */
  const resourceColumns = Math.max(1, Math.ceil(orderedResourceIds.length / MAX_ROWS))
  const resourceRows = Math.ceil(orderedResourceIds.length / resourceColumns)
  const laneX =
    SIDE_BAND +
    jobColumns * JOB_WIDTH +
    (jobColumns - 1) * JOB_COLUMN_GAP +
    COLUMN_GAP +
    RESOURCE_WIDTH / 2

  /*
   * The resource lane is packed into fixed slots so two resources can never
   * overlap. The slot list covers the whole grid of the block, so the
   * lane never runs past the bottom of the drawing.
   */
  const slotCount = Math.max(resourceColumns * resourceRows, 1)
  const slotY = (index: number) => TOP_BAND + ROW_HEIGHT * index + ROW_HEIGHT / 2

  /*
   * A resource is placed on the row of the job that is waiting for it.
   *
   * That is the job whose edge matters most, because the wait edge is what
   * shows the conflict. Putting the resource on the same row makes that
   * edge a short, nearly horizontal hop, and keeps the edges from crossing
   * one another in the gutter between the two blocks.
   *
   * When a resource has no waiter, it goes on the row of the job that
   * holds it, so the hold edge is short instead.
   */
  const takenSlots = new Set<number>()
  const resourceSlot = new Map<string, number>()

  const preferredSlot = (resourceId: string): number => {
    const waiters = snapshot.wait_edges
      .filter((edge) => edge.resource_id === resourceId)
      .map((edge) => edge.requester)

    // A waiter matters more than a holder: the wait edge is the one that
    // shows the conflict.
    const candidates = waiters.length
      ? waiters
      : [snapshot.ownership[resourceId] ?? null]

    let best = -1
    let bestDistance = Infinity
    for (const jobId of candidates) {
      if (!jobId) continue
      const jobY = positionById.get(jobId)?.y
      if (jobY === undefined) continue
      for (let slot = 0; slot < slotCount; slot += 1) {
        // Only the slots in the first column sit in the lane the job is in;
        // the rest are a column further along.
        if (Math.floor(slot / resourceRows) !== 0) continue
        const distance = Math.abs(slotY(slot % resourceRows) - jobY)
        if (distance < bestDistance) {
          bestDistance = distance
          best = slot
        }
      }
    }
    return best
  }

  for (const resourceId of orderedResourceIds) {
    const preferred = preferredSlot(resourceId)
    let slot = preferred
    if (slot === -1 || takenSlots.has(slot)) {
      slot = -1
      for (let candidate = 0; candidate < slotCount; candidate += 1) {
        if (!takenSlots.has(candidate)) {
          slot = candidate
          break
        }
      }
    }
    if (slot === -1) slot = takenSlots.size
    takenSlots.add(slot)
    resourceSlot.set(resourceId, slot)
  }

  const resources: ResourceNode[] = orderedResourceIds.map((resourceId) => {
    const owner = snapshot.ownership[resourceId] ?? null
    const waiters = snapshot.wait_edges
      .filter((edge) => edge.resource_id === resourceId)
      .map((edge) => edge.requester)
      .filter((jobId) => jobId !== owner)

    const slot = resourceSlot.get(resourceId) ?? 0
    const column = Math.floor(slot / resourceRows)
    const row = slot % resourceRows

    return {
      resourceId,
      name: resourceNames[resourceId] ?? resourceId,
      shortName: shortResourceName(resourceId, resourceNames[resourceId] ?? resourceId),
      kind: resourceKinds[resourceId] ?? 'mutex',
      owner,
      waiters,
      position: {
        x: laneX + column * (RESOURCE_WIDTH + RESOURCE_COLUMN_GAP),
        y: slotY(row),
      },
      width: RESOURCE_WIDTH,
      height: RESOURCE_HEIGHT,
      contested: owner !== null && waiters.length > 0,
      inCycle: inCycle.has(owner ?? '') || waiters.some((jobId) => inCycle.has(jobId)),
    }
  })

  // Hold edges: a job that holds a resource.
  const holds: HoldEdgeShape[] = []
  for (const job of jobs) {
    for (const resourceId of job.holding) {
      const resource = resources.find((item) => item.resourceId === resourceId)
      if (!resource) continue
      const from = {
        x: job.position.x + job.width / 2,
        y: job.position.y,
      }
      const to = {
        x: resource.position.x - resource.width / 2,
        y: resource.position.y,
      }
      holds.push({
        id: `hold-${job.jobId}-${resourceId}`,
        from,
        to,
        /*
         * The hold edge bows gently downwards while the wait edge bows
         * upwards. The two kinds of relationship therefore never run
         * through each other in the same corridor, and a viewer can tell
         * them apart by the shape as well as by the colour.
         */
        control: {
          x: (from.x + to.x) / 2,
          y: (from.y + to.y) / 2 + 26,
        },
        jobId: job.jobId,
        resourceId,
      })
    }
  }

  // Wait edges: a job waiting on a resource, drawn to the *resource* rather
  // than to the holder. The holder is named on the edge, because the point
  // of the edge is "you want this, and this is who has it".
  //
  // Each job that waits on more than one resource gets its own depth, so
  // two edges leaving the same card never run on top of each other.
  const waitDepth = new Map<string, number>()

  const edges: WaitEdgeShape[] = snapshot.wait_edges.map((edge, index) => {
    const requester = positionById.get(edge.requester)
    const resource = resources.find((item) => item.resourceId === edge.resource_id)
    const jobNode = jobs.find((item) => item.jobId === edge.requester)
    const from = requester ?? { x: 0, y: 0 }
    const to = resource
      ? { x: resource.position.x - resource.width / 2, y: resource.position.y }
      : { x: laneX, y: from.y }

    /*
     * The wait edge leaves the job card at its right edge and arrives at the
     * left edge of the resource card, so neither end is hidden underneath a
     * card. It bows upwards, which keeps parallel edges apart and stops
     * them from running through the text of a card.
     */
    const startX = jobNode ? jobNode.position.x + jobNode.width / 2 : from.x

    /*
     * The bow is deeper for each further edge from the same job, and the
     * edges are also spread over their own depth so that two edges from
     * different jobs crossing the same gutter do not overlap.
     */
    const depth = waitDepth.get(edge.requester) ?? 0
    waitDepth.set(edge.requester, depth + 1)
    const bow = EDGE_BOW + depth * EDGE_BOW_STEP

    return {
      id: `${edge.requester}-${edge.holder}-${index}`,
      from: { x: startX, y: from.y },
      to,
      control: {
        x: (startX + to.x) / 2,
        y: (from.y + to.y) / 2 - bow,
      },
      requester: edge.requester,
      holder: edge.holder,
      resourceId: edge.resource_id,
      resourceName: resourceNames[edge.resource_id] ?? edge.resource_id,
      resourceShortName: shortResourceName(
        edge.resource_id,
        resourceNames[edge.resource_id] ?? edge.resource_id,
      ),
      cyclic: inCycle.has(edge.requester) && inCycle.has(edge.holder),
      focused: focusedIds.includes(edge.requester) && focusedIds.includes(edge.holder),
    }
  })

  /*
   * The extent of the drawing, measured from the geometry rather than
   * assumed.
   *
   * A card is a rectangle, so its four corners are considered; an edge is
   * a curve, so its control point is considered as well, because a bowed
   * edge can reach past the cards it joins. The result is the true
   * bounding box of everything on the field, which is what the viewport
   * fits. Hard-coding a canvas size would only ever suit one screen.
   */
  const bounds = measureBounds(jobs, resources, edges, holds)

  /*
   * The canvas size and the bounds answer different questions.
   *
   * The canvas size is the area the drawing occupies, measured from the
   * origin, which is what tells a caller whether a card is inside the
   * drawing at all. The bounds are the true extent of the geometry, and
   * that is what the viewport fits and scales.
   */
  const width = Math.max(bounds.maxX, 0)
  const height = Math.max(bounds.maxY, 0)

  return {
    bounds,
    width,
    height,
    jobs,
    resources,
    edges,
    holds,
    contestedResources: resources
      .filter((resource) => resource.contested)
      .map((resource) => resource.resourceId),
    cycle: [...cycle],
    quiet: focusedIds.length === 0 && edges.length === 0,
  }
}

/**
 * Measure the true extent of everything the canvas draws.
 *
 * Every node contributes its four corners and every edge contributes its
 * control point, because a quadratic curve bulges away from the straight
 * line between its endpoints. The result is padded so the arrowheads and
 * the badges on the card edges are not clipped.
 */
export function measureBounds(
  jobs: JobNode[],
  resources: ResourceNode[],
  edges: WaitEdgeShape[],
  holds: HoldEdgeShape[],
): Bounds {
  let minX = Number.POSITIVE_INFINITY
  let minY = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxY = Number.NEGATIVE_INFINITY

  const include = (x: number, y: number) => {
    minX = Math.min(minX, x)
    minY = Math.min(minY, y)
    maxX = Math.max(maxX, x)
    maxY = Math.max(maxY, y)
  }

  for (const node of [...jobs, ...resources]) {
    const halfWidth = node.width / 2
    const halfHeight = node.height / 2
    include(node.position.x - halfWidth, node.position.y - halfHeight)
    include(node.position.x + halfWidth, node.position.y - halfHeight)
    include(node.position.x - halfWidth, node.position.y + halfHeight)
    include(node.position.x + halfWidth, node.position.y + halfHeight)
  }

  for (const edge of [...edges, ...holds]) {
    include(edge.from.x, edge.from.y)
    include(edge.to.x, edge.to.y)
    include(edge.control.x, edge.control.y)
  }

  if (!Number.isFinite(minX)) {
    // Nothing was drawn. The field still needs a sensible extent.
    return { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }
  }

  /*
   * The "IN CYCLE" badge sits above its card, so the cards need headroom.
   * The padding also keeps the arrowheads and the edge travellers from
   * being clipped by the edge of the field.
   */
  const PAD = 26
  const left = minX - PAD
  const top = minY - PAD
  const right = maxX + PAD
  const bottom = maxY + PAD + BOTTOM_BAND

  return {
    minX: left,
    minY: top,
    maxX: right,
    maxY: bottom,
    width: right - left,
    height: bottom - top,
  }
}

/**
 * A wait-for cycle found in a single frame.
 *
 * The jobs are the members of the loop, in order, and the edges are the
 * links between them as `[from, to, resourceId]`.
 */
export interface CycleFrame {
  /** The jobs in the loop, in the order the loop closes. */
  jobs: string[]
  /** The links between the jobs, as `[from, to, resourceId]`. */
  edges: Array<[string, string, string]>
}

/**
 * Find the wait-for chain that closes on itself.
 *
 * The engine has already detected the cycle, but the narration derives it
 * from the snapshot's own edges so it stays correct for any tick and any
 * policy. Returns the ordered chain of jobs, or an empty cycle when no
 * cycle exists.
 *
 * This lives here rather than in `narrate.ts` because the cycle is a fact
 * about the layout of the frame, not about how it is described: the drawer
 * marks the same jobs, and the two must never disagree about which jobs are
 * in the loop.
 */
export function findCycleFrameInSnapshot(snapshot: TickSnapshot): CycleFrame {
  const outgoing = new Map<string, Array<{ holder: string; resourceId: string }>>()
  for (const edge of snapshot.wait_edges) {
    const list = outgoing.get(edge.requester) ?? []
    list.push({ holder: edge.holder, resourceId: edge.resource_id })
    outgoing.set(edge.requester, list)
  }

  // Depth-first search for a path that returns to a job already on the stack.
  // ``visited`` only guards against re-exploring finished branches; the
  // cycle itself is detected by the stack check.
  const visited = new Set<string>()
  const stack: string[] = []
  /** Index into ``stack`` where the detected cycle starts, or -1. */
  let cycleStart = -1

  const search = (jobId: string): boolean => {
    const onStack = stack.indexOf(jobId)
    if (onStack !== -1) {
      cycleStart = onStack
      return stack.length - onStack > 1
    }
    if (visited.has(jobId)) return false

    visited.add(jobId)
    stack.push(jobId)

    for (const next of outgoing.get(jobId) ?? []) {
      if (search(next.holder)) return true
    }

    stack.pop()
    return false
  }

  for (const job of snapshot.jobs) {
    cycleStart = -1
    if (search(job.job_id) && cycleStart !== -1) {
      const cycleJobs = stack.slice(cycleStart)
      // Rebuild the edge list for just the cycle.
      const edges: Array<[string, string, string]> = []
      for (let index = 0; index < cycleJobs.length; index += 1) {
        const from = cycleJobs[index]
        const to = cycleJobs[(index + 1) % cycleJobs.length]
        const match = snapshot.wait_edges.find(
          (edge) => edge.requester === from && edge.holder === to,
        )
        if (match) edges.push([from, to, match.resource_id])
      }
      return { jobs: cycleJobs, edges }
    }
  }

  return { jobs: [], edges: [] }
}

/**
 * Normalise a deadlock cycle to its distinct members.
/**
 * Normalise a deadlock cycle to its distinct members.
 *
 * The engine records a cycle as a closed chain — the first job is repeated
 * at the end to show where the loop closes. Drawing that chain verbatim
 * would place the same job on the canvas twice, so the repeat is dropped
 * here and the loop is closed by the edge instead.
 */
export function normaliseCycle(cycle: string[]): string[] {
  if (cycle.length > 1 && cycle[0] === cycle[cycle.length - 1]) {
    return cycle.slice(0, -1)
  }
  return cycle
}

/**
 * Parse the cycle the engine recorded into a list of job ids.
 *
 * The engine stores the cycle as a JSON string. A malformed value yields an
 * empty list rather than an exception, so a bad record cannot break the
 * replay.
 */
export function parseCycle(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    const ids = parsed.filter((value): value is string => typeof value === 'string')
    return normaliseCycle(ids)
  } catch {
    return []
  }
}

/**
 * Parse the locks the recorded deadlock was over into a list of resource ids.
 *
 * The engine stores these the same way it stores the cycle: as a JSON
 * string, so `'["log-1", "log-3", "log-2"]'`. Splitting that on commas
 * instead of parsing it leaves the quotes and the brackets attached to
 * every id, so none of them match a lock and the map quietly falls back to
 * treating every lock as context.
 *
 * A malformed value yields an empty list rather than an exception, so a bad
 * record cannot break the replay.
 */
export function parseCycleResources(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((value): value is string => typeof value === 'string')
  } catch {
    return []
  }
}

/**
 * Find the frame in which a deadlock cycle is best visible.
 *
 * The tick the engine *detects* a deadlock on is not always the frame that
 * shows it. Under detect-and-recover the incident is recorded and the victim
 * is cancelled in the same step, so the snapshot for that tick has already
 * been recovered and carries no wait edges at all.
 *
 * A cycle does not have to be complete in a single frame either. The engine
 * forms it from the live wait graph, which changes as the jobs take their
 * turns, so the closing edge of the loop may belong to an earlier frame
 * than the other two.
 *
 * This therefore scores each frame by how many of the cycle's edges it
 * shows and returns the frame that shows the most. The search is anchored
 * on the detection tick, because a run can form the same loop again much
 * later, and the frame the user wants is the one the incident refers to.
 * Where several frames show the same number of edges, the one closest to
 * the detection tick wins, so the frame sits where the incident happened
 * rather than at some later recurrence of the same loop.
 *
 * It returns null when no frame shows any of the cycle, which leaves the
 * caller free to fall back to the detection tick.
 */
export function findCycleFrame(
  snapshots: TickSnapshot[],
  cycle: string[],
  nearTick?: number,
): number | null {
  if (cycle.length < 2 || snapshots.length === 0) return null

  /**
   * How far from the detection tick a frame may be and still be considered.
   *
   * The cycle forms within a couple of turns of the detection tick, so the
   * window is wide enough to reach the frames just before it but narrow
   * enough not to reach an unrelated occurrence of the same loop later in
   * the run.
   */
  const WINDOW = 5

  let bestTick: number | null = null
  let bestCount = 0
  let bestDistance = Number.POSITIVE_INFINITY

  for (const snapshot of snapshots) {
    // Without an anchor every frame is equally near, so the distance is
    // taken from the tick itself and the latest frame wins a tie.
    const distance =
      nearTick === undefined ? -snapshot.tick : Math.abs(snapshot.tick - nearTick)
    if (nearTick !== undefined && distance > WINDOW) continue

    const count = countCycleEdges(snapshot, cycle)
    if (count === 0) continue

    // More edges beats fewer. On a tie, the frame closest to the detection
    // tick wins.
    if (
      count > bestCount ||
      (count === bestCount && distance < bestDistance)
    ) {
      bestCount = count
      bestDistance = distance
      bestTick = snapshot.tick
    }
  }

  return bestTick
}

/**
 * Count the edges of a cycle that a single frame shows.
 *
 * An edge counts when the frame records it as a wait edge or when one of
 * its jobs records that it is waiting for the other. The engine forms a
 * cycle from the live wait graph, which changes as the jobs take their
 * turns, so the closing edge of a loop is often missing from the frame
 * that shows the other two.
 */
export function countCycleEdges(snapshot: TickSnapshot, cycle: string[]): number {
  if (cycle.length < 2) return 0

  const expected = new Set<string>()
  for (const from of cycle) {
    for (const to of cycle) {
      if (from !== to) expected.add(edgeKey(from, to))
    }
  }

  const seen = new Set<string>()
  for (const edge of snapshot.wait_edges) {
    const key = edgeKey(edge.requester, edge.holder)
    if (expected.has(key)) seen.add(key)
  }
  for (const job of snapshot.jobs) {
    if (job.waiting_for === null) continue
    const key = edgeKey(job.job_id, job.waiting_for)
    if (expected.has(key)) seen.add(key)
  }
  return seen.size
}

/** A key that identifies one directed edge between two jobs. */
function edgeKey(requester: string, holder: string): string {
  return `${requester}>${holder}`
}

/**
 * Lay out the wait-for graph.
 *
 * Jobs are arranged on a ring so a closed cycle reads as a closed ring.
 * The graph is drawn even when it has no edges: the jobs are still placed
 * and labelled, so the viewer sees the cluster rather than a blank panel.
 *
 * The area the graph is drawn in is measured, not assumed, and the ring is
 * laid out on an ellipse that matches that area. A square ring letterboxed
 * into a wide panel would leave a third of the field empty on each side;
 * the ellipse uses the width that is actually there while keeping the ring
 * centred and the nodes evenly spread around it.
 */
export function layoutWaitForGraph(
  snapshot: TickSnapshot,
  cycle: string[] = [],
  size = 460,
  width = size,
  height = size,
  nodeRadius = NODE_CLEARANCE,
): {
  size: number
  width: number
  height: number
  positions: Map<string, Point>
  order: string[]
} {
  const jobIds = snapshot.jobs.map((job) => job.job_id)
  const closedCycle = normaliseCycle(cycle)

  /*
   * The room each node position keeps around it.
   *
   * This is the node card itself plus the arrowhead that lands on it and
   * the edge label that sits just outside it. It is taken from the radius
   * the cards are actually drawn at, so the ring is sized for the cards
   * that appear rather than for a card of an assumed size.
   */
  const clearance = nodeRadius + 28

  // Cycle members come first, in cycle order, so the ring they form is
  // contiguous and the closing edge is unambiguous.
  const ordered = closedCycle.filter((id) => jobIds.includes(id))
  for (const id of jobIds) {
    if (!ordered.includes(id)) ordered.push(id)
  }

  const centerX = width / 2
  const centerY = height / 2
  /*
   * The radii leave room for the node card around each position, for the
   * arrowheads that land on the cards, and for the edge labels that sit
   * just outside the ring. A tighter ring would crowd the arrows into the
   * middle, which is exactly where the interesting part of a cycle is.
   *
   * The vertical radius is capped by the height, because the ring has to
   * fit above and below the cards. The horizontal radius follows the
   * width, so a wide panel is used rather than left empty.
   *
   * The horizontal radius is also capped so that neighbouring cards on the
   * ring cannot touch. The two neighbours of a node are the ones that
   * close in on it, and the distance between them scales with the radius
   * and the number of jobs on the ring. Capping the elongation against
   * that distance keeps the cards apart however wide the panel is.
   */
  const count = Math.max(ordered.length, 1)
  /*
   * The radii of the ring.
   *
   * Each radius is bounded by the space there is on its own axis, so that
   * the node cards around the ring stay inside the drawing. The card is a
   * circle of `clearance` around its position, so the radius of the
   * ring can be at most half the axis minus that card radius.
   *
   * The two axes are bounded separately, because the panel is usually not
   * square. A ring that is as wide as the panel allows and as tall as the
   * panel allows is an ellipse that uses the field, where a ring whose
   * width is taken from its height is a narrow column in a wide panel and
   * leaves most of the field empty.
   */
  const radiusY = Math.max(0, Math.min(height * 0.42, height / 2 - clearance))
  const positions = new Map<string, Point>()

  /*
   * The position of each job on an ellipse of the given radii.
   *
   * The first job sits at the top, so a cycle reads clockwise from the
   * top of the ring rather than starting from an arbitrary side.
   */
  const place = (radiusX: number) =>
    ordered.map((jobId, index) => {
      const angle = (index / count) * Math.PI * 2 - Math.PI / 2
      return {
        jobId,
        point: {
          x: centerX + radiusX * Math.cos(angle),
          y: centerY + radiusY * Math.sin(angle),
        },
      }
    })

  /*
   * The widest the ring may be while the cards on it stay apart.
   *
   * The ring is an ellipse, so the distance between two neighbouring
   * cards depends on both radii and cannot be read off a circle's chord.
   * Rather than approximate it, the widest radius that keeps every pair
   * of cards apart is found directly: the radius is reduced until the
   * closest pair of cards is far enough apart.
   *
   * Two cards of the node radius need to be twice the node radius apart
   * before they touch, and a little more than that so the arrowheads
   * between them have somewhere to go.
   */
  const minimumSeparation = clearance * 2 + 8
  const closestPair = (radiusX: number) => {
    const points = place(radiusX).map((entry) => entry.point)
    let closest = Infinity
    for (let i = 0; i < points.length; i += 1) {
      for (let j = i + 1; j < points.length; j += 1) {
        const distance = Math.hypot(
          points[i].x - points[j].x,
          points[i].y - points[j].y,
        )
        if (distance < closest) closest = distance
      }
    }
    return closest
  }

  /*
   * The horizontal radius is bounded by the width on its own, so a wide
   * panel is used rather than left empty.
   *
   * The separation search below is the other guard on it: as the ring
   * widens, the cards at the top and the bottom move towards each other
   * horizontally, and they must not touch. That search is what decides
   * how wide the ring may actually get, and it is done against the real
   * geometry rather than against a guess.
   */
  const maxRadiusX = Math.max(
    0,
    Math.min(width * 0.42, width / 2 - clearance),
  )
  let radiusX = maxRadiusX
  if (count > 1 && closestPair(radiusX) < minimumSeparation) {
    // Narrow the ring until the cards fit, then take a little back off so
    // the edges between them are not pinched.
    let low = 0
    let high = radiusX
    for (let step = 0; step < 40; step += 1) {
      const middle = (low + high) / 2
      if (closestPair(middle) >= minimumSeparation) low = middle
      else high = middle
    }
    radiusX = low
  }

  for (const { jobId, point } of place(radiusX)) {
    positions.set(jobId, point)
  }

  return { size, width, height, positions, order: ordered }
}

/**
 * Blend two snapshots for smooth playback.
 *
 * Ownership is interpolated so a resource visibly changes hands between
 * ticks; everything else snaps, because job state is discrete and tweening
 * it would misrepresent the simulation.
 */
export function interpolate(
  from: TickSnapshot,
  to: TickSnapshot,
  alpha: number,
): TickSnapshot {
  const clamped = Math.min(Math.max(alpha, 0), 1)
  const ownership: Record<string, string | null> = {}

  const resourceIds = new Set([
    ...Object.keys(from.ownership),
    ...Object.keys(to.ownership),
  ])

  for (const resourceId of resourceIds) {
    const a = from.ownership[resourceId] ?? null
    const b = to.ownership[resourceId] ?? null
    // Only a hand-off animates; otherwise the owner is whatever the target
    // snapshot says.
    ownership[resourceId] = a === b ? b : clamped < 0.5 ? a : b
  }

  return {
    tick: to.tick,
    policy: to.policy,
    jobs: to.jobs,
    ownership,
    wait_edges: to.wait_edges,
    events: to.events,
  }
}
