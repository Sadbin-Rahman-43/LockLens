/**
 * The node card: one shape for every entity on the canvas.
 *
 * A node is a pill with three parts: the **icon** that says what kind of
 * thing it is on the left, the **name** that says which one it is in the
 * middle, and the **status** — a dot and a word — on the right. Every
 * node in every view is built this way, so the Topology map and the
 * wait-for graph read as one picture rather than two.
 *
 * ## Why the contents are scaled
 *
 * The card is sized from its label, and the narrow field narrows the card
 * to fit the space it has. A font size does not narrow on its own, so
 * without a scale the name would be wider than the card and would run
 * over its neighbours. The contents are scaled to match instead, so a
 * card always reads as one unit however narrow the field gets.
 *
 * ## Why the card is a rectangle and not a circle
 *
 * A card is a rectangle, so an edge that joins two of them has to stop
 * at the rectangle's boundary. The edge maths asks this component for
 * the card's half-width and half-height, and trims the line to that
 * rectangle rather than to a radius, so the arrowhead lands on the card
 * instead of disappearing underneath it.
 */

import type { ReactNode } from 'react'

import type { TopologyActivity } from '../topology'

/** The kinds of entity that can be drawn. */
export type NodeCardKind = 'job' | 'resource'

/**
 * The semantic tone of a status badge.
 *
 * These are the same five words the legend explains, so the card and the
 * legend can never disagree about what a colour means.
 */
export type NodeCardTone = 'ready' | 'running' | 'blocked' | 'cycle' | 'held'

/**
 * The change a node took part in on this tick.
 *
 * A ring around the card pulses in the colour of the change, so the tick
 * says what happened before the viewer has read a word of the narration.
 *
 * It is the same union the topology uses, so a card can carry any of the
 * changes the engine records.
 */
export type NodeCardActivity = TopologyActivity

interface Props {
  /** The kind of thing the card stands for. */
  kind: NodeCardKind
  /** The glyph drawn on the left. */
  icon: string
  /** The name shown in the middle. */
  name: string
  /** The word shown on the right. */
  statusText: string
  /** The colour of the status badge. */
  statusTone: NodeCardTone
  /** The width of the card, in user units. */
  cardWidth: number
  /** The height of the card, in user units. */
  cardHeight: number
  /** How much the contents are scaled to fit the card. */
  contentScale: number
  /** The centre of the card. */
  x: number
  y: number
  /** The class list on the wrapper, which carries the semantic states. */
  className: string
  /** What the card is called, for assistive technology. */
  ariaLabel: string
  /** Called when the card is clicked. */
  onClick?: () => void
  /** The pulse ring, when the node took part in a change. */
  activity?: NodeCardActivity
  /** The colour of the pulse ring. */
  activityColor?: string
  /** Extra content drawn inside the card, after the status badge. */
  children?: ReactNode
}

export function NodeCard({
  kind,
  icon,
  name,
  statusText,
  statusTone,
  cardWidth,
  cardHeight,
  contentScale,
  x,
  y,
  className,
  ariaLabel,
  onClick,
  activity,
  activityColor,
  children,
}: Props) {
  const halfWidth = cardWidth / 2
  const halfHeight = cardHeight / 2

  /*
   * The contents are positioned in the card's own scale.
   *
   * The inner group is scaled by `contentScale`, so the positions of the
   * icon and the badge have to be divided by it — otherwise the scale
   * would be applied twice to them and they would drift away from the
   * card's edges.
   */
  const innerWidth = halfWidth / contentScale

  return (
    <g
      className={`${className} map-node-${kind}`}
      transform={`translate(${x} ${y})`}
      onClick={onClick}
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onClick?.()
        }
      }}
    >
      {/* The card body. */}
      <rect
        className="map-node-card"
        x={-halfWidth}
        y={-halfHeight}
        width={cardWidth}
        height={cardHeight}
        rx={halfHeight}
      />

      {/* The pulse ring, when the node took part in a change. */}
      {activity && activityColor && (
        <rect
          className={`map-node-activity map-node-activity-${activity}`}
          x={-halfWidth - 4}
          y={-halfHeight - 4}
          width={cardWidth + 8}
          height={cardHeight + 8}
          rx={halfHeight + 4}
          fill="none"
          stroke={activityColor}
          strokeWidth={3}
        />
      )}

      {/*
       * The contents of the card.
       *
       * They are scaled to fit the card. A narrow field narrows the
       * card, and a font size does not narrow on its own, so without the
       * scale the name of a card would be wider than the card and would
       * run over its neighbours.
       */}
      <g
        transform={contentScale === 1 ? undefined : `scale(${contentScale})`}
      >
        {/* The entity icon, on the left. */}
        <text
          className="map-node-icon"
          x={-innerWidth + 14}
          y={5}
          textAnchor="middle"
        >
          {icon}
        </text>

        {/* The name, in the middle. */}
        <text
          className="map-node-name"
          x={0}
          y={5}
          textAnchor="middle"
        >
          {name}
        </text>

        {/* The status badge, on the right. */}
        <circle
          className={`map-node-status map-node-status-${statusTone}`}
          cx={innerWidth - 34}
          cy={0}
          r={4.5}
        />
        <text
          className={`map-node-status-text map-node-status-${statusTone}`}
          x={innerWidth - 24}
          y={4}
          textAnchor="start"
        >
          {statusText}
        </text>

        {children}
      </g>
    </g>
  )
}
