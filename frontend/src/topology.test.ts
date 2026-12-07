/**
 * The semantic tier layout of the service map.
 *
 * The map is read at a glance, so the geometry has to hold up without the
 * viewer having to scroll or zoom. The rules that make that possible are
 * asserted here rather than left to the eye:
 *
 *   - every node is a card of the same shape, and the cards never overlap
 *   - the tiers are in order, and a node keeps its place from tick to tick
 *   - the cycle is marked on the nodes that are in it
 *   - the edges reach the edge of the cards rather than their centres
 *
 * The tiers themselves are asserted in `topology.tiers.test.ts`.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  activityFor,
  cardEdgePoint,
  pillLabel,
  pillWidth,
  topologyLayout,
  CARD_HEIGHT,
  MIN_CARD_WIDTH,
  type Topology,
  type TopologyNode,
} from './topology.ts'
import type { JobSnapshot, TickSnapshot, WaitEdge } from './types.ts'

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
      { job_id: 'Log compactor', state: 'READY', role: 'compactor' },
      { job_id: 'Cluster monitor', state: 'READY', role: 'monitor' },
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

const RESOURCE_KINDS = {
  'seg-1': 'log_segment',
  'seg-2': 'log_segment',
  'seg-3': 'log_segment',
}

const CYCLE = ['Replica EU', 'Replica APAC', 'Replica US']

/**
 * The rectangle a card covers, in map coordinates.
 */
function cardRect(node: TopologyNode): {
  left: number
  right: number
  top: number
  bottom: number
} {
  return {
    left: node.position.x - node.cardWidth / 2,
    right: node.position.x + node.cardWidth / 2,
    top: node.position.y - node.cardHeight / 2,
    bottom: node.position.y + node.cardHeight / 2,
  }
}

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

  it('gives every node the same height', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
      RESOURCE_KINDS,
    )

    for (const node of allNodes(layout)) {
      assert.equal(
        node.cardHeight,
        CARD_HEIGHT,
        `${node.id} is ${node.cardHeight} tall`,
      )
    }
  })

  it('gives every node an icon, a name and a status badge', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
      RESOURCE_KINDS,
    )

    for (const node of allNodes(layout)) {
      assert.ok(node.icon.length > 0, `${node.id} has no icon`)
      assert.ok(node.shortName.length > 0, `${node.id} has no name`)
      assert.ok(node.statusText.length > 0, `${node.id} has no status`)
    }
  })

  it('tells a job and a lock apart by their icons', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
      RESOURCE_KINDS,
    )

    const job = layout.jobs[0]
    const lock = layout.resources[0]

    assert.notEqual(job.icon, lock.icon)
  })

  it('gives a job a bigger card than an idle lock', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3', 'seg-4'],
      { ...RESOURCE_NAMES, 'seg-4': 'Disk group A' },
      CYCLE,
      RESOURCE_KINDS,
    )

    const job = layout.jobs.find((node) => node.inCycle)
    const lock = layout.resources.find((node) => node.id === 'seg-4')
    assert.ok(job && lock, 'the fixture is missing a node')

    assert.ok(
      job.radius > lock.radius,
      `the cycle job is ${job.radius} and the idle lock is ${lock.radius}`,
    )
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

  it('keeps a job in the same place when the cycle forms', () => {
    /*
     * The cycle must not reorder the jobs that are already in the
     * drawing. If it did, the loop would spread apart on the tick it
     * forms and the viewer would lose track of which node is which.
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

  it('keeps a lock in the same place across the whole run', () => {
    /*
     * The strongest form of the guarantee: the locks the run contends for
     * are named up front, and a lock's place never changes because of
     * what a particular tick is doing.
     *
     * The contended set is no longer an input — the bands are ordered by
     * identity, so a lock's place cannot move because of the conflict —
     * but the two frames below still differ only in what the tick is
     * doing, which is what the guarantee is about.
     */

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

  it('keeps the locks in place when the idle ones are hidden', () => {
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
  it('makes the cycle members the biggest', () => {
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
/* The cards                                                           */
/* ------------------------------------------------------------------ */

describe('topology cards', () => {
  it('never puts two cards on top of one another', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3', 'disk-a', 'repl-lock'],
      {
        ...RESOURCE_NAMES,
        'disk-a': 'Disk group A',
        'repl-lock': 'Replication lock',
      },
      CYCLE,
      {
        ...RESOURCE_KINDS,
        'disk-a': 'disk',
        'repl-lock': 'replication_lock',
      },
    )

    const rects = allNodes(layout).map((node) => ({ node, rect: cardRect(node) }))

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
          `the cards for ${a.node.shortName} and ${b.node.shortName} overlap`,
        )
      }
    }
  })

  it('sizes the card from the text it carries', () => {
    assert.ok(pillWidth('a longer name') > pillWidth('short'))
  })

  it('never makes a card narrower than its icon and badge', () => {
    assert.ok(pillWidth('') >= MIN_CARD_WIDTH)
  })

  it('gives every card a width that fits its name', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
      RESOURCE_KINDS,
    )

    for (const node of allNodes(layout)) {
      assert.ok(
        node.cardWidth >= node.shortName.length * 7.6,
        `${node.id} is too narrow for its name`,
      )
    }
  })
})

/* ------------------------------------------------------------------ */
/* The edges                                                           */
/* ------------------------------------------------------------------ */

describe('topology edges', () => {
  it('reaches the edge of a card rather than its centre', () => {
    /*
     * A line that stopped at the centre of a card would disappear under
     * it, and the arrowhead would be lost.
     */
    const point = cardEdgePoint(
      { x: 0, y: 0 },
      { x: 200, y: 0 },
      100,
      34,
    )

    assert.equal(point.x, 50)
    assert.equal(point.y, 0)
  })

  it('reaches the top or bottom edge of a card on a steep line', () => {
    const point = cardEdgePoint(
      { x: 0, y: 0 },
      { x: 10, y: 200 },
      100,
      34,
    )

    assert.equal(point.y, 17)
    assert.ok(point.x > 0 && point.x < 10)
  })

  it('gives every edge the size of the cards it joins', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    for (const edge of layout.edges) {
      assert.ok(edge.fromWidth > 0, `${edge.id} has no source width`)
      assert.ok(edge.toWidth > 0, `${edge.id} has no target width`)
      assert.ok(edge.fromHeight > 0, `${edge.id} has no source height`)
      assert.ok(edge.toHeight > 0, `${edge.id} has no target height`)
    }
  })
})

/* ------------------------------------------------------------------ */
/* The filters                                                         */
/* ------------------------------------------------------------------ */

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
  it('covers every node and its card', () => {
    const layout = topologyLayout(
      deadlockSnapshot(),
      ['seg-1', 'seg-2', 'seg-3'],
      RESOURCE_NAMES,
      CYCLE,
    )

    for (const node of allNodes(layout)) {
      const rect = cardRect(node)

      assert.ok(
        rect.left >= layout.bounds.minX,
        `the card for ${node.shortName} reaches past the left of the bounds`,
      )
      assert.ok(
        rect.right <= layout.bounds.maxX,
        `the card for ${node.shortName} reaches past the right of the bounds`,
      )
      assert.ok(
        rect.top >= layout.bounds.minY,
        `the card for ${node.shortName} reaches past the top of the bounds`,
      )
      assert.ok(
        rect.bottom <= layout.bounds.maxY,
        `the card for ${node.shortName} reaches past the bottom of the bounds`,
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
