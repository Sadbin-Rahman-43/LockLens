/**
 * The service map.
 *
 * A full-bleed dark canvas holding the cluster as a set of **pill-cards**
 * arranged in **semantic tiers**:
 *
 *   - a node is a **pill-card**: an entity icon on the left, the name in
 *     the middle, and a status badge on the right. Every card is the same
 *     height, so a row of them reads as a row
 *   - the tiers are **Storage** at the top, **Coordination** in the middle
 *     and **Replicas** at the bottom, so the architecture of the cluster is
 *     legible at a glance
 *   - the edges are thin coloured lines with arrowheads: amber for a
 *     request, grey and dashed for an ownership, a faint dash for the
 *     structure of the run, red for the deadlock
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
  cardEdgePoint,
  topologyLayout,
  MIN_FIELD_SQUASH,
  type Topology,
  type TopologyActivity,
} from '../topology'
import type { TickSnapshot } from '../types'
import {
  fitToViewport,
  zoomAround,
  FIT_PADDING,
  type Viewport,
} from '../viewport'
import { NodeCard } from './NodeCard'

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
  /**
   * The locks each job held at some point in the run.
   *
   * These are the structural edges: the architecture of the cluster, drawn
   * faintly, and visible from the first frame rather than only once the
   * conflict has started.
   */
  structuralHolds?: Record<string, string[]>
  /** Called when a node is clicked, for the detail panel. */
  onSelect?: (nodeId: string | null) => void
}

const MIN_SCALE = 0.4
const MAX_SCALE = 2.6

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
 * The ends of an edge, pulled back to the edge of the cards it joins.
 *
 * The line has to stop at the card, not at its centre, or the arrowhead
 * disappears under the node. A card is a rectangle, so the boundary is
 * found by walking out from the centre along the direction of the line.
 */
function edgeEnds(
  from: { x: number; y: number },
  to: { x: number; y: number },
  fromWidth: number,
  fromHeight: number,
  toWidth: number,
  toHeight: number,
) {
  const start = cardEdgePoint(from, to, fromWidth, fromHeight)
  const end = cardEdgePoint(to, from, toWidth, toHeight)

  /*
   * The arrowhead sits just outside the card it points at, so it does not
   * disappear underneath the pill.
   */
  const dx = end.x - start.x
  const dy = end.y - start.y
  const distance = Math.hypot(dx, dy) || 1
  const headGap = 2

  return {
    start,
    end: {
      x: end.x - (dx / distance) * headGap,
      y: end.y - (dy / distance) * headGap,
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
  incident = null,
  structuralHolds = {},
  onSelect,
}: Props) {
  const [viewport, setViewport] = useState<Viewport>({ scale: 1, x: 0, y: 0 })
  const [internalSelected, setInternalSelected] = useState<string | null>(null)
  const dragRef = useRef<{ x: number; y: number } | null>(null)
  const stageRef = useRef<HTMLDivElement>(null)

  /*
   * The selection can be owned by the shell or by the map.
   *
   * The workbench keeps the selection in the shell so the inspector sidebar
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
   * The natural width of the drawing is measured from the drawing itself
   * rather than guessed, because the width depends on how long the names
   * are.
   *
   * The topology is wider than it is tall, so on a tall, narrow field — a
   * phone — the fit would have to shrink the whole graph to make it fit
   * the width, and the labels would end up too small to read. Instead the
   * bands are pulled in from the sides when the field is narrow, which
   * keeps the labels readable and the whole graph on screen.
   *
   * The arrangement does not change: the tiers, the order of the nodes and
   * which band each one sits in are all the same, only the shape of the
   * field they sit in does.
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
      1,
      structuralHolds,
    )
  }, [
    snapshot,
    resourceIds,
    resourceNames,
    cycle,
    resourceKinds,
    focusOnly,
    showIdle,
    structuralHolds,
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
      fieldSquash,
      structuralHolds,
    )
  }, [
    snapshot,
    resourceIds,
    resourceNames,
    cycle,
    resourceKinds,
    focusOnly,
    showIdle,
    fieldSquash,
    naturalGraph,
    structuralHolds,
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
    setViewport({ scale: fit.scale, x: fit.x, y: fit.y })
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

  const zoomBy = useCallback(
    (factor: number) => {
      setViewport((current) =>
        zoomAround(
          current,
          factor,
          fieldSize.width / 2,
          fieldSize.height / 2,
          MIN_SCALE,
          MAX_SCALE,
        ),
      )
    },
    [fieldSize],
  )

  const fit = useCallback(() => {
    if (!graph) return
    const fitted = fitToViewport(graph.bounds, fieldSize.width, fieldSize.height)
    setViewport({ scale: fitted.scale, x: fitted.x, y: fitted.y })
  }, [graph, fieldSize])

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
          <marker
            id="map-arrow-structure"
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="4"
            markerHeight="4"
            orient="auto-start-reverse"
          >
            <path d="M 0 0 L 10 5 L 0 10 z" fill="#334155" />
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
           * The tier bands.
           *
           * They are drawn as faint horizontal rules with the tier's name
           * at the left, so the architecture reads off the picture without
           * a legend. The bands are squashed the same way the nodes are
           * placed, so the guide lines follow the nodes that sit in them.
           */}
          <g className="map-bands">
            {graph.tiers.map((band) => (
              <g key={band.tier} className={`map-band map-band-${band.tier}`}>
                <line
                  className="map-band-rule"
                  x1={graph.bounds.minX + 12}
                  y1={band.y}
                  x2={graph.bounds.maxX - 12}
                  y2={band.y}
                />
                <text
                  className="map-tier-label"
                  x={graph.bounds.minX + 16}
                  y={band.y - 30}
                >
                  {band.label}
                </text>
              </g>
            ))}
          </g>

          {/* The edges. */}
          <g className="map-edges">
            {graph.edges.map((edge) => {
              const ends = edgeEnds(
                edge.from,
                edge.to,
                edge.fromWidth,
                edge.fromHeight,
                edge.toWidth,
                edge.toHeight,
              )

              const className = [
                'map-edge',
                edge.relation === 'request'
                  ? 'map-edge-wait'
                  : edge.relation === 'ownership'
                    ? 'map-edge-hold'
                    : 'map-edge-structure',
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
                      : edge.relation === 'ownership'
                        ? 'url(#map-arrow-hold)'
                        : 'url(#map-arrow-structure)'

              const stroke = edge.cyclic
                ? edge.relation === 'request'
                  ? '#f87171'
                  : '#fb923c'
                : edge.relation === 'request'
                  ? '#f59e0b'
                  : edge.relation === 'ownership'
                    ? '#64748b'
                    : '#334155'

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
            {[...graph.jobs, ...graph.resources].map((node) => {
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
                node.tier ? `map-node-tier-${node.tier}` : '',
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

              return (
                <NodeCard
                  key={`${node.kind}-${node.id}`}
                  kind={node.kind}
                  icon={node.icon}
                  name={node.shortName}
                  statusText={node.statusText}
                  statusTone={node.statusTone}
                  cardWidth={node.cardWidth}
                  cardHeight={node.cardHeight}
                  contentScale={node.contentScale}
                  x={node.position.x}
                  y={node.position.y}
                  className={className}                  ariaLabel={
                    node.kind === 'job'
                      ? `Job ${node.name}, ${stateLabel}`
                      : `Lock ${node.name}${node.heldBy ? `, held by ${node.heldBy}` : ', free'}`
                  }
                  onClick={() => select(node.id)}
                  activity={node.activity}
                  activityColor={
                    node.activity ? ACTIVITY_COLOR[node.activity] : undefined
                  }
                />
              )
            })}
          </g>
        </g>
      </svg>

      {/*
       * The zoom control, in the bottom-right corner of the stage.
       *
       * It is the only thing that floats over the canvas, and it sits in
       * the corner where there is nothing to cover. The readout is part of
       * the pill rather than a separate label, so the zoom level is read
       * where it is changed.
       */}
      <div className="map-controls" role="group" aria-label="Zoom controls">
        <button
          className="map-btn"
          onClick={() => zoomBy(1 / 1.2)}
          aria-label="Zoom out"
          title="Zoom out"
        >
          −
        </button>
        <span className="map-zoom-readout" aria-live="polite">
          {Math.round(viewport.scale * 100)}%
        </span>
        <button
          className="map-btn"
          onClick={() => zoomBy(1.2)}
          aria-label="Zoom in"
          title="Zoom in"
        >
          +
        </button>
        <button
          className="map-btn map-btn-fit"
          onClick={fit}
          aria-label="Fit the map to the window"
          title="Fit the map to the window"
        >
          Fit
        </button>
      </div>
    </div>
  )
}
