/**
 * The service map.
 *
 * A full-bleed dark canvas holding the cluster as a free-form network, in
 * the visual language of a network graph console:
 *
 *   - a node is a **circle**, and its size says how much it matters now
 *   - a job in the deadlock cycle is the biggest circle on the canvas and
 *     the only red one
 *   - a lock is a smaller circle in a cooler colour, because a lock is
 *     something a job reaches inward for
 *   - the name of a node floats above it in a small dark pill, because a
 *     name inside a circle of this size would be unreadable
 *   - the edges are thin coloured lines with arrowheads: amber for a
 *     request, grey and dashed for an ownership, red for the deadlock
 *   - a soft blue glow sits in the middle of the canvas, so the field has
 *     depth rather than being a flat rectangle
 *
 * The layout choices are explained in `topology.ts`.
 *
 * The picture has to answer one question on its own: *what is stuck on
 * what*. And every tick has to say what happened on it, so the events the
 * engine recorded on this tick are read, and the nodes they name are lit
 * up and animated.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'

import {
  narrate,
  type IncidentContext,
  type Narration,
} from '../narrate'
import {
  pillWidth,
  topologyLayout,
  IDLE_RESOURCE_RING_RADIUS,
  MIN_FIELD_SQUASH,
  RING_SQUASH,
  type Topology,
  type TopologyActivity,
  type TopologyNode,
} from '../topology'
import type { TickSnapshot } from '../types'
import {
  fitToViewport,
  zoomAround,
  FIT_PADDING,
  type Viewport,
} from '../viewport'

interface Props {
  snapshot: TickSnapshot | null
  resourceIds: string[]
  resourceNames: Record<string, string>
  resourceKinds: Record<string, string>
  jobNames: Record<string, string>
  cycle: string[]
  /** Only draw the jobs taking part in the conflict. */
  focusOnly?: boolean
  /** Draw the locks nobody is waiting for. */
  showIdle?: boolean
  /**
   * Dim the parts of the map that are not part of the conflict.
   *
   * This is separate from `focusOnly`: dimming leaves everything in place
   * and merely makes the context recede, while `focusOnly` removes it.
   */
  emphasis?: boolean
  /** Remove the parts of the map that are not part of the conflict. */
  hideUnrelated?: boolean
  /** The node the viewer has selected, so it can be marked. */
  selected?: string | null
  /**
   * The locks the run as a whole contends for.
   *
   * These are drawn in the middle of the picture and the rest are pushed
   * out to the edge. The set comes from the whole run rather than from
   * the current tick, so a lock never moves between the two.
   */
  contendedResourceIds?: string[]
  /**
   * The nodes the viewer has asked to see, because they were picked in the
   * event list.
   *
   * These are marked whichever way the rest of the map is drawn, so an
   * event can always be traced to the graph it happened in.
   */
  highlighted?: string[]
  /**
   * The recorded incident, when the run had one.
   *
   * The map narrates the tick for its own accessible label, so it needs the
   * same incident context the shell uses. Without it the map would call a
   * recovered detection tick an ordinary one, and the two would disagree.
   */
  incident?: IncidentContext | null
  /** Called when a node is clicked, for the detail panel. */
  onSelect?: (nodeId: string | null) => void
}

const MIN_SCALE = 0.4
const MAX_SCALE = 2.6

/** The glyph drawn inside a lock circle. */
const KIND_GLYPH: Record<string, string> = {
  disk: '▤',
  log_segment: '▥',
  replication_lock: '⚿',
}

/** The fill of a node circle, by tone. */
function nodeFill(node: TopologyNode): string {
  if (node.kind === 'resource') {
    if (node.tone === 'cycle') return '#7f1d1d'
    if (node.tone === 'resource') return '#1e3a5f'
    return '#131a24'
  }
  if (node.tone === 'cycle') return '#7f1d1d'
  if (node.state === 'BLOCKED') return '#78350f'
  if (node.state === 'RUNNING') return '#1e3a8a'
  if (node.state === 'DONE') return '#14532d'
  if (node.state === 'CANCELLED') return '#7f1d1d'
  return '#1c2430'
}

/** The stroke of a node circle, by tone. */
function nodeStroke(node: TopologyNode): string {
  if (node.kind === 'resource') {
    if (node.tone === 'cycle') return '#f87171'
    if (node.tone === 'resource') return '#60a5fa'
    return '#4b5f77'
  }
  if (node.tone === 'cycle') return '#f87171'
  if (node.state === 'BLOCKED') return '#f59e0b'
  if (node.state === 'RUNNING') return '#60a5fa'
  if (node.state === 'DONE') return '#4ade80'
  if (node.state === 'CANCELLED') return '#f87171'
  return '#4b5f77'
}

/**
 * The colour a node pulses in when it takes part in a change.
 *
 * The change is carried by colour as well as by motion, so it is still
 * legible when the animation is not watched.
 */
const ACTIVITY_COLOR: Record<TopologyActivity, string> = {
  acquired: '#4ade80',
  blocked: '#fbbf24',
  released: '#60a5fa',
  refused: '#fb923c',
  preempted: '#fb923c',
  finished: '#4ade80',
  cycled: '#f87171',
  recovered: '#a78bfa',
}

/**
 * The ends of an edge, pulled back to the edge of the circles it joins.
 *
 * The line has to stop at the circle, not at its centre, or the arrowhead
 * disappears under the node.
 */
function edgeEnds(
  from: { x: number; y: number },
  to: { x: number; y: number },
  fromRadius: number,
  toRadius: number,
) {
  const dx = to.x - from.x
  const dy = to.y - from.y
  const distance = Math.hypot(dx, dy) || 1

  return {
    start: {
      x: from.x + (dx / distance) * fromRadius,
      y: from.y + (dy / distance) * fromRadius,
    },
    end: {
      x: to.x - (dx / distance) * (toRadius + 7),
      y: to.y - (dy / distance) * (toRadius + 7),
    },
  }
}

export function ServiceMap({
  snapshot,
  resourceIds,
  resourceNames,
  resourceKinds,
  jobNames,
  cycle,
  focusOnly = false,
  showIdle = true,
  emphasis = true,
  hideUnrelated = false,
  selected: selectedProp = null,
  highlighted = [],
  contendedResourceIds = [],
  incident = null,
  onSelect,
}: Props) {
  const [viewport, setViewport] = useState<Viewport>({ scale: 1, x: 0, y: 0 })
  const [internalSelected, setInternalSelected] = useState<string | null>(null)
  const dragRef = useRef<{ x: number; y: number } | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)

  /*
   * The selection can be owned by the shell or by the map.
   *
   * The workbench keeps the selection in the shell so the inspector rail
   * can show it, but the map still tracks its own selection so it works
   * on its own.
   */
  const selected = selectedProp ?? internalSelected

  const [fieldSize, setFieldSize] = useState({ width: 0, height: 0 })

  /*
   * Measure the field.
   *
   * The stage element is only mounted once there is something to draw, so
   * the measurement is repeated whenever the snapshot changes. Without
   * that, the first render of an empty state leaves the field unmeasured
   * and the map draws itself off-screen.
   */
  useLayoutEffect(() => {
    const element = stageRef.current
    if (!element) return

    const measure = () => {
      const rect = element.getBoundingClientRect()
      setFieldSize({
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      })
    }

    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [snapshot])

  /*
   * How narrow the drawing is drawn.
   *
   * The topology is wider than it is tall, so on a tall, narrow field —
   * a phone — the fit would have to shrink the whole graph to make it fit
   * the width, and the labels would end up too small to read. Instead the
   * rings are pulled in from the sides when the field is narrow, which
   * keeps the labels readable and the whole graph on screen.
   *
   * The arrangement does not change: the angles, the order of the nodes
   * and which ring each one sits on are all the same, only the shape of
   * the field they sit in does.
   */
  /*
   * How narrow the drawing is drawn.
   *
   * The topology is wider than it is tall, so on a tall, narrow field —
   * a phone — the fit would have to shrink the whole graph to make it fit
   * the width, and the labels would end up too small to read. Instead the
   * rings are pulled in from the sides when the field is narrow, which
   * keeps the labels readable and the whole graph on screen.
   *
   * The arrangement does not change: the angles, the order of the nodes
   * and which ring each one sits on are all the same, only the shape of
   * the field they sit in does.
   *
   * The natural width is measured from the drawing itself rather than
   * guessed, because the width depends on how long the names are.
   */
  const naturalGraph: Topology | null = useMemo(() => {
    if (!snapshot) return null
    return topologyLayout(
      snapshot,
      resourceIds,
      resourceNames,
      cycle,
      resourceKinds,
      focusOnly,
      showIdle,
      contendedResourceIds,
    )
  }, [
    snapshot,
    resourceIds,
    resourceNames,
    cycle,
    resourceKinds,
    focusOnly,
    showIdle,
    contendedResourceIds,
  ])

  const fieldSquash = useMemo(() => {
    if (!naturalGraph) return 1
    if (fieldSize.width === 0 || fieldSize.height === 0) return 1
    const natural = naturalGraph.bounds.width
    if (natural <= 0) return 1
    // The room the graph has, less the margin the fit leaves around it.
    const available = fieldSize.width - FIT_PADDING * 2
    if (available <= 0) return 1
    // Wide enough already: the drawing keeps its natural shape.
    if (natural <= available) return 1
    /*
     * The narrowest the drawing is allowed to get.
     *
     * The graph is not narrowed to fit by itself — the fit still does that
     * last step — because narrowing it too far would crowd the labels
     * together. This only takes out the part of the width that the field
     * cannot use.
     */
    return Math.max(MIN_FIELD_SQUASH, available / natural)
  }, [naturalGraph, fieldSize])

  const graph: Topology | null = useMemo(() => {
    if (!snapshot) return null
    if (fieldSquash === 1) return naturalGraph
    return topologyLayout(
      snapshot,
      resourceIds,
      resourceNames,
      cycle,
      resourceKinds,
      focusOnly,
      showIdle,
      contendedResourceIds,
      fieldSquash,
    )
  }, [
    snapshot,
    resourceIds,
    resourceNames,
    cycle,
    resourceKinds,
    focusOnly,
    showIdle,
    contendedResourceIds,
    fieldSquash,
    naturalGraph,
  ])

  const narration: Narration | null = useMemo(() => {
    if (!snapshot) return null
    return narrate(snapshot, resourceNames, jobNames, incident)
  }, [snapshot, resourceNames, jobNames, incident])

  /*
   * Fit the graph when it changes or when the field is resized.
   *
   * The graph is fitted rather than pinned, so a workload with two jobs
   * does not sit in a corner of a large canvas.
   */
  useEffect(() => {
    if (!graph) return
    if (fieldSize.width === 0 || fieldSize.height === 0) return

    const fit = fitToViewport(graph.bounds, fieldSize.width, fieldSize.height)
    setViewport({
      scale: fit.scale,
      x: fieldSize.width / 2 - (graph.bounds.minX + graph.bounds.width / 2) * fit.scale,
      y: fieldSize.height / 2 - (graph.bounds.minY + graph.bounds.height / 2) * fit.scale,
    })
  }, [graph, fieldSize])

  const onWheel = useCallback(
    (event: React.WheelEvent<SVGSVGElement>) => {
      event.preventDefault()
      const rect = stageRef.current?.getBoundingClientRect()
      if (!rect) return
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12
      setViewport((current) =>
        zoomAround(
          current,
          factor,
          event.clientX - rect.left,
          event.clientY - rect.top,
          MIN_SCALE,
          MAX_SCALE,
        ),
      )
    },
    [],
  )

  const onPointerDown = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      const target = event.target as Element
      if (target.closest('.map-node')) return
      dragRef.current = { x: event.clientX, y: event.clientY }
      event.currentTarget.setPointerCapture(event.pointerId)
    },
    [],
  )

  const onPointerMove = useCallback(
    (event: React.PointerEvent<SVGSVGElement>) => {
      const drag = dragRef.current
      if (!drag) return
      const dx = event.clientX - drag.x
      const dy = event.clientY - drag.y
      dragRef.current = { x: event.clientX, y: event.clientY }
      setViewport((current) => ({ ...current, x: current.x + dx, y: current.y + dy }))
    },
    [],
  )

  const onPointerUp = useCallback(() => {
    dragRef.current = null
  }, [])

  const select = useCallback(
    (nodeId: string | null) => {
      setInternalSelected(nodeId)
      onSelect?.(nodeId)
    },
    [onSelect],
  )

  if (!snapshot || !graph) {
    return (
      <div className="map-stage map-stage-empty" ref={stageRef}>
        <p className="map-empty-text">
          Run a simulation to see the cluster as a live map.
        </p>
      </div>
    )
  }

  const highlightedSet = new Set(highlighted)

  /*
   * The faint shape that shows the deadlock cycle.
   *
   * It is drawn behind the nodes and the edges, so it reads as a property
   * of the field rather than as another thing on it. It is what lets the
   * viewer see that these jobs form a loop before they find the arrows.
   */
  const cycleRing = (() => {
    const cycleNodes = graph.jobs.filter((job) => job.inCycle)
    if (cycleNodes.length < 2) return null
    const points = cycleNodes.map((job) => job.position)
    return `M ${points.map((point) => `${point.x} ${point.y}`).join(' L ')} Z`
  })()

  return (
    <div className="map-stage" ref={stageRef}>
      <svg
        className="map-canvas"
        width={fieldSize.width}
        height={fieldSize.height}
        viewBox={`0 0 ${fieldSize.width || 1} ${fieldSize.height || 1}`}
        onWheel={onWheel}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        role="img"
        aria-label={`Cluster map at tick ${snapshot.tick}: ${narration?.headline ?? ''}`}
      >
        <defs>
          <marker
            id="map-arrow-cycle"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#f87171" />
          </marker>
          <marker
            id="map-arrow-cycle-own"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="7"
            markerHeight="7"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#fb923c" />
          </marker>
          <marker
            id="map-arrow-wait"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="6"
            markerHeight="6"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#f59e0b" />
          </marker>
          <marker
            id="map-arrow-hold"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="5"
            markerHeight="5"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#64748b" />
          </marker>
          <radialGradient id="map-glow" cx="50%" cy="46%" r="58%">
            <stop offset="0%" stopColor="#1d4370" stopOpacity="0.72" />
            <stop offset="48%" stopColor="#0d1520" stopOpacity="0.28" />
            <stop offset="100%" stopColor="#05080d" stopOpacity="0" />
          </radialGradient>
        </defs>

        {/* The soft blue glow at the centre of the field. */}
        <rect
          x={0}
          y={0}
          width={fieldSize.width}
          height={fieldSize.height}
          fill="url(#map-glow)"
        />

        <g
          className="map-field"
          transform={`translate(${viewport.x} ${viewport.y}) scale(${viewport.scale})`}
        >
          {/*
           * The rings the nodes sit on.
           *
           * They are drawn as ellipses, squashed the same way the nodes are
           * placed, so the guide lines follow the shape of the drawing
           * rather than cutting across it.
           */}
          <ellipse
            className="map-ring"
            cx={graph.centre.x}
            cy={graph.centre.y}
            rx={graph.jobRadius}
            ry={graph.jobRadius * RING_SQUASH}
          />
          <ellipse
            className="map-ring map-ring-inner"
            cx={graph.centre.x}
            cy={graph.centre.y}
            rx={graph.resourceRadius}
            ry={graph.resourceRadius * RING_SQUASH}
          />
          {/*
           * The ring the idle locks sit on.
           *
           * It is drawn because those locks are on a ring of their own,
           * and a node floating with no guide under it looks like it has
           * been dropped on the field rather than placed on it.
           */}
          {graph.resources.some((node) => !node.emphasised) && (
            <ellipse
              className="map-ring map-ring-quiet"
              cx={graph.centre.x}
              cy={graph.centre.y}
              rx={IDLE_RESOURCE_RING_RADIUS * graph.fieldSquash}
              ry={IDLE_RESOURCE_RING_RADIUS * RING_SQUASH}
            />
          )}

          {/* The shape of the deadlock cycle. */}
          {cycleRing && (
            <path className="map-cycle-ring" d={cycleRing} />
          )}

          {/* The edges. */}
          <g className="map-edges">
            {graph.edges.map((edge) => {
              const ends = edgeEnds(
                edge.from,
                edge.to,
                edge.fromRadius,
                edge.toRadius,
              )

              const className = [
                'map-edge',
                edge.relation === 'request' ? 'map-edge-wait' : 'map-edge-hold',
                edge.cyclic ? 'map-edge-cycle' : '',
                edge.activity ? 'map-edge-active' : '',
                // An edge that is context rather than conflict is drawn
                // faintly, so it does not cut across the deadlock.
                !edge.emphasised ? 'map-edge-dim' : '',
              ]
                .filter(Boolean)
                .join(' ')

              const marker =
                edge.cyclic && edge.relation === 'ownership'
                  ? 'url(#map-arrow-cycle-own)'
                  : edge.cyclic
                    ? 'url(#map-arrow-cycle)'
                    : edge.relation === 'request'
                      ? 'url(#map-arrow-wait)'
                      : 'url(#map-arrow-hold)'

              const stroke = edge.cyclic
                ? edge.relation === 'request'
                  ? '#f87171'
                  : '#fb923c'
                : edge.relation === 'request'
                  ? '#f59e0b'
                  : '#64748b'

              return (
                <g key={edge.id} className={className}>
                  <line
                    x1={ends.start.x}
                    y1={ends.start.y}
                    x2={ends.end.x}
                    y2={ends.end.y}
                    stroke={stroke}
                    markerEnd={marker}
                  />
                  {/*
                   * The traveller.
                   *
                   * A dot that runs along the edge says what the edge
                   * means without the viewer having to follow the arrow.
                   * It runs on the edges of the deadlock and on the edges
                   * that changed on this tick, which is where the story
                   * is.
                   */}
                  {(edge.cyclic || edge.activity) && (
                    <circle
                      r={edge.cyclic ? 5 : 4}
                      fill={edge.cyclic ? '#fecaca' : '#fde68a'}
                      className="map-edge-traveller"
                    >
                      <animateMotion
                        dur={edge.cyclic ? '1.8s' : '1.2s'}
                        repeatCount="indefinite"
                        path={`M ${ends.start.x} ${ends.start.y} L ${ends.end.x} ${ends.end.y}`}
                      />
                    </circle>
                  )}
                </g>
              )
            })}
          </g>

          {/* The nodes. */}
          <g className="map-nodes">
            {[...graph.resources, ...graph.jobs].map((node) => {
              const isSelected = selected === node.id
              const isHighlighted = highlightedSet.has(node.id)

              /*
               * The hiding and the dimming are independent.
               *
               * Hiding removes the node from the drawing entirely, which
               * is what "only the conflict" means. Dimming leaves it in
               * place but makes it recede, so the viewer still sees the
               * shape of the cluster without it competing with the
               * conflict.
               */
              if (hideUnrelated && !node.emphasised && !isHighlighted) {
                return null
              }

              const dimmed = emphasis && !node.emphasised && !isHighlighted

              const className = [
                'map-node',
                node.kind === 'job' ? 'map-node-job' : 'map-node-resource',
                node.tone === 'cycle' ? 'map-node-cycle' : '',
                node.kind === 'job' && node.state === 'BLOCKED'
                  ? 'map-node-blocked'
                  : '',
                node.kind === 'job' && node.state === 'RUNNING'
                  ? 'map-node-running'
                  : '',
                node.kind === 'job' && node.state === 'DONE'
                  ? 'map-node-done'
                  : '',
                node.kind === 'resource' && node.contendedBy
                  ? 'map-node-contended'
                  : '',
                isSelected ? 'map-node-selected' : '',
                isHighlighted ? 'map-node-highlighted' : '',
                dimmed ? 'map-node-dim' : '',
                node.activity ? 'map-node-active' : '',
              ]
                .filter(Boolean)
                .join(' ')

              const stateLabel =
                node.state === 'RUNNING'
                  ? 'running'
                  : node.state === 'BLOCKED'
                    ? 'blocked'
                    : node.state === 'DONE'
                      ? 'finished'
                      : node.state === 'CANCELLED'
                        ? 'cancelled'
                        : 'ready'

              /*
               * The label pill.
               *
               * The name floats above the circle on a small dark pill, as
               * it does in the reference. The pill is measured from the
               * text it carries, so a short name gets a short pill and a
               * long one gets a long pill, and neither is clipped.
               */
              const pillWidthValue = pillWidth(node.shortName)
              const pillOffset = node.radius + 10
              /*
               * Where the pill sits.
               *
               * It floats away from the circle: above, below, or to one
               * side. A sideways pill is used where the space above and
               * below is already taken — the quiet locks at the bottom of
               * the drawing — because a pill is wider than the gap
               * between two of them.
               */
              const pillTransform =
                node.labelSide === 'left'
                  ? `translate(${-pillOffset - pillWidthValue / 2} 0)`
                  : node.labelSide === 'right'
                    ? `translate(${pillOffset + pillWidthValue / 2} 0)`
                    : `translate(0 ${
                        node.labelSide === 'down' ? pillOffset : -pillOffset
                      })`

              return (
                <g
                  key={`${node.kind}-${node.id}`}
                  className={className}
                  transform={`translate(${node.position.x} ${node.position.y})`}
                  onClick={() => select(node.id)}
                  role="button"
                  tabIndex={0}
                  aria-label={
                    node.kind === 'job'
                      ? `Job ${node.name}, ${stateLabel}`
                      : `Lock ${node.name}${node.heldBy ? `, held by ${node.heldBy}` : ', free'}`
                  }
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault()
                      select(node.id)
                    }
                  }}
                >
                  {/* The circle. */}
                  <circle
                    className="map-node-circle"
                    r={node.radius}
                    fill={nodeFill(node)}
                    stroke={nodeStroke(node)}
                    strokeWidth={node.inCycle ? 3 : 2}
                  />

                  {/*
                   * The change the node took part in on this tick.
                   *
                   * The ring around the circle pulses in the colour of the
                   * change, so the tick says what happened before the
                   * viewer has read a word of the narration.
                   */}
                  {node.activity && (
                    <circle
                      className={`map-node-activity map-node-activity-${node.activity}`}
                      r={node.radius + 7}
                      fill="none"
                      stroke={ACTIVITY_COLOR[node.activity]}
                      strokeWidth={3}
                    />
                  )}

                  {node.kind === 'resource' ? (
                    <text
                      className="map-node-kind"
                      x={0}
                      y={8}
                      textAnchor="middle"
                    >
                      {KIND_GLYPH[node.resourceKind ?? ''] ?? '▤'}
                    </text>
                  ) : (
                    <text
                      className="map-node-state"
                      x={0}
                      y={8}
                      textAnchor="middle"
                    >
                      {stateLabel}
                    </text>
                  )}

                  {/* The label pill, floating clear of the circle. */}
                  <g className="map-node-label" transform={pillTransform}>
                    <rect
                      className="map-node-pill-bg"
                      x={-pillWidthValue / 2}
                      y={-15}
                      width={pillWidthValue}
                      height={30}
                      rx={15}
                    />
                    <text
                      className="map-node-name"
                      x={0}
                      y={6}
                      textAnchor="middle"
                    >
                      {node.shortName}
                    </text>
                  </g>
                </g>
              )
            })}
          </g>
        </g>
      </svg>

      {/* The controls, in the corner, like the reference. */}
      <div className="map-controls">
        <button
          className="map-btn"
          onClick={() =>
            setViewport((current) =>
              zoomAround(current, 1.2, fieldSize.width / 2, fieldSize.height / 2, MIN_SCALE, MAX_SCALE),
            )
          }
          aria-label="Zoom in"
        >
          +
        </button>
        <button
          className="map-btn"
          onClick={() =>
            setViewport((current) =>
              zoomAround(current, 1 / 1.2, fieldSize.width / 2, fieldSize.height / 2, MIN_SCALE, MAX_SCALE),
            )
          }
          aria-label="Zoom out"
        >
          −
        </button>
        <button
          className="map-btn"
          onClick={() => {
            const fit = fitToViewport(graph.bounds, fieldSize.width, fieldSize.height)
            setViewport({
              scale: fit.scale,
              x: fieldSize.width / 2 - (graph.bounds.minX + graph.bounds.width / 2) * fit.scale,
              y: fieldSize.height / 2 - (graph.bounds.minY + graph.bounds.height / 2) * fit.scale,
            })
          }}
          aria-label="Fit the map to the window"
        >
          ⤢
        </button>
      </div>

      <div className="map-scale">
        {Math.round(viewport.scale * 100)}%
      </div>
    </div>
  )
}
