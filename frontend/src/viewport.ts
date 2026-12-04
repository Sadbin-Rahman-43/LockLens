/**
 * Fitting the graph to the viewport.
 *
 * The topology is drawn in SVG user units. The viewport applies a scale and
 * a translation to that drawing, so fitting the graph means finding the
 * scale and offset that bring the graph's bounding box inside the visible
 * area of the canvas.
 *
 * The arithmetic lives here rather than in the component so it can be
 * tested without a browser, and so the fit rule is stated in one place:
 *
 *   - The graph is centred in the visible area, both ways.
 *   - The scale is capped so the text on a card never falls below a
 *     readable size. A graph that cannot be shown readably is panned
 *     instead of shrunk into illegibility.
 *   - A floor keeps the graph from being blown up past the point where the
 *     layout stops making sense.
 */

/**
 * The smallest font size, in user units, that still reads as text.
 *
 * The graph is drawn large — a name is 30 user units tall — so the floor
 * can sit lower than it once did without the text becoming unreadable.
 * At 0.55 a name is still about 16px on screen, which reads comfortably.
 *
 * The floor matters because it decides whether the whole graph is shown
 * or the viewer has to pan. It is set as low as the type allows, so the
 * common case is a complete picture rather than a cropped one.
 */
export const MIN_READABLE_SCALE = 0.55

/** The largest scale the fit will choose. */
export const MAX_FIT_SCALE = 1.35

/** Space left around the graph so nothing touches the edge of the field. */
export const FIT_PADDING = 28

export interface Viewport {
  /** The zoom factor applied to the drawing. */
  scale: number
  /** Horizontal offset applied before the scale. */
  x: number
  /** Vertical offset applied before the scale. */
  y: number
}

export interface Bounds {
  minX: number
  minY: number
  maxX: number
  maxY: number
  width: number
  height: number
}

export interface FitResult {
  scale: number
  x: number
  y: number
  /**
   * True when the graph is larger than the viewport even at the smallest
   * readable scale, so the viewer has to pan to see all of it.
   */
  overflows: boolean
}

/**
 * Work out the scale and offset that fit the graph into the viewport.
 *
 * @param bounds  The extent of the drawing, in user units.
 * @param width   The visible width of the canvas, in user units.
 * @param height  The visible height of the canvas, in user units.
 */
export function fitToViewport(
  bounds: Bounds,
  width: number,
  height: number,
): FitResult {
  if (
    bounds.width <= 0 ||
    bounds.height <= 0 ||
    width <= 0 ||
    height <= 0
  ) {
    return { scale: 1, x: 0, y: 0, overflows: false }
  }

  const availableWidth = Math.max(width - FIT_PADDING * 2, 1)
  const availableHeight = Math.max(height - FIT_PADDING * 2, 1)

  // The scale that would show everything exactly.
  const rawScale = Math.min(
    availableWidth / bounds.width,
    availableHeight / bounds.height,
  )

  /*
   * Readability comes first. If showing the whole graph would shrink the
   * text past a readable size, the graph is shown at the readable size
   * instead and the viewer pans. A graph that is too small to read is
   * worse than a graph that has to be scrolled.
   */
  const scale = Math.min(Math.max(rawScale, MIN_READABLE_SCALE), MAX_FIT_SCALE)
  const overflows = rawScale < MIN_READABLE_SCALE

  // Centre the graph in the visible area.
  const centreX = bounds.minX + bounds.width / 2
  const centreY = bounds.minY + bounds.height / 2
  const x = width / 2 - centreX * scale
  const y = height / 2 - centreY * scale

  return { scale, x, y, overflows }
}

/**
 * Zoom around a point given in viewport coordinates.
 *
 * The content under the pointer stays under the pointer, which is what
 * makes zooming in on a node feel like the node is being magnified rather
 * than the whole field sliding away.
 *
 * @param current  The viewport before the zoom.
 * @param factor   The multiplier applied to the scale.
 * @param pointX   The x of the point to hold still, in viewport units.
 * @param pointY   The y of the point to hold still, in viewport units.
 * @param minScale The smallest scale the viewer may zoom out to.
 * @param maxScale The largest scale the viewer may zoom in to.
 */
export function zoomAround(
  current: Viewport,
  factor: number,
  pointX: number,
  pointY: number,
  minScale: number,
  maxScale: number,
): Viewport {
  const nextScale = Math.min(
    maxScale,
    Math.max(minScale, current.scale * factor),
  )

  if (nextScale === current.scale) return current

  /*
   * The offset is applied before the scale, so a point in viewport space
   * sits at `point = content * scale + offset`. Holding the point still
   * means solving for the new offset.
   */
  const contentX = (pointX - current.x) / current.scale
  const contentY = (pointY - current.y) / current.scale

  const x = pointX - contentX * nextScale
  const y = pointY - contentY * nextScale

  return { scale: nextScale, x, y }
}

/**
 * Keep the graph within reach of the viewport.
 *
 * Panning is only meaningful while the graph is larger than the viewport.
 * Once it fits, the offset is snapped back so the graph cannot be dragged
 * off into empty space and lost.
 */
export function clampPan(
  viewport: Viewport,
  bounds: Bounds,
  width: number,
  height: number,
): Viewport {
  const scaledWidth = bounds.width * viewport.scale
  const scaledHeight = bounds.height * viewport.scale

  // The graph is smaller than the viewport on an axis: centre it.
  const centreX = bounds.minX + bounds.width / 2
  const centreY = bounds.minY + bounds.height / 2

  if (scaledWidth <= width) {
    viewport.x = width / 2 - centreX * viewport.scale
  } else {
    const minX = width - bounds.maxX * viewport.scale
    const maxX = -bounds.minX * viewport.scale
    viewport.x = Math.min(maxX, Math.max(minX, viewport.x))
  }

  if (scaledHeight <= height) {
    viewport.y = height / 2 - centreY * viewport.scale
  } else {
    const minY = height - bounds.maxY * viewport.scale
    const maxY = -bounds.minY * viewport.scale
    viewport.y = Math.min(maxY, Math.max(minY, viewport.y))
  }

  return viewport
}
