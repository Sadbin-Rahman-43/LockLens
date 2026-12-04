/**
 * Geometry of the visualization field: node sizing, the measured bounding
 * box, and the viewport maths that fits, zooms and pans the graph.
 *
 * These are the rules that make the graph readable rather than merely
 * present, so they are asserted directly: a card must be big enough to
 * carry its text, the bounds must cover every drawn thing, and Fit must
 * never shrink the drawing past the point where the labels stop being
 * legible.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  JOB_HEIGHT,
  JOB_WIDTH,
  NODE_CLEARANCE,
  RESOURCE_HEIGHT,
  RESOURCE_WIDTH,
  layout,
  layoutWaitForGraph,
  measureBounds,
  type Bounds,
  type HoldEdgeShape,
  type JobNode,
  type WaitEdgeShape,
} from './layout.ts'
import {
  FIT_PADDING,
  MAX_FIT_SCALE,
  MIN_READABLE_SCALE,
  clampPan,
  fitToViewport,
  zoomAround,
  type Viewport,
} from './viewport.ts'
import type { JobSnapshot, TickSnapshot, WaitEdge } from './types.ts'

/** A minimal snapshot with the given jobs and wait edges. */
function makeSnapshot(
  jobs: Array<Partial<JobSnapshot> & { job_id: string }>,
  waitEdges: WaitEdge[] = [],
  ownership: Record<string, string | null> = {},
): TickSnapshot {
  return {
    tick: 1,
    policy: 'unrestricted',
    jobs: jobs.map((job) => ({
      name: job.job_id,
      role: 'replica',
      priority: 0,
      state: 'READY',
      step_index: 0,
      holding: [],
      waiting_for: null,
      ...job,
    })),
    ownership,
    wait_edges: waitEdges,
    events: [],
  }
}

/** A three-job cycle with the matching wait edges, as the engine records it. */
function cycleSnapshot(): TickSnapshot {
  return makeSnapshot(
    [
      { job_id: 'a', state: 'BLOCKED', waiting_for: 'b', holding: ['log-1'] },
      { job_id: 'b', state: 'BLOCKED', waiting_for: 'c', holding: ['log-2'] },
      { job_id: 'c', state: 'BLOCKED', waiting_for: 'a', holding: ['log-3'] },
    ],
    [
      { requester: 'a', holder: 'b', resource_id: 'log-1', tick: 1 },
      { requester: 'b', holder: 'c', resource_id: 'log-2', tick: 1 },
      { requester: 'c', holder: 'a', resource_id: 'log-3', tick: 1 },
    ],
    { 'log-1': 'a', 'log-2': 'b', 'log-3': 'c' },
  )
}

/* ------------------------------------------------------------------ */
/* Node sizing                                                         */
/* ------------------------------------------------------------------ */

describe('node dimensions', () => {
  it('gives a job card room for a title, a status line and a priority', () => {
    assert.ok(JOB_WIDTH >= 190, `job width ${JOB_WIDTH} is below 190`)
    assert.ok(JOB_WIDTH <= 220, `job width ${JOB_WIDTH} is above 220`)
    assert.ok(JOB_HEIGHT >= 75, `job height ${JOB_HEIGHT} is below 75`)
    assert.ok(JOB_HEIGHT <= 90, `job height ${JOB_HEIGHT} is above 90`)
  })

  it('gives a resource card room for a glyph, a name, an owner and a badge', () => {
    assert.ok(RESOURCE_WIDTH >= 160, `resource width ${RESOURCE_WIDTH} is below 160`)
    assert.ok(RESOURCE_WIDTH <= 190, `resource width ${RESOURCE_WIDTH} is above 190`)
    assert.ok(RESOURCE_HEIGHT >= 65, `resource height ${RESOURCE_HEIGHT} is below 65`)
    assert.ok(RESOURCE_HEIGHT <= 80, `resource height ${RESOURCE_HEIGHT} is above 80`)
  })

  it('places the drawn cards at the declared size', () => {
    const canvas = layout(
      cycleSnapshot(),
      ['log-1', 'log-2', 'log-3'],
      { 'log-1': 'Log 1', 'log-2': 'Log 2', 'log-3': 'Log 3' },
      ['a', 'b', 'c'],
    )

    for (const job of canvas.jobs) {
      assert.equal(job.width, JOB_WIDTH)
      assert.equal(job.height, JOB_HEIGHT)
    }
    for (const resource of canvas.resources) {
      assert.equal(resource.width, RESOURCE_WIDTH)
      assert.equal(resource.height, RESOURCE_HEIGHT)
    }
  })
})

/* ------------------------------------------------------------------ */
/* measureBounds                                                       */
/* ------------------------------------------------------------------ */

describe('measureBounds', () => {
  it('returns an empty extent when nothing was drawn', () => {
    const bounds = measureBounds([], [], [], [])

    assert.equal(bounds.width, 0)
    assert.equal(bounds.height, 0)
    assert.equal(bounds.minX, 0)
    assert.equal(bounds.maxX, 0)
  })

  it('covers all four corners of every card', () => {
    const job: JobNode = {
      jobId: 'a',
      name: 'a',
      role: 'replica',
      priority: 0,
      state: 'READY',
      waitingFor: null,
      holding: [],
      position: { x: 100, y: 200 },
      width: 200,
      height: 80,
      stepIndex: 0,
      focused: false,
      inCycle: false,
    }

    const bounds = measureBounds([job], [], [], [])

    assert.ok(bounds.minX <= 0, `left edge ${bounds.minX} cuts the card`)
    assert.ok(bounds.maxX >= 200, `right edge ${bounds.maxX} cuts the card`)
    assert.ok(bounds.minY <= 160, `top edge ${bounds.minY} cuts the card`)
    assert.ok(bounds.maxY >= 240, `bottom edge ${bounds.maxY} cuts the card`)
  })

  it('covers the bulge of a bowed edge, not just its endpoints', () => {
    const edge: WaitEdgeShape = {
      id: 'e',
      from: { x: 0, y: 0 },
      to: { x: 100, y: 0 },
      control: { x: 50, y: -80 },
      requester: 'a',
      holder: 'b',
      resourceId: 'log-1',
      resourceName: 'Log 1',
      resourceShortName: 'Log 1',
      cyclic: false,
      focused: false,
    }

    const bounds = measureBounds([], [], [edge], [])

    // The control point is the top of the curve, so it must be covered.
    assert.ok(bounds.minY <= -80, `top edge ${bounds.minY} misses the bow`)
  })

  it('covers a hold edge the same way', () => {
    const hold: HoldEdgeShape = {
      id: 'h',
      from: { x: 0, y: 0 },
      to: { x: 100, y: 0 },
      control: { x: 50, y: 60 },
      jobId: 'a',
      resourceId: 'log-1',
    }

    const bounds = measureBounds([], [], [], [hold])

    assert.ok(bounds.maxY >= 60, `bottom edge ${bounds.maxY} misses the bow`)
  })

  it('reports a width and height consistent with its own edges', () => {
    const job: JobNode = {
      jobId: 'a',
      name: 'a',
      role: 'replica',
      priority: 0,
      state: 'READY',
      waitingFor: null,
      holding: [],
      position: { x: 100, y: 100 },
      width: 100,
      height: 100,
      stepIndex: 0,
      focused: false,
      inCycle: false,
    }

    const bounds = measureBounds([job], [], [], [])

    assert.equal(bounds.width, bounds.maxX - bounds.minX)
    assert.equal(bounds.height, bounds.maxY - bounds.minY)
  })

  it('leaves room above a card for the IN CYCLE badge', () => {
    const job: JobNode = {
      jobId: 'a',
      name: 'a',
      role: 'replica',
      priority: 0,
      state: 'BLOCKED',
      waitingFor: null,
      holding: [],
      position: { x: 0, y: 0 },
      width: 100,
      height: 100,
      stepIndex: 0,
      focused: true,
      inCycle: true,
    }

    const bounds = measureBounds([job], [], [], [])

    // The badge sits above the card, so the bounds must reach past its top.
    assert.ok(bounds.minY < -50, `top edge ${bounds.minY} would clip the badge`)
  })

  it('measures the real topology, not an assumed canvas size', () => {
    const canvas = layout(
      cycleSnapshot(),
      ['log-1', 'log-2', 'log-3'],
      { 'log-1': 'Log 1', 'log-2': 'Log 2', 'log-3': 'Log 3' },
      ['a', 'b', 'c'],
    )

    const bounds = canvas.bounds

    for (const node of [...canvas.jobs, ...canvas.resources]) {
      assert.ok(
        node.position.x - node.width / 2 >= bounds.minX,
        'a card reaches past the left of the bounds',
      )
      assert.ok(
        node.position.x + node.width / 2 <= bounds.maxX,
        'a card reaches past the right of the bounds',
      )
      assert.ok(
        node.position.y - node.height / 2 >= bounds.minY,
        'a card reaches past the top of the bounds',
      )
      assert.ok(
        node.position.y + node.height / 2 <= bounds.maxY,
        'a card reaches past the bottom of the bounds',
      )
    }
  })
})

/* ------------------------------------------------------------------ */
/* fitToViewport                                                       */
/* ------------------------------------------------------------------ */

describe('fitToViewport', () => {
  const bounds: Bounds = { minX: 0, minY: 0, maxX: 1000, maxY: 500, width: 1000, height: 500 }

  it('does nothing when the viewport has no size', () => {
    const result = fitToViewport(bounds, 0, 0)

    assert.equal(result.scale, 1)
    assert.equal(result.x, 0)
    assert.equal(result.y, 0)
    assert.equal(result.overflows, false)
  })

  it('does nothing when the graph has no size', () => {
    const empty: Bounds = { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }

    const result = fitToViewport(empty, 800, 600)

    assert.equal(result.scale, 1)
    assert.equal(result.overflows, false)
  })

  it('centres the graph in the visible area', () => {
    const result = fitToViewport(bounds, 1000, 500)

    // The graph centre must land on the viewport centre.
    const graphCentreX = (bounds.minX + bounds.maxX) / 2
    const graphCentreY = (bounds.minY + bounds.maxY) / 2
    assert.ok(Math.abs(graphCentreX * result.scale + result.x - 500) < 0.001)
    assert.ok(Math.abs(graphCentreY * result.scale + result.y - 250) < 0.001)
  })

  it('fits the whole graph inside the padded area', () => {
    const width = 1400
    const height = 800
    const result = fitToViewport(bounds, width, height)

    const drawnWidth = bounds.width * result.scale
    const drawnHeight = bounds.height * result.scale

    assert.ok(drawnWidth <= width - FIT_PADDING * 2 + 0.001, 'the graph is too wide')
    assert.ok(drawnHeight <= height - FIT_PADDING * 2 + 0.001, 'the graph is too tall')
  })

  it('keeps the text readable rather than shrinking the graph to nothing', () => {
    // A graph far wider than the viewport would need a tiny scale to fit.
    const huge: Bounds = { minX: 0, minY: 0, maxX: 8000, maxY: 400, width: 8000, height: 400 }

    const result = fitToViewport(huge, 900, 600)

    assert.ok(
      result.scale >= MIN_READABLE_SCALE,
      `scale ${result.scale} is below the readable floor`,
    )
    assert.equal(result.overflows, true)
  })

  it('does not blow the graph up past the point where it makes sense', () => {
    const tiny: Bounds = { minX: 0, minY: 0, maxX: 100, maxY: 100, width: 100, height: 100 }

    const result = fitToViewport(tiny, 2000, 2000)

    assert.ok(result.scale <= MAX_FIT_SCALE, `scale ${result.scale} is above the ceiling`)
  })

  it('reports no overflow when the graph fits at a readable size', () => {
    const result = fitToViewport(bounds, 1400, 800)

    assert.equal(result.overflows, false)
  })
})

/* ------------------------------------------------------------------ */
/* zoomAround                                                          */
/* ------------------------------------------------------------------ */

describe('zoomAround', () => {
  const current: Viewport = { scale: 1, x: 0, y: 0 }

  it('keeps the point under the pointer under the pointer', () => {
    const pointX = 300
    const pointY = 200

    const next = zoomAround(current, 1.5, pointX, pointY, 0.45, 2.4)

    // The content under the pointer before the zoom.
    const contentX = (pointX - current.x) / current.scale
    const contentY = (pointY - current.y) / current.scale

    assert.ok(Math.abs(contentX * next.scale + next.x - pointX) < 0.001)
    assert.ok(Math.abs(contentY * next.scale + next.y - pointY) < 0.001)
  })

  it('will not zoom out past the minimum scale', () => {
    const next = zoomAround(current, 0.1, 0, 0, 0.45, 2.4)

    assert.equal(next.scale, 0.45)
  })

  it('will not zoom in past the maximum scale', () => {
    const next = zoomAround(current, 10, 0, 0, 0.45, 2.4)

    assert.equal(next.scale, 2.4)
  })

  it('changes nothing when the scale is already clamped', () => {
    const clamped: Viewport = { scale: 2.4, x: 10, y: 20 }

    const next = zoomAround(clamped, 10, 0, 0, 0.45, 2.4)

    assert.equal(next, clamped)
  })

  it('zooms around the viewport centre when no point is given', () => {
    // The centre of a 600x400 viewport.
    const next = zoomAround(current, 2, 300, 200, 0.45, 2.4)

    assert.equal(next.scale, 2)
    assert.ok(Math.abs(next.x + 300) < 0.001)
    assert.ok(Math.abs(next.y + 200) < 0.001)
  })
})

/* ------------------------------------------------------------------ */
/* clampPan                                                            */
/* ------------------------------------------------------------------ */

describe('clampPan', () => {
  const bounds: Bounds = { minX: 0, minY: 0, maxX: 2000, maxY: 1000, width: 2000, height: 1000 }

  it('centres the graph when it is smaller than the viewport', () => {
    const small: Bounds = { minX: 0, minY: 0, maxX: 200, maxY: 100, width: 200, height: 100 }

    const result = clampPan({ scale: 1, x: 999, y: 999 }, small, 800, 600)

    assert.ok(Math.abs(result.x - (400 - 100)) < 0.001)
    assert.ok(Math.abs(result.y - (300 - 50)) < 0.001)
  })

  it('keeps a graph that overflows reachable from every side', () => {
    const viewport: Viewport = { scale: 1, x: 0, y: 0 }

    const farLeft = clampPan({ ...viewport, x: 5000 }, bounds, 800, 600)
    assert.ok(farLeft.x <= 0, 'the graph was dragged out of reach on the left')

    const farRight = clampPan({ ...viewport, x: -5000 }, bounds, 800, 600)
    assert.ok(farRight.x >= 800 - 2000, 'the graph was dragged out of reach on the right')
  })

  it('does not let the graph drift out of reach vertically', () => {
    const result = clampPan({ scale: 1, x: 0, y: 5000 }, bounds, 800, 600)

    assert.ok(result.y <= 0)
  })
})

/* ------------------------------------------------------------------ */
/* The wait-for ring                                                    */
/* ------------------------------------------------------------------ */

describe('layoutWaitForGraph', () => {
  it('places every job on the ring', () => {
    const snapshot = cycleSnapshot()

    const graph = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], 600)

    assert.equal(graph.positions.size, 3)
    assert.deepEqual(graph.order, ['a', 'b', 'c'])
  })

  it('places the cycle members first so the ring is contiguous', () => {
    const snapshot = cycleSnapshot()

    const graph = layoutWaitForGraph(snapshot, ['c', 'b', 'a'], 600)

    assert.deepEqual(graph.order, ['c', 'b', 'a'])
  })

  it('keeps the ring inside the area it is drawn in', () => {
    const snapshot = cycleSnapshot()
    const size = 600

    const graph = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], size)

    for (const position of graph.positions.values()) {
      assert.ok(position.x >= 0 && position.x <= size, `x ${position.x} is outside`)
      assert.ok(position.y >= 0 && position.y <= size, `y ${position.y} is outside`)
    }
  })

  it('keeps the jobs apart so their labels do not collide', () => {
    const snapshot = cycleSnapshot()

    const graph = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], 600)

    const points = [...graph.positions.values()]
    for (let i = 0; i < points.length; i += 1) {
      for (let j = i + 1; j < points.length; j += 1) {
        const dx = points[i].x - points[j].x
        const dy = points[i].y - points[j].y
        const distance = Math.hypot(dx, dy)
        assert.ok(distance > 100, `two ring nodes are only ${distance} apart`)
      }
    }
  })

  it('still draws the jobs when there is no cycle at all', () => {
    const snapshot = makeSnapshot([{ job_id: 'a' }, { job_id: 'b' }])

    const graph = layoutWaitForGraph(snapshot, [], 600)

    assert.equal(graph.positions.size, 2)
  })

  it('centres the ring in the area it is drawn in', () => {
    const snapshot = cycleSnapshot()

    const graph = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], 600, 1200, 600)

    const points = [...graph.positions.values()]
    const centreX =
      points.reduce((sum, point) => sum + point.x, 0) / points.length
    const centreY =
      points.reduce((sum, point) => sum + point.y, 0) / points.length

    assert.ok(Math.abs(centreX - 600) < 1, `ring centre x ${centreX} is off`)
    assert.ok(Math.abs(centreY - 300) < 1, `ring centre y ${centreY} is off`)
  })

  it('uses the width of a wide panel rather than leaving it empty', () => {
    const snapshot = cycleSnapshot()

    const square = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], 600, 600, 600)
    const wide = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], 600, 1200, 600)

    const spread = (graph: typeof square) => {
      const xs = [...graph.positions.values()].map((point) => point.x)
      return Math.max(...xs) - Math.min(...xs)
    }

    assert.ok(
      spread(wide) > spread(square),
      'the ring did not widen with the panel',
    )
  })

  it('keeps the ring inside a wide panel', () => {
    const snapshot = cycleSnapshot()
    const width = 1200
    const height = 600

    const graph = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], height, width, height)

    for (const position of graph.positions.values()) {
      assert.ok(position.x >= 0 && position.x <= width, `x ${position.x} is outside`)
      assert.ok(position.y >= 0 && position.y <= height, `y ${position.y} is outside`)
    }
  })

  it('reports the area it was laid out in', () => {
    const snapshot = cycleSnapshot()

    const graph = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], 500, 1200, 500)

    assert.equal(graph.width, 1200)
    assert.equal(graph.height, 500)
  })

  it('keeps neighbouring cards from touching on a wide panel', () => {
    const snapshot = cycleSnapshot()
    const width = 1400
    const height = 420

    const graph = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], height, width, height)

    const points = [...graph.positions.values()]
    for (let i = 0; i < points.length; i += 1) {
      for (let j = i + 1; j < points.length; j += 1) {
        const distance = Math.hypot(
          points[i].x - points[j].x,
          points[i].y - points[j].y,
        )
        assert.ok(
          distance > NODE_CLEARANCE * 2,
          `two ring cards are only ${Math.round(distance)} apart`,
        )
      }
    }
  })

  /*
   * The ring is sized for the cards that are actually drawn on it.
   *
   * The clearance is taken from the radius the cards are drawn at, so the
   * ring is laid out for the cards that appear rather than for a card of
   * an assumed size. A ring laid out for cards larger than the ones
   * drawn is squeezed into a narrow column, and the viewer has to zoom
   * out to find the jobs.
   */
  it('keeps the cards inside the area for the radius they are drawn at', () => {
    const snapshot = cycleSnapshot()
    const width = 1048
    const height = 414
    const radius = 58

    const graph = layoutWaitForGraph(
      snapshot,
      ['a', 'b', 'c'],
      height,
      width,
      height,
      radius,
    )

    for (const position of graph.positions.values()) {
      assert.ok(
        position.x - radius >= 0,
        `the card at x ${position.x} runs off the left edge`,
      )
      assert.ok(
        position.x + radius <= width,
        `the card at x ${position.x} runs off the right edge`,
      )
      assert.ok(
        position.y - radius >= 0,
        `the card at y ${position.y} runs off the top edge`,
      )
      assert.ok(
        position.y + radius <= height,
        `the card at y ${position.y} runs off the bottom edge`,
      )
    }
  })

  it('uses the width of a wide panel even when the ring is short', () => {
    const snapshot = cycleSnapshot()
    const width = 1048
    const height = 414

    const graph = layoutWaitForGraph(
      snapshot,
      ['a', 'b', 'c'],
      height,
      width,
      height,
      58,
    )

    const xs = [...graph.positions.values()].map((point) => point.x)
    const spread = Math.max(...xs) - Math.min(...xs)

    // The ring has to reach across a real part of the panel, not sit in
    // a narrow column in the middle of it.
    assert.ok(
      spread > width * 0.5,
      `the ring only spread ${Math.round(spread)} of ${width}`,
    )
  })

  it('grows the ring when the cards are drawn smaller', () => {
    const snapshot = cycleSnapshot()
    const width = 1200
    const height = 600

    const big = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], height, width, height, 76)
    const small = layoutWaitForGraph(snapshot, ['a', 'b', 'c'], height, width, height, 58)

    const spread = (graph: typeof big) => {
      const xs = [...graph.positions.values()].map((point) => point.x)
      return Math.max(...xs) - Math.min(...xs)
    }

    // Smaller cards need less room, so the ring can be wider.
    assert.ok(
      spread(small) >= spread(big),
      'a ring of smaller cards did not use the space available',
    )
  })
})
