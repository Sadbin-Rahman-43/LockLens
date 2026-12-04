/**
 * The wait-for graph: jobs only, and the directed edges between them.
 *
 * A node is a job, an edge is "this job waits for that job", and a cycle
 * is a closed ring. The graph is the formal statement of the deadlock, so
 * it shares the topology's palette exactly: the same job is the same
 * colour, and a cycle edge is the same red dash.
 *
 * The panel never renders an empty rectangle. With no edges it shows the
 * cluster's jobs arranged in a ring with an explicit statement of why
 * there is nothing to draw — an acyclic wait-for graph is the proof that a
 * policy is working.
 */

import { useLayoutEffect, useMemo, useRef, useState } from 'react'

import { layoutWaitForGraph } from '../layout'
import { FIELD, FIELD_SEMANTIC, jobColor, stateColor } from '../tokens'
import type { TickSnapshot } from '../types'

interface Props {
  snapshot: TickSnapshot | null
  jobIds: string[]
  jobNames: Record<string, string>
  cycle: string[]
  /**
   * Dim the jobs that are not part of the conflict.
   *
   * The wait-for graph has one job per node, so a job that is neither in
   * the cycle nor blocked is context. Dimming leaves it readable but
   * makes it recede, so the cycle is the part the eye lands on.
   */
  emphasis?: boolean
  /** Remove the jobs that are not part of the conflict. */
  hideUnrelated?: boolean
  /** The node the viewer has selected, so it can be marked. */
  selected?: string | null
  /** Called when a node is clicked, for the detail panel. */
  onSelect?: (nodeId: string | null) => void
}

/**
 * The point on a quadratic curve that is furthest from the obstacles.
 *
 * The curve is sampled and the point with the greatest clearance from
 * every obstacle is chosen. Points that fall inside an obstacle score
 * nothing, so a label can never be placed on a node card. Among the
 * clear points the one nearest the middle of the curve is preferred, so
 * the label stays on the edge rather than drifting to its far end.
 */
function clearestPointOnCurve(
  start: { x: number; y: number },
  control: { x: number; y: number },
  end: { x: number; y: number },
  obstacles: Array<{ x: number; y: number; r: number }>,
): { x: number; y: number } {
  const SAMPLES = 40
  let best = { x: start.x, y: start.y }
  let bestScore = -Infinity

  for (let index = 1; index < SAMPLES; index += 1) {
    const t = index / SAMPLES
    const inverse = 1 - t
    const point = {
      x:
        inverse * inverse * start.x +
        2 * inverse * t * control.x +
        t * t * end.x,
      y:
        inverse * inverse * start.y +
        2 * inverse * t * control.y +
        t * t * end.y,
    }

    // The clearance is the distance to the nearest obstacle edge.
    let clearance = Infinity
    for (const obstacle of obstacles) {
      const distance = Math.hypot(point.x - obstacle.x, point.y - obstacle.y)
      clearance = Math.min(clearance, distance - obstacle.r)
    }

    if (clearance <= 0) continue

    // Prefer a clear point, and among those the one closest to the middle
    // of the curve.
    const score = clearance * 10 - Math.abs(t - 0.5)
    if (score > bestScore) {
      bestScore = score
      best = point
    }
  }

  return best
}

/**
 * The radius of a job's node in the wait-for graph.
 *
 * The node is a card, not a dot, so the job name and its state can be
 * read without the browser's zoom being involved. It grows with the ring
 * so that a large panel gets large cards, but it never grows so far that
 * the cards start to crowd one another.
 */
const NODE_RADIUS = 58
const MAX_NODE_RADIUS = 76

/**
 * The smallest space the graph is drawn in.
 *
 * The ring needs room for the cards around it, and on a short panel there
 * is not enough of it. The drawing is held to this size and then scaled
 * down to fit the panel, so the graph is always whole rather than cropped.
 */
const MIN_DRAW_SIDE = 460

/**
 * The node radius for a ring of the given size.
 *
 * The card has to carry a job name and a state line, so it is never
 * smaller than the base radius, and never so large that two neighbouring
 * cards on the ring touch.
 */
function nodeRadius(ringSize: number): number {
  return Math.min(MAX_NODE_RADIUS, Math.max(NODE_RADIUS, Math.round(ringSize * 0.11)))
}

/**
 * The size of a job name, so it fits inside its card.
 *
 * A job name is set in the middle of the circle, and the longest one in the
 * graph has to fit within the circle's width. The name is measured rather
 * than guessed, so a short name keeps its size and a long one is reduced
 * to fit instead of running out past the edge of the card.
 */
const LABEL_MAX_FONT = 22
const LABEL_MIN_FONT = 13

/**
 * Measure the width of a string in the label's typeface.
 *
 * The measurement is done once per string and cached, because the same
 * job names are laid out on every tick.
 */
const labelWidthCache = new Map<string, number>()

function measureLabel(text: string, fontSize: number): number {
  const key = `${fontSize}:${text}`
  const cached = labelWidthCache.get(key)
  if (cached !== undefined) return cached

  let width = text.length * fontSize * 0.56
  if (typeof document !== 'undefined') {
    const canvas = getMeasurementCanvas()
    if (canvas) {
      const context = canvas.getContext('2d')
      if (context) {
        context.font = `700 ${fontSize}px sans-serif`
        width = context.measureText(text).width
      }
    }
  }
  labelWidthCache.set(key, width)
  return width
}

let measurementCanvas: HTMLCanvasElement | null = null

function getMeasurementCanvas(): HTMLCanvasElement | null {
  if (measurementCanvas) return measurementCanvas
  if (typeof document === 'undefined') return null
  measurementCanvas = document.createElement('canvas')
  return measurementCanvas
}

/**
 * The font size for a job name that has to fit inside a card of the given
 * radius.
 *
 * The name is given the largest size it can take while still fitting
 * inside the card, up to the size the label is normally set at.
 */
function labelFontSize(text: string, radius: number): number {
  // The card is a circle, so the widest a centred name can be is the
  // chord across it, a little less than its diameter.
  const available = radius * 1.85
  const natural = measureLabel(text, LABEL_MAX_FONT)
  if (natural <= available) return LABEL_MAX_FONT

  const scaled = Math.floor((LABEL_MAX_FONT * available) / natural)
  return Math.max(LABEL_MIN_FONT, scaled)
}

/**
 * The room two edge labels need between them.
 *
 * The labels name the resource each edge is waiting on, and they are set
 * at 13px, so two of them need about that much room to be read as two.
 */
const LABEL_CLEARANCE = 42

/**
 * Half the width of an edge label.
 *
 * A label is centred on its point, so half of its width is what sticks
 * out on either side. It is used to hold the labels inside the drawing.
 */
const LABEL_HALF_WIDTH = 34

/**
 * Keep the edge labels from sitting on top of each other.
 *
 * Two edges that meet in the middle of the ring both want the clearest
 * spot on their own edge, and those spots can be almost the same place.
 * The labels are pushed apart along the line that joins them, which keeps
 * each one beside its own edge.
 *
 * Pushing a label can take it off the edge of the drawing, so the result
 * is held inside it. A label that has been moved back to the edge is
 * still beside its edge, and it is inside the panel rather than clipped
 * by it.
 */
function separateLabels<T extends { labelX: number; labelY: number }>(
  entries: T[],
  bounds?: { width: number; height: number },
): T[] {
  const result = entries.map((entry) => ({ ...entry }))

  for (let i = 0; i < result.length; i += 1) {
    for (let j = i + 1; j < result.length; j += 1) {
      const a = result[i]
      const b = result[j]
      const dx = b.labelX - a.labelX
      const dy = b.labelY - a.labelY
      const distance = Math.hypot(dx, dy)
      if (distance >= LABEL_CLEARANCE) continue

      /*
       * Labels that are almost exactly on top of each other have no
       * direction to be pushed apart in, so a horizontal one is given
       * to them and they are moved side by side.
       */
      const unitX = distance < 0.001 ? 1 : dx / distance
      const unitY = distance < 0.001 ? 0 : dy / distance
      const push = (LABEL_CLEARANCE - distance) / 2

      a.labelX -= unitX * push
      a.labelY -= unitY * push
      b.labelX += unitX * push
      b.labelY += unitY * push
    }
  }

  if (!bounds) return result

  /*
   * The labels are held inside the drawing.
   *
   * A label is wider than it is tall, so it is held in by half of its
   * width at each side rather than by its centre alone.
   */
  const margin = LABEL_HALF_WIDTH
  for (const entry of result) {
    entry.labelX = Math.min(
      Math.max(entry.labelX, margin),
      Math.max(margin, bounds.width - margin),
    )
    entry.labelY = Math.min(
      Math.max(entry.labelY, margin),
      Math.max(margin, bounds.height - margin),
    )
  }

  return result
}

export function WaitForGraph({
  snapshot,
  jobIds,
  jobNames,
  cycle,
  emphasis = true,
  hideUnrelated = false,
  selected = null,
  onSelect,
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null)
  const [area, setArea] = useState({ width: 560, height: 560 })

  /*
   * The graph is laid out in a space of its own, and then scaled into the
   * panel it is shown in.
   *
   * The space it is laid out in is sized so that the ring and the cards
   * on it are the size they are meant to be, whatever the panel happens
   * to measure. The SVG then fits that space into the panel, the same way
   * the topology map fits its graph, so a short panel shows a smaller
   * picture rather than a cropped one.
   *
   * The panel is still measured, because the space the graph is laid out
   * in follows the shape of the panel: a wide panel is used rather than
   * letterboxed with a third of the field empty on each side.
   */
  useLayoutEffect(() => {
    const element = containerRef.current
    if (!element) return

    const measure = () => {
      const rect = element.getBoundingClientRect()
      if (rect.width === 0 || rect.height === 0) return
      // The padding is part of the element, so the content box is smaller.
      const style = window.getComputedStyle(element)
      const width =
        rect.width -
        parseFloat(style.paddingLeft || '0') -
        parseFloat(style.paddingRight || '0')
      const height =
        rect.height -
        parseFloat(style.paddingTop || '0') -
        parseFloat(style.paddingBottom || '0')
      if (width <= 0 || height <= 0) return
      setArea({ width: Math.round(width), height: Math.round(height) })
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])

  /*
   * The radius the cards are drawn at, worked out before the ring is laid
   * out, so the ring is sized for the cards that will appear on it.
   */
  const cardRadius = nodeRadius(Math.min(area.width, area.height))

  /*
   * The space the graph is drawn in.
   *
   * It is the panel's shape, held to a minimum so that the ring always
   * has room for the cards around it. When the panel is smaller than that
   * minimum the drawing is scaled down to fit rather than cropped.
   */
  const drawSpace = useMemo(() => {
    const minSide = MIN_DRAW_SIDE
    const width = Math.max(area.width, minSide)
    const height = Math.max(area.height, minSide)
    return { width, height }
  }, [area])

  const graph = useMemo(
    () =>
      snapshot
        ? layoutWaitForGraph(
            snapshot,
            cycle,
            drawSpace.height,
            drawSpace.width,
            drawSpace.height,
            cardRadius,
          )
        : null,
    [snapshot, cycle, drawSpace, cardRadius],
  )

  if (!snapshot || !graph) {
    return (
      <div className="graph-empty">
        <p className="canvas-empty-title">No simulation loaded</p>
        <p className="canvas-empty-copy">
          Run a policy to see the wait-for graph: one node per job, one
          arrow per blocked request.
        </p>
      </div>
    )
  }

  const inCycle = new Set(cycle)
  const hasEdges = snapshot.wait_edges.length > 0
  const radius = cardRadius

  /*
   * The edges, worked out before they are drawn.
   *
   * The geometry of an edge and the place its label sits are decided
   * together, because the labels have to be kept off each other and that
   * cannot be done one edge at a time: two edges that meet in the middle
   * of the ring both want the same clear spot.
   */
  const edges = useMemo(() => {
    if (!graph) return []
    const laid = snapshot.wait_edges.map((edge) => {
      const from = graph.positions.get(edge.requester)
      const to = graph.positions.get(edge.holder)
      if (!from || !to) return null

      /*
       * The edge is trimmed back to the rim of each node card, so the
       * arrowhead lands on the card instead of disappearing underneath
       * it, and the line never runs through the job's name.
       */
      const dx = to.x - from.x
      const dy = to.y - from.y
      const distance = Math.max(Math.hypot(dx, dy), 1)
      const unitX = dx / distance
      const unitY = dy / distance
      const start = {
        x: from.x + unitX * radius,
        y: from.y + unitY * radius,
      }
      const end = {
        x: to.x - unitX * (radius + 6),
        y: to.y - unitY * (radius + 6),
      }

      // Bow the edge out from the centre so parallel edges stay
      // separable and the ring reads as a ring. The bow is capped:
      // on a wide ring an uncapped bow would throw the edge far out
      // of the panel and its label with it.
      const midX = (start.x + end.x) / 2
      const midY = (start.y + end.y) / 2
      const bowDepth = Math.min(distance * 0.22, 90)
      const control = {
        x: midX - (dy / distance) * bowDepth,
        y: midY + (dx / distance) * bowDepth,
      }

      const path = `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y}`

      /*
       * The label is placed on the curve, pushed away from the centre
       * of the ring so it sits on the outside of the edge rather than
       * in the middle of the drawing.
       *
       * The point on the curve that is clear of both node cards is
       * chosen, rather than simply the midpoint. On a wide ring a
       * short edge can have its midpoint right on top of the
       * arrowhead at the end of it, and the label would then sit
       * under the arrow instead of beside it.
       */
      const labelPoint = clearestPointOnCurve(
        start,
        control,
        end,
        [
          { x: from.x, y: from.y, r: radius + 18 },
          { x: to.x, y: to.y, r: radius + 18 },
        ],
      )
      /*
       * The label is set beside the edge, not on it.
       *
       * The offset is perpendicular to the line at that point, so the
       * label sits alongside the arrow rather than underneath it. An
       * offset along the radius from the centre of the ring was
       * wrong: on an edge between two neighbouring nodes that
       * direction points straight back along the edge, which put the
       * label on top of the line it was naming.
       */
      const tangent = {
        x: labelPoint.x - control.x,
        y: labelPoint.y - control.y,
      }
      const tangentLength = Math.max(Math.hypot(tangent.x, tangent.y), 1)
      const normal = {
        x: -tangent.y / tangentLength,
        y: tangent.x / tangentLength,
      }
      const LABEL_OFFSET = 13
      return {
        edge,
        path,
        cyclic: inCycle.has(edge.requester) && inCycle.has(edge.holder),
        labelX: labelPoint.x + normal.x * LABEL_OFFSET,
        labelY: labelPoint.y + normal.y * LABEL_OFFSET,
        normal,
      }
    })
    return separateLabels(laid.filter((entry) => entry !== null), {
      width: graph.width,
      height: graph.height,
    })
  }, [graph, snapshot, radius, inCycle])

  return (
    <div className="graph-shell">
      <div className="graph-view" ref={containerRef}>
        <svg
          className="wait-graph"
          width={area.width}
          height={area.height}
          viewBox={`0 0 ${graph.width} ${graph.height}`}
          preserveAspectRatio="xMidYMid meet"
          role="img"
          aria-label={
            hasEdges
              ? `Wait-for graph with ${snapshot.wait_edges.length} wait edges`
              : 'Wait-for graph with no wait edges'
          }
        >
          <defs>
            <marker
              id="wg-arrow"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="11"
              markerHeight="11"
              markerUnits="userSpaceOnUse"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill={FIELD_SEMANTIC.warn} />
            </marker>
            <marker
              id="wg-arrow-cycle"
              viewBox="0 0 10 10"
              refX="9"
              refY="5"
              markerWidth="12"
              markerHeight="12"
              markerUnits="userSpaceOnUse"
              orient="auto-start-reverse"
            >
              <path d="M 0 0 L 10 5 L 0 10 z" fill={FIELD_SEMANTIC.danger} />
            </marker>
          </defs>

          {edges.map(({ edge, path, cyclic, labelX, labelY }, index) => (
            <g key={`${edge.requester}-${edge.holder}-${index}`}>
              <path
                d={path}
                fill="none"
                stroke={cyclic ? FIELD_SEMANTIC.danger : FIELD_SEMANTIC.warn}
                strokeWidth={cyclic ? 3 : 2}
                strokeDasharray={cyclic ? '11 7' : '6 5'}
                markerEnd={
                  cyclic ? 'url(#wg-arrow-cycle)' : 'url(#wg-arrow)'
                }
              />
              <circle r={4} fill={cyclic ? '#fecaca' : '#fde68a'}>
                <animateMotion
                  dur={cyclic ? '1.6s' : '2.6s'}
                  repeatCount="indefinite"
                  path={path}
                />
              </circle>
              <text
                x={labelX}
                y={labelY}
                textAnchor="middle"
                className={cyclic ? 'edge-label cyclic' : 'edge-label'}
              >
                {edge.resource_id}
              </text>
            </g>
          ))}


          {graph.order.map((jobId) => {
            const position = graph.positions.get(jobId)
            const job = snapshot.jobs.find((item) => item.job_id === jobId)
            if (!position || !job) return null

            const cyclic = inCycle.has(jobId)
            const identity = jobColor(jobId, jobIds)
            const state = stateColor(job.state)
            const name = jobNames[jobId] ?? jobId
            const labelSize = labelFontSize(name, radius)

            /*
             * The conflict, and the context around it.
             *
             * A job is part of the conflict when it is in the cycle, or
             * when it is blocked waiting for a lock. Everything else is
             * context: dimmed so it recedes, or removed entirely if the
             * viewer asked for only the conflict.
             */
            const emphasised = cyclic || job.state === 'BLOCKED'
            if (hideUnrelated && !emphasised) return null
            const dimmed = emphasis && !emphasised
            const isSelected = selected === jobId

            return (
              <g
                key={jobId}
                className={[
                  'wg-node',
                  cyclic ? 'wg-node-cyclic' : '',
                  dimmed ? 'map-node-dim' : '',
                  isSelected ? 'map-node-selected' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                onClick={() => onSelect?.(isSelected ? null : jobId)}
                role="button"
                tabIndex={0}
                aria-label={`Job ${jobNames[jobId] ?? jobId}, ${job.state.toLowerCase()}`}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onSelect?.(isSelected ? null : jobId)
                  }
                }}
              >
                <circle
                  cx={position.x}
                  cy={position.y}
                  r={radius}
                  fill={cyclic ? '#2a1215' : FIELD.surface}
                  stroke={cyclic ? FIELD_SEMANTIC.danger : identity}
                  strokeWidth={cyclic ? 3 : 2}
                />
                {/* The state dot carries the semantic colour; the ring carries
                    the identity colour. Two channels, one node. */}
                <circle
                  cx={position.x}
                  cy={position.y - NODE_RADIUS - 12}
                  r={6}
                  fill={state}
                  aria-hidden="true"
                />
                <text
                  x={position.x}
                  y={position.y - 2}
                  textAnchor="middle"
                  className="graph-node-label"
                  style={{ fontSize: labelSize }}
                >
                  {name}
                </text>
                <text
                  x={position.x}
                  y={position.y + 22}
                  textAnchor="middle"
                  className="graph-node-state"
                  style={{ fontSize: Math.max(11, Math.round(labelSize * 0.64)) }}
                >
                  {job.state.toLowerCase()}
                </text>
              </g>
            )
          })}
        </svg>
      </div>

      {/* The graph is the formal claim, so it states its own conclusion. */}
      <div className="graph-summary">
        {hasEdges ? (
          <>
            <p className="graph-summary-title">
              {snapshot.wait_edges.length} wait{' '}
              {snapshot.wait_edges.length === 1 ? 'edge' : 'edges'}
            </p>
            <p className="graph-summary-copy">
              {inCycle.size > 0
                ? `A cycle runs through ${[...inCycle]
                    .map((jobId) => jobNames[jobId] ?? jobId)
                    .join(' → ')}.`
                : 'No cycle yet — the graph is still a DAG, so the cluster can still drain.'}
            </p>
          </>
        ) : (
          <>
            <p className="graph-summary-title">No wait edges</p>
            <p className="graph-summary-copy">
              Nobody is waiting on anybody, so no cycle can form. The
              wait-for graph is empty on purpose.
            </p>
          </>
        )}
      </div>
    </div>
  )
}
