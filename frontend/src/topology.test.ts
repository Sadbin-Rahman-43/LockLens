/**
 * The circular topology of the service map.
 *
 * The map is read at a glance, so the geometry has to hold up without the
 * viewer having to scroll or zoom. The rules that make that possible are
 * asserted here rather than left to the eye: the locks sit inwards of the
 * jobs that want them, the nodes keep their place between ticks, the
 * labels never land on one another, and every tick's events are turned
 * into something the map can show.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  activityFor,
  pillLabel,
  pillWidth,
  topologyLayout,
  RING_SQUASH,
  type Topology,
  type TopologyNode,
} from './topology.ts'
import type { JobSnapshot, TickSnapshot, WaitEdge } from './types.ts'

/** The width a name pill takes for a given name. */
const PILL_WIDTH_PER_CHAR = 9.6
const PILL_PADDING = 22

/** The width of the pill that carries a name. */
function expectedPillWidth(name: string): number {
  return Math.max(
    Math.round(name.length * PILL_WIDTH_PER_CHAR + PILL_PADDING),
    0,
  )
}

/**
 * The rectangle a name pill covers, in map coordinates.
 *
 * The pill is centred on the node and pushed away from the middle of the
 * map by the node radius and the gap under it.
 */
function pillRect(node: TopologyNode): {
  left: number
  right: number
  top: number
  bottom: number
} {
  const half = pillWidth(node.shortName) / 2
  const offset = node.radius + 10

  // A sideways pill sits beside the circle; the others sit above or below.
  if (node.labelSide === 'left' || node.labelSide === 'right') {
    const centreX =
      node.position.x + (node.labelSide === 'left' ? -offset - half : offset + half)
    return {
      left: centreX - half,
      right: centreX + half,
      top: node.position.y - 15,
      bottom: node.position.y + 15,
    }
  }

  const centreY = node.position.y + (node.labelSide === 'down' ? offset : -offset)
  return {
    left: node.position.x - half,
    right: node.position.x + half,
    top: centreY - 15,
    bottom: centreY + 15,
  }
}

/** Every node on the map, whether it is a job or a lock. */
function allNodes(layout: Topology): TopologyNode[] {
  return [...layout.jobs, ...layout.resources]
}

/** A minimal snapshot with the given jobs and wait edges. */
function makeSnapshot(
  jobs: Array<Partial<JobSnapshot> & { job_id: string }>,
  waitEdges: WaitEdge[] = [],
  ownership: Record<string, string | null> = {},
  events: string[] = [],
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
    events,
  }
}

/**
 * The deadlock the engine reports: three replicas each holding the segment
 * the next one wants.
 */
function deadlockSnapshot(): TickSnapshot {
  return makeSnapshot(
    [
      { job_id: 'Replica EU', state: 'BLOCKED', waiting_for: 'Replica APAC' },
      { job_id: 'Replica APAC', state: 'BLOCKED', waiting_for: 'Replica US' },
      { job_id: 'Replica US', state: 'BLOCKED', waiting_for: 'Replica EU' },
      { job_id: 'Log compactor', state: 'READY' },
      { job_id: 'Cluster monitor', state: 'READY' },
    ],
    [
      {
        requester: 'Replica EU',
        holder: 'Replica APAC',
        resource_id: 'seg-1',
        tick: 1,
      },
      {
        requester: 'Replica APAC',
        holder: 'Replica US',
        resource_id: 'seg-3',
        tick: 1,
      },
      {
        requester: 'Replica US',
        holder: 'Replica EU',
        resource_id: 'seg-2',
        tick: 1,
      },
    ],
    { 'seg-1': 'Replica EU', 'seg-3': 'Replica APAC', 'seg-2': 'Replica US' },
  )
}

const RESOURCE_NAMES = {
  'seg-1': 'WAL segment 1',
  'seg-2': 'WAL segment 2',
  'seg-3': 'WAL segment 3',
}

const CYCLE = ['Replica EU', 'Replica APAC', 'Replica US']

/* ------------------------------------------------------------------ */
/* The two kinds of node                                               */
/* ------------------------------------------------------------------ */

describe('topology node kinds', () => {
  it('draws a job and a lock for every job in the snapshot', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    assert.equal(layout.jobs.length, 5)
    assert.equal(layout.resources.length, 3)
  })

  it('puts the locks inwards of the jobs that want them', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    /*
     * The rings are ellipses, so the distance from the centre is measured
     * on the ellipse: a point is on it when (x/rx)² + (y/ry)² is 1.
     *
     * Both are measured against the job ring, because the question is
     * whether a lock sits inwards of the jobs rather than how far round
     * its own ring it is.
     */
    const onJobRing = (node: TopologyNode) =>
      Math.sqrt(
        (node.position.x / layout.jobRadius) ** 2 +
          (node.position.y / (layout.jobRadius * RING_SQUASH)) ** 2,
      )

    const jobRadius = onJobRing(layout.jobs[0])
    const lockRadius = onJobRing(layout.resources[0])

    assert.ok(
      lockRadius < jobRadius,
      `locks sit at ${lockRadius.toFixed(2)} and jobs at ${jobRadius.toFixed(2)}`,
    )
  })

  it('gives a job a bigger circle than a lock', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    const job = layout.jobs.find((node) => node.inCycle)
    const lock = layout.resources.find((node) => node.inCycle)
    assert.ok(job && lock, 'the fixture has no cycle members')

    assert.ok(
      job.radius > lock.radius,
      `the cycle job is ${job.radius} and the cycle lock is ${lock.radius}`,
    )
  })

  it('keeps every lock on one ring', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    /*
     * The rings are ellipses, so the distance from the centre is measured
     * on the ellipse rather than as a straight line.
     */
    const rx = layout.resourceRadius
    const ry = layout.resourceRadius * RING_SQUASH

    const radii = layout.resources.map(
      (node) =>
        Math.sqrt(
          (node.position.x / rx) ** 2 + (node.position.y / ry) ** 2,
        ),
    )

    const spread = Math.max(...radii) - Math.min(...radii)
    assert.ok(spread < 0.01, `the locks are spread over ${spread.toFixed(3)}`)
  })
})

/* ------------------------------------------------------------------ */
/* Stable positions                                                    */
/* ------------------------------------------------------------------ */

describe('topology stable positions', () => {
  it('keeps a job in the same place while its role is unchanged', () => {
    /*
     * The whole point of a stable layout is that the viewer can follow a
     * job through the run. A job that stays running stays running, so it
     * stays exactly where it was.
     */
    const first = makeSnapshot([
      { job_id: 'Replica EU', state: 'RUNNING' },
      { job_id: 'Replica APAC', state: 'READY' },
    ])
    const second = makeSnapshot(
      [
        { job_id: 'Replica EU', state: 'RUNNING' },
        { job_id: 'Replica APAC', state: 'READY' },
      ],
      [],
      {},
      ['Replica EU acquired seg-1'],
    )

    const before = topologyLayout(first, ['seg-1'], RESOURCE_NAMES)
    const after = topologyLayout(second, ['seg-1'], RESOURCE_NAMES)

    for (const job of after.jobs) {
      const earlier = before.jobs.find((node) => node.id === job.id)
      assert.ok(earlier, `${job.id} went missing`)
      assert.equal(job.position.x, earlier.position.x, `${job.id} moved`)
      assert.equal(job.position.y, earlier.position.y, `${job.id} moved`)
    }
  })

  it('keeps the quiet jobs on the quiet arc', () => {
    /*
     * The jobs that are not part of the conflict belong together at the
     * bottom, so the picture has a shape rather than being a scatter.
     */
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    for (const job of layout.jobs) {
      if (job.inCycle || job.state === 'BLOCKED') continue
      assert.ok(
        job.position.y > 0,
        `${job.shortName} is not in the lower half of the map`,
      )
    }
  })

  it('keeps the conflict together on the upper arc', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    for (const job of layout.jobs) {
      if (!job.inCycle) continue
      assert.ok(
        job.position.y < 0,
        `${job.shortName} is not in the upper half of the map`,
      )
    }
  })

  it('keeps a job in the same place when the cycle forms', () => {
    /*
     * The cycle must not reorder the jobs that are already on the
     * conflicting arc. If it did, the loop would spread apart on the tick
     * it forms and the viewer would lose track of which node is which.
     */
    const before = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
    )
    const after = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    for (const job of after.jobs) {
      const earlier = before.jobs.find((node) => node.id === job.id)
      assert.ok(earlier, `${job.id} was missing before the cycle formed`)
      assert.equal(
        job.position.x,
        earlier.position.x,
        `${job.id} moved when the cycle formed`,
      )
      assert.equal(
        job.position.y,
        earlier.position.y,
        `${job.id} moved when the cycle formed`,
      )
    }
  })

  it('keeps a lock in the same place when the conflict reaches it', () => {
    /*
     * The guarantee is about one workload: a lock that somebody starts
     * waiting for changes size and colour, but it must not move around
     * the ring. The workload itself is the same in both frames here — the
     * same three locks exist — and only the wait edges differ.
     *
     * The lock does change *radius* when the conflict reaches it: it
     * comes inwards towards the middle of the drawing, where the loop it
     * belongs to is. What must not change is its bearing, because that is
     * what the viewer navigates by.
     */
    const quiet = makeSnapshot(
      [
        { job_id: 'Replica EU', state: 'RUNNING' },
        { job_id: 'Replica APAC', state: 'READY' },
      ],
      [],
      { 'seg-1': 'Replica EU', 'seg-2': null, 'seg-3': null },
    )
    const contended = makeSnapshot(
      [
        { job_id: 'Replica EU', state: 'BLOCKED' },
        { job_id: 'Replica APAC', state: 'READY' },
      ],
      [
        {
          requester: 'Replica EU',
          holder: 'Replica APAC',
          resource_id: 'seg-1',
          tick: 1,
        },
      ],
      { 'seg-1': 'Replica EU', 'seg-2': null, 'seg-3': null },
    )

    const before = topologyLayout(
      quiet,
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      [],
      {},
      false,
      true,
      ['seg-1'],
    )
    const after = topologyLayout(
      contended,
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      [],
      {},
      false,
      true,
      ['seg-1'],
    )

    const earlier = before.resources.find((node) => node.id === 'seg-1')
    const later = after.resources.find((node) => node.id === 'seg-1')

    assert.ok(earlier && later, 'the lock went missing')

    /*
     * The bearing is what has to hold. The distance from the centre may
     * change, because a lock that the conflict has reached moves inwards
     * towards the loop.
     */
    const bearingOf = (node: { x: number; y: number }) =>
      Math.atan2(node.y, node.x)
    assert.equal(
      bearingOf(later.position),
      bearingOf(earlier.position),
      'the lock moved around the ring',
    )
  })

  it('keeps a lock in the same place across the whole run', () => {
    /*
     * The strongest form of the guarantee: the locks the run contends for
     * are named up front, and a lock's place never changes because of
     * what a particular tick is doing.
     */
    const contended = ['seg-1', 'seg-2', 'seg-3']

    const quiet = topologyLayout(
      makeSnapshot([
        { job_id: 'Replica EU', state: 'RUNNING' },
        { job_id: 'Replica APAC', state: 'READY' },
      ]),
      ['seg-1', 'seg-2', 'seg-3', 'disk-a'],
      { ...RESOURCE_NAMES, 'disk-a': 'Disk group A' },
      [],
      {},
      false,
      true,
      contended,
    )

    const busy = topologyLayout(
      makeSnapshot(
        [
          { job_id: 'Replica EU', state: 'BLOCKED' },
          { job_id: 'Replica APAC', state: 'READY' },
        ],
        [
          {
            requester: 'Replica EU',
            holder: 'Replica APAC',
            resource_id: 'seg-1',
            tick: 1,
          },
        ],
        { 'seg-1': 'Replica EU' },
      ),
      ['seg-1', 'seg-2', 'seg-3', 'disk-a'],
      { ...RESOURCE_NAMES, 'disk-a': 'Disk group A' },
      [],
      {},
      false,
      true,
      contended,
    )

    for (const lock of busy.resources) {
      const earlier = quiet.resources.find((node) => node.id === lock.id)
      assert.ok(earlier, `${lock.id} was missing from the quiet frame`)
      assert.equal(
        lock.position.x,
        earlier.position.x,
        `${lock.id} moved when the conflict reached it`,
      )
      assert.equal(
        lock.position.y,
        earlier.position.y,
        `${lock.id} moved when the conflict reached it`,
      )
    }
  })

  it('keeps the locks in place when the idle ones are hidden', () => {    /*
     * Hiding the idle locks is a display filter, not a change to the
     * workload. The locks that remain must not be squeezed together or
     * spread apart by it, so they keep the places the full workload gave
     * them.
     */
    const full = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3', 'seg-4'],
      { ...RESOURCE_NAMES, 'seg-4': 'Disk group A' },
      CYCLE,
    )
    const filtered = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3', 'seg-4'],
      { ...RESOURCE_NAMES, 'seg-4': 'Disk group A' },
      CYCLE,
      {},
      false,
      false,
    )

    assert.ok(filtered.resources.length < full.resources.length)

    for (const lock of filtered.resources) {
      const earlier = full.resources.find((node) => node.id === lock.id)
      assert.ok(earlier, `${lock.id} was missing from the full layout`)
      assert.equal(lock.position.x, earlier.position.x, `${lock.id} moved`)
      assert.equal(lock.position.y, earlier.position.y, `${lock.id} moved`)
    }
  })
})

/* ------------------------------------------------------------------ */
/* The size says how much the node matters                             */
/* ------------------------------------------------------------------ */

describe('topology node sizing', () => {
  it('makes the cycle members the biggest circles', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    const cycleJobs = layout.jobs.filter((node) => node.inCycle)
    const quietJobs = layout.jobs.filter((node) => !node.inCycle)

    for (const cycleJob of cycleJobs) {
      for (const quietJob of quietJobs) {
        assert.ok(
          cycleJob.radius > quietJob.radius,
          `${cycleJob.id} is ${cycleJob.radius} and ${quietJob.id} is ${quietJob.radius}`,
        )
      }
    }
  })

  it('makes a blocked job bigger than a running one', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    const blocked = layout.jobs.find((node) => node.state === 'BLOCKED')
    const ready = layout.jobs.find((node) => node.state === 'READY')
    assert.ok(blocked && ready, 'the fixture has no blocked or ready job')

    assert.ok(
      blocked.radius > ready.radius,
      `the blocked job is ${blocked.radius} and the ready one is ${ready.radius}`,
    )
  })

  it('makes a contested lock bigger than an idle one', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3', 'seg-4'],
      { ...RESOURCE_NAMES, 'seg-4': 'Disk group A' },
      CYCLE,
    )

    const contested = layout.resources.find((node) => node.id === 'seg-1')
    const idle = layout.resources.find((node) => node.id === 'seg-4')
    assert.ok(contested && idle, 'the fixture is missing a lock')

    assert.ok(
      contested.radius > idle.radius,
      `the contended lock is ${contested.radius} and the idle one is ${idle.radius}`,
    )
  })
})

/* ------------------------------------------------------------------ */
/* The conflict                                                        */
/* ------------------------------------------------------------------ */

describe('topology conflict', () => {
  it('marks the cycle members as part of the cycle', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    const cycleJobs = layout.jobs.filter(
      (node) => node.kind === 'job' && node.inCycle,
    )
    assert.deepEqual(
      cycleJobs.map((node) => node.id).sort(),
      [...CYCLE].sort(),
    )
  })

  it('marks the edges of the cycle as cyclic', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    /*
     * The cycle is made of two kinds of edge: the three requests and the
     * three holdings that close the loop. Both are marked, because both
     * are part of the deadlock.
     */
    const cycleEdges = layout.edges.filter((edge) => edge.cyclic)
    assert.equal(cycleEdges.length, 6)

    const requests = cycleEdges.filter((edge) => edge.relation === 'request')
    const holdings = cycleEdges.filter((edge) => edge.relation === 'ownership')
    assert.equal(requests.length, 3)
    assert.equal(holdings.length, 3)
  })

  it('draws both a request and an ownership for a lock that is held', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    const relations = new Set(layout.edges.map((edge) => edge.relation))
    assert.ok(relations.has('request'), 'no request edge was drawn')
    assert.ok(relations.has('ownership'), 'no ownership edge was drawn')
  })

  it('points an ownership edge at the job that holds the lock', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    /*
     * The ownership map is the authority on who holds a lock. The wait
     * edge for seg-1 names Replica APAC, because that is the job the
     * requester is waiting for, but the lock itself is held by Replica
     * EU. Reading the wait edge for the ownership would put the holder
     * on the wrong end of the loop.
     */
    const ownership = layout.edges.find(
      (edge) => edge.relation === 'ownership' && edge.resourceId === 'seg-1',
    )
    assert.ok(ownership, 'seg-1 has no ownership edge')
    assert.equal(ownership.jobId, 'Replica EU')
  })

  it('emphasises the cycle members and the blocked jobs', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    for (const job of layout.jobs) {
      const inCycle = CYCLE.includes(job.id)
      const blocked = job.state === 'BLOCKED'
      assert.equal(
        job.emphasised,
        inCycle || blocked,
        `${job.id} is emphasised=${job.emphasised}`,
      )
    }
  })

  it('leaves the quiet jobs unemphasised', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    const quiet = layout.jobs.filter(
      (node) => !CYCLE.includes(node.id) && node.state !== 'BLOCKED',
    )

    assert.ok(quiet.length > 0, 'the fixture has no quiet jobs')
    for (const job of quiet) {
      assert.equal(job.emphasised, false, `${job.id} is emphasised`)
    }
  })
})

/* ------------------------------------------------------------------ */
/* The name pills                                                      */
/* ------------------------------------------------------------------ */

describe('topology name pills', () => {
  it('never puts two name pills on top of one another', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    const pills = allNodes(layout).map((node) => ({ node, rect: pillRect(node) }))

    for (let i = 0; i < pills.length; i += 1) {
      for (let j = i + 1; j < pills.length; j += 1) {
        const a = pills[i]
        const b = pills[j]
        const dx =
          Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left)
        const dy =
          Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top)

        assert.ok(
          dx <= 0 || dy <= 0,
          `the pills for ${a.node.shortName} and ${b.node.shortName} overlap`,
        )
      }
    }
  })

  it('never puts a name pill on top of another node', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    const pills = allNodes(layout).map((node) => ({ node, rect: pillRect(node) }))

    for (const { node, rect } of pills) {
      for (const other of allNodes(layout)) {
        if (other.id === node.id) continue
        const dx =
          Math.min(rect.right, other.position.x + other.radius) -
          Math.max(rect.left, other.position.x - other.radius)
        const dy =
          Math.min(rect.bottom, other.position.y + other.radius) -
          Math.max(rect.top, other.position.y - other.radius)

        assert.ok(
          dx <= 0 || dy <= 0,
          `the pill for ${node.shortName} covers ${other.shortName}`,
        )
      }
    }
  })

  it('sends the job pills away from the middle of the map', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    for (const node of layout.jobs) {
      const above = node.position.y < 0
      const expected = above ? 'up' : 'down'
      assert.equal(
        node.labelSide,
        expected,
        `${node.shortName} sends its pill the wrong way`,
      )
    }
  })

  it('sends the lock pills towards the middle, clear of the job ring', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    for (const node of layout.resources) {
      const above = node.position.y < 0
      const expected = above ? 'down' : 'up'
      assert.equal(
        node.labelSide,
        expected,
        `${node.shortName} sends its pill the wrong way`,
      )
    }
  })

  it('sizes the pill from the text it carries', () => {
    assert.equal(pillWidth('APAC'), expectedPillWidth('APAC'))
    assert.ok(pillWidth('a longer name') > pillWidth('short'))
  })

  it('keeps the pills of several idle locks apart', () => {
    /*
     * Two quiet locks with long names on the same small ring is the case
     * that puts their pills on top of one another, so it is checked
     * directly rather than only through the deadlock fixture.
     */
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3', 'seg-4', 'seg-5'],
      {
        ...RESOURCE_NAMES,
        'seg-4': 'Disk group A',
        'seg-5': 'Replication lock',
      },
      CYCLE,
    )

    const idle = layout.resources.filter((node) => !node.emphasised)
    assert.ok(idle.length >= 2, 'the fixture has no idle locks')

    const rects = idle.map((node) => ({ node, rect: pillRect(node) }))

    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]
        const b = rects[j]
        const dx =
          Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left)
        const dy =
          Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top)

        assert.ok(
          dx <= 0 || dy <= 0,
          `the pills for ${a.node.shortName} and ${b.node.shortName} overlap`,
        )
      }
    }
  })

  it('keeps the pills of the locks apart in the real workload', () => {
    /*
     * The run the console actually shows has five locks with long names,
     * three of which are the ones the deadlock is over. This is the case
     * that was breaking: the pills of two neighbouring locks met.
     */
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3', 'disk-a', 'repl-lock'],
      {
        ...RESOURCE_NAMES,
        'disk-a': 'Disk group A',
        'repl-lock': 'Replication lock',
      },
      CYCLE,
    )

    const rects = layout.resources.map((node) => ({
      node,
      rect: pillRect(node),
    }))

    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]
        const b = rects[j]
        const dx =
          Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left)
        const dy =
          Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top)

        assert.ok(
          dx <= 0 || dy <= 0,
          `the pills for ${a.node.shortName} and ${b.node.shortName} overlap`,
        )
      }
    }
  })

  it('keeps the pills of the jobs and the locks apart', () => {
    /*
     * A lock in the middle of the drawing and a job on the outer ring can
     * end up with their pills on top of one another, because the inner
     * ring is close enough to the outer one for the pills to reach.
     */
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3', 'disk-a', 'repl-lock'],
      {
        ...RESOURCE_NAMES,
        'disk-a': 'Disk group A',
        'repl-lock': 'Replication lock',
      },
      CYCLE,
    )

    const rects = allNodes(layout).map((node) => ({
      node,
      rect: pillRect(node),
    }))

    for (let i = 0; i < rects.length; i += 1) {
      for (let j = i + 1; j < rects.length; j += 1) {
        const a = rects[i]
        const b = rects[j]
        const dx =
          Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left)
        const dy =
          Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top)

        assert.ok(
          dx <= 0 || dy <= 0,
          `the pills for ${a.node.shortName} and ${b.node.shortName} overlap`,
        )
      }
    }
  })
})

/* ------------------------------------------------------------------ */
/* The filters                                                         */
/* ------------------------------------------------------------------ */

describe('topology ring split', () => {
  /*
   * The five locks of the real workload: three the run fights over and two
   * that are only context.
   */
  const REAL_NAMES = {
    'log-1': 'WAL segment 1',
    'log-2': 'WAL segment 2',
    'log-3': 'WAL segment 3',
    'disk-a': 'Disk group A',
    'repl-lock': 'Replication lock',
  }

  const REAL_CYCLE = ['replica-apac', 'replica-eu', 'replica-us']

  function realSnapshot(): TickSnapshot {
    return makeSnapshot(
      [
        { job_id: 'replica-apac', state: 'BLOCKED', waiting_for: 'replica-eu' },
        { job_id: 'replica-eu', state: 'BLOCKED', waiting_for: 'replica-us' },
        { job_id: 'replica-us', state: 'BLOCKED', waiting_for: 'replica-apac' },
        { job_id: 'log-compactor', state: 'READY' },
        { job_id: 'cluster-monitor', state: 'READY' },
      ],
      [
        {
          requester: 'replica-apac',
          holder: 'replica-eu',
          resource_id: 'log-1',
          tick: 19,
        },
        {
          requester: 'replica-eu',
          holder: 'replica-us',
          resource_id: 'log-3',
          tick: 19,
        },
        {
          requester: 'replica-us',
          holder: 'replica-apac',
          resource_id: 'log-2',
          tick: 19,
        },
      ],
      {
        'log-1': 'replica-eu',
        'log-3': 'replica-apac',
        'log-2': 'replica-us',
      },
    )
  }

  const ALL_LOCKS = ['log-1', 'log-2', 'log-3', 'disk-a', 'repl-lock']

  it('puts the contended locks on the upper arc and the idle ones below', () => {
    const layout = topologyLayout(
      realSnapshot(),
      ALL_LOCKS,
      REAL_NAMES,
      REAL_CYCLE,
      {},
      false,
      true,
      ['log-1', 'log-2', 'log-3'],
    )

    const lock = (id: string) =>
      allNodes(layout).find((node) => node.id === id) as TopologyNode

    for (const id of ['log-1', 'log-2', 'log-3']) {
      assert.ok(
        lock(id).position.y < 0,
        `${id} should sit on the upper arc, at y ${lock(id).position.y}`,
      )
    }

    for (const id of ['disk-a', 'repl-lock']) {
      assert.ok(
        lock(id).position.y > 0,
        `${id} should sit on the lower arc, at y ${lock(id).position.y}`,
      )
    }
  })

  it('keeps the idle locks further out than the contended ones', () => {
    const layout = topologyLayout(
      realSnapshot(),
      ALL_LOCKS,
      REAL_NAMES,
      REAL_CYCLE,
      {},
      false,
      true,
      ['log-1', 'log-2', 'log-3'],
    )

    const radiusOf = (id: string) => {
      const node = allNodes(layout).find((n) => n.id === id) as TopologyNode
      return Math.hypot(node.position.x, node.position.y)
    }

    assert.ok(radiusOf('disk-a') > radiusOf('log-1'))
    assert.ok(radiusOf('repl-lock') > radiusOf('log-1'))
  })

  it('falls back to the locks waited for on this tick when the run set is empty', () => {
    const layout = topologyLayout(
      realSnapshot(),
      ALL_LOCKS,
      REAL_NAMES,
      REAL_CYCLE,
      {},
      false,
      true,
      [],
    )

    const lock = (id: string) =>
      allNodes(layout).find((node) => node.id === id) as TopologyNode

    assert.ok(lock('log-1').position.y < 0)
    assert.ok(lock('disk-a').position.y > 0)
  })
})

describe('topology filters', () => {
  it('drops the quiet jobs when only the conflict is asked for', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
      {},
      true,
      true,
    )

    const jobs = layout.jobs
    assert.equal(jobs.length, 3)
    for (const job of jobs) {
      assert.ok(CYCLE.includes(job.id), `${job.id} is not part of the cycle`)
    }
  })

  it('keeps a lock nobody is waiting for out of the map when idle locks are hidden', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3', 'seg-4'],
      { ...RESOURCE_NAMES, 'seg-4': 'Disk group A' },
      CYCLE,
      {},
      false,
      false,
    )

    const lock = allNodes(layout).find((node) => node.id === 'seg-4')
    assert.equal(lock, undefined, 'the idle lock is still on the map')
  })

  it('keeps a lock somebody is waiting on even when it is not in the cycle', () => {
    const snapshot = deadlockSnapshot()
    snapshot.wait_edges.push({
      requester: 'Cluster monitor',
      holder: 'Log compactor',
      resource_id: 'seg-4',
      tick: 1,
    })

    const layout = topologyLayout(
      snapshot,
      ['seg-1', 'seg-2', 'seg-3', 'seg-4'],
      { ...RESOURCE_NAMES, 'seg-4': 'Disk group A' },
      CYCLE,
      {},
      false,
      false,
    )

    const lock = allNodes(layout).find((node) => node.id === 'seg-4')
    assert.ok(lock, 'the contended lock was dropped')
  })
})

/* ------------------------------------------------------------------ */
/* The bounds                                                          */
/* ------------------------------------------------------------------ */

describe('topology bounds', () => {
  it('covers every node and its label pill', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    for (const node of allNodes(layout)) {
      const rect = pillRect(node)

      assert.ok(
        rect.left >= layout.bounds.minX,
        `the pill for ${node.shortName} reaches past the left of the bounds`,
      )
      assert.ok(
        rect.right <= layout.bounds.maxX,
        `the pill for ${node.shortName} reaches past the right of the bounds`,
      )
      assert.ok(
        rect.top >= layout.bounds.minY,
        `the pill for ${node.shortName} reaches past the top of the bounds`,
      )
      assert.ok(
        rect.bottom <= layout.bounds.maxY,
        `the pill for ${node.shortName} reaches past the bottom of the bounds`,
      )
    }
  })

  it('reports the width and height of the drawing', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    assert.equal(
      layout.bounds.width,
      layout.bounds.maxX - layout.bounds.minX,
    )
    assert.equal(
      layout.bounds.height,
      layout.bounds.maxY - layout.bounds.minY,
    )
    assert.ok(layout.bounds.width > 0, 'the drawing has no width')
    assert.ok(layout.bounds.height > 0, 'the drawing has no height')
  })
})

/* ------------------------------------------------------------------ */
/* What happened on this tick                                          */
/* ------------------------------------------------------------------ */

describe('topology tick activity', () => {
  it('reads an acquisition off the tick', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'Replica EU', state: 'RUNNING' }],
      [],
      {},
      ['Replica EU acquired seg-1'],
    )

    assert.equal(activityFor(snapshot, 'Replica EU'), 'acquired')
  })

  it('reads a block off the tick', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'Replica EU', state: 'BLOCKED' }],
      [],
      {},
      ['Replica EU blocked on seg-1 held by Replica APAC'],
    )

    assert.equal(activityFor(snapshot, 'Replica EU'), 'blocked')
  })

  it('reads a release off the tick', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'Replica EU', state: 'RUNNING' }],
      [],
      {},
      ['Replica EU released seg-1'],
    )

    assert.equal(activityFor(snapshot, 'Replica EU'), 'released')
  })

  it('reads a cancellation off the tick', () => {
    const snapshot = makeSnapshot(
      [{ job_id: 'Replica EU', state: 'CANCELLED' }],
      [],
      {},
      ['Replica EU cancelled; discarded 1024 bytes'],
    )

    assert.equal(activityFor(snapshot, 'Replica EU'), 'recovered')
  })

  it('leaves a job alone when it did nothing', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'Replica EU', state: 'RUNNING' },
        { job_id: 'Replica APAC', state: 'READY' },
      ],
      [],
      {},
      ['Replica EU acquired seg-1'],
    )

    assert.equal(activityFor(snapshot, 'Replica APAC'), undefined)
  })

  it('marks the node that took part in a change', () => {
    const snapshot = makeSnapshot(
      [
        { job_id: 'Replica EU', state: 'RUNNING' },
        { job_id: 'Replica APAC', state: 'READY' },
      ],
      [],
      {},
      ['Replica EU acquired seg-1'],
    )

    const layout = topologyLayout(snapshot, ['seg-1'], RESOURCE_NAMES)
    const job = layout.jobs.find((node) => node.id === 'Replica EU')
    const other = layout.jobs.find((node) => node.id === 'Replica APAC')

    assert.ok(job && other, 'the jobs went missing')
    assert.equal(job.activity, 'acquired')
    assert.equal(other.activity, undefined)
  })
})

/* ------------------------------------------------------------------ */
/* The pill text                                                       */
/* ------------------------------------------------------------------ */

describe('pillLabel', () => {
  it('keeps a short name whole', () => {
    assert.equal(pillLabel('segment 1'), 'segment 1')
    assert.equal(pillLabel('Replica APAC'), 'Replica APAC')
  })

  it('drops the qualifier a job type adds', () => {
    assert.equal(pillLabel('Log compactor'), 'compactor')
    assert.equal(pillLabel('Cluster monitor'), 'monitor')
  })

  it('keeps the word that tells two long names apart', () => {
    assert.equal(pillLabel('Replica APAC secondary'), 'secondary')
    assert.equal(pillLabel('Replica EU primary'), 'primary')
  })

  it('shortens a name that will not fit', () => {
    const shortened = pillLabel('Replication lock on the primary shard')

    assert.ok(shortened.length <= 14, `"${shortened}" is still too long`)
  })
})
