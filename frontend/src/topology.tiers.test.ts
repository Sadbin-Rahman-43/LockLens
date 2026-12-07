/**
 * The semantic tiers of the topology.
 *
 * The architecture of the cluster is read off the picture, so the tiers
 * have to be right: the storage at the top, the coordination layer in the
 * middle, the replicas at the bottom, and every node in the band its role
 * puts it in.
 *
 * The tiers come from the workload rather than from the tick, so they are
 * the same on every frame of the run.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import {
  jobTier,
  pillWidth,
  resourceTier,
  topologyLayout,
  TIER_LABELS,
  TIER_ORDER,
  type TopologyTier,
} from './topology.ts'
import type { TickSnapshot } from './types.ts'

/**
 * The baseline workload: three replicas contending for three write-ahead
 * log segments, plus a compactor and a monitor that share a disk group.
 */
function baselineSnapshot(tick = 1): TickSnapshot {
  return {
    tick,
    policy: 'unrestricted',
    jobs: [
      {
        job_id: 'replica-eu',
        name: 'Replica EU',
        state: 'BLOCKED',
        step_index: 3,
        holding: ['log-1'],
        waiting_for: 'log-3',
        priority: 3,
        role: 'replica',
      },
      {
        job_id: 'replica-us',
        name: 'Replica US',
        state: 'BLOCKED',
        step_index: 3,
        holding: ['log-3'],
        waiting_for: 'log-2',
        priority: 2,
        role: 'replica',
      },
      {
        job_id: 'replica-apac',
        name: 'Replica APAC',
        state: 'BLOCKED',
        step_index: 3,
        holding: ['log-2'],
        waiting_for: 'log-1',
        priority: 1,
        role: 'replica',
      },
      {
        job_id: 'compactor',
        name: 'Log compactor',
        state: 'RUNNING',
        step_index: 1,
        holding: [],
        waiting_for: null,
        priority: 1,
        role: 'compactor',
      },
      {
        job_id: 'monitor',
        name: 'Cluster monitor',
        state: 'READY',
        step_index: 0,
        holding: [],
        waiting_for: null,
        priority: 0,
        role: 'monitor',
      },
    ],
    ownership: { 'log-1': 'replica-eu', 'log-2': 'replica-apac', 'log-3': 'replica-us' },
    wait_edges: [
      { requester: 'replica-eu', holder: 'replica-apac', resource_id: 'log-1', tick },
      { requester: 'replica-apac', holder: 'replica-us', resource_id: 'log-2', tick },
      { requester: 'replica-us', holder: 'replica-eu', resource_id: 'log-3', tick },
    ],
    events: [],
  }
}

const RESOURCE_IDS = ['log-1', 'log-2', 'log-3', 'disk-a', 'repl-lock']

const RESOURCE_NAMES = {
  'log-1': 'WAL segment 1',
  'log-2': 'WAL segment 2',
  'log-3': 'WAL segment 3',
  'disk-a': 'Disk group A',
  'repl-lock': 'Replication lock',
}

const RESOURCE_KINDS = {
  'log-1': 'log_segment',
  'log-2': 'log_segment',
  'log-3': 'log_segment',
  'disk-a': 'disk',
  'repl-lock': 'replication_lock',
}

const CYCLE = ['replica-eu', 'replica-us', 'replica-apac']

/** The layout of the baseline workload. */
function baselineLayout() {
  return topologyLayout(
    baselineSnapshot(),
    RESOURCE_IDS,
    RESOURCE_NAMES,
    CYCLE,
    RESOURCE_KINDS,
  )
}

/* ------------------------------------------------------------------ */
/* Which tier a node belongs to                                        */
/* ------------------------------------------------------------------ */

describe('tier assignment', () => {
  it('knows exactly three tiers, from the top down', () => {
    /*
     * The tier list is the contract between the workload and the drawing:
     * every node has to land in one of these three bands. The annotation
     * is here so a fourth tier cannot be added without this test being
     * updated to say so.
     */
    const tiers: TopologyTier[] = ['storage', 'coordination', 'replicas']
    assert.deepEqual(tiers, TIER_ORDER)
  })

  it('puts a write-ahead-log segment in storage', () => {
    assert.equal(resourceTier('log_segment'), 'storage')
  })

  it('puts a disk group in storage', () => {
    assert.equal(resourceTier('disk'), 'storage')
  })

  it('puts a replication lock in coordination', () => {
    assert.equal(resourceTier('replication_lock'), 'coordination')
  })

  it('puts a lock of an unknown kind in coordination', () => {
    assert.equal(resourceTier(undefined), 'coordination')
  })

  it('puts a replica in the replica band', () => {
    assert.equal(jobTier('replica'), 'replicas')
  })

  it('puts the compactor and the monitor in coordination', () => {
    assert.equal(jobTier('compactor'), 'coordination')
    assert.equal(jobTier('monitor'), 'coordination')
  })

  it('puts a job of an unknown role in coordination', () => {
    assert.equal(jobTier(undefined), 'coordination')
  })
})

/* ------------------------------------------------------------------ */
/* The bands                                                           */
/* ------------------------------------------------------------------ */

describe('tier bands', () => {
  it('has a band for every tier, in order', () => {
    const layout = baselineLayout()

    assert.deepEqual(
      layout.tiers.map((band) => band.tier),
      TIER_ORDER,
    )
  })

  it('labels each band with its tier', () => {
    const layout = baselineLayout()

    for (const band of layout.tiers) {
      assert.equal(band.label, TIER_LABELS[band.tier])
    }
  })

  it('stacks the bands from storage at the top to the replicas at the bottom', () => {
    const layout = baselineLayout()

    const storage = layout.tiers.find((band) => band.tier === 'storage')
    const coordination = layout.tiers.find((band) => band.tier === 'coordination')
    const replicas = layout.tiers.find((band) => band.tier === 'replicas')
    assert.ok(storage && coordination && replicas, 'a band went missing')

    assert.ok(
      storage.y < coordination.y,
      `storage is at ${storage.y} and coordination at ${coordination.y}`,
    )
    assert.ok(
      coordination.y < replicas.y,
      `coordination is at ${coordination.y} and the replicas at ${replicas.y}`,
    )
  })

  it('puts the log segments and the disk group in storage', () => {
    const layout = baselineLayout()

    const storage = layout.tiers.find((band) => band.tier === 'storage')
    assert.ok(storage, 'there is no storage band')

    const ids = storage.nodes.map((node) => node.id)
    assert.deepEqual(ids.sort(), ['disk-a', 'log-1', 'log-2', 'log-3'])
  })

  it('puts the replication lock and the maintenance jobs in coordination', () => {
    const layout = baselineLayout()

    const coordination = layout.tiers.find(
      (band) => band.tier === 'coordination',
    )
    assert.ok(coordination, 'there is no coordination band')

    const ids = coordination.nodes.map((node) => node.id)
    assert.deepEqual(ids.sort(), ['compactor', 'monitor', 'repl-lock'])
  })

  it('puts the replicas in the replica band', () => {
    const layout = baselineLayout()

    const replicas = layout.tiers.find((band) => band.tier === 'replicas')
    assert.ok(replicas, 'there is no replica band')

    const ids = replicas.nodes.map((node) => node.id)
    assert.deepEqual(ids.sort(), ['replica-apac', 'replica-eu', 'replica-us'])
  })

  it('gives every node the tier it was assigned', () => {
    const layout = baselineLayout()

    for (const node of [...layout.jobs, ...layout.resources]) {
      const band = layout.tiers.find((candidate) => candidate.tier === node.tier)
      assert.ok(band, `${node.id} is in no band`)
      assert.ok(
        band.nodes.some((member) => member.id === node.id),
        `${node.id} is not in the ${node.tier} band`,
      )
    }
  })

  it('gives every node in a band the same vertical centre', () => {
    const layout = baselineLayout()

    for (const band of layout.tiers) {
      for (const node of band.nodes) {
        assert.equal(
          node.position.y,
          band.y,
          `${node.id} is not on the centre line of the ${band.tier} band`,
        )
      }
    }
  })
})

/* ------------------------------------------------------------------ */
/* The architecture is there from the start                            */
/* ------------------------------------------------------------------ */

describe('tier architecture', () => {
  it('puts the tiers in the same place on the first tick as on a later one', () => {
    /*
     * The architecture is a property of the workload, not of the tick. If
     * the bands moved as the conflict grew, the viewer would be reading a
     * picture that changed shape under them.
     */
    const first = topologyLayout(
      baselineSnapshot(1),
      RESOURCE_IDS,
      RESOURCE_NAMES,
      [],
      RESOURCE_KINDS,
    )
    const later = topologyLayout(
      baselineSnapshot(12),
      RESOURCE_IDS,
      RESOURCE_NAMES,
      CYCLE,
      RESOURCE_KINDS,
    )

    for (const node of [...first.jobs, ...first.resources]) {
      const other = [...later.jobs, ...later.resources].find(
        (candidate) => candidate.id === node.id,
      )
      assert.ok(other, `${node.id} went missing`)
      assert.equal(node.position.x, other.position.x, `${node.id} moved sideways`)
      assert.equal(node.position.y, other.position.y, `${node.id} moved vertically`)
    }
  })

  it('draws the structure of the run before any lock is contested', () => {
    /*
     * The structural edges are what make the architecture visible. They
     * are drawn from the whole run, so they are on the canvas from the
     * first frame.
     */
    const layout = topologyLayout(
      baselineSnapshot(1),
      RESOURCE_IDS,
      RESOURCE_NAMES,
      [],
      RESOURCE_KINDS,
      false,
      true,
      1,
      {
        'replica-eu': ['log-1', 'disk-a'],
        'replica-us': ['log-3', 'disk-a'],
      },
    )

    const structural = layout.edges.filter(
      (edge) => edge.relation === 'structure',
    )
    /*
     * The two edges for the log segments are already drawn as live
     * ownership edges, so only the two for the disk group are structural.
     */
    assert.equal(structural.length, 2)
    for (const edge of structural) {
      assert.equal(edge.emphasised, false, 'a structural edge is emphasised')
      assert.equal(edge.cyclic, false, 'a structural edge is cyclic')
      assert.equal(edge.resourceId, 'disk-a')
    }
  })

  it('does not draw a structural edge for a lock that is already held', () => {
    /*
     * The live edges already say this — the job waits for the lock and
     * the lock names it as the holder — so drawing the structural edge
     * as well would put a third line on the same pair.
     */
    const layout = topologyLayout(
      baselineSnapshot(1),
      RESOURCE_IDS,
      RESOURCE_NAMES,
      [],
      RESOURCE_KINDS,
      false,
      true,
      1,
      { 'replica-eu': ['log-1'] },
    )

    const between = layout.edges.filter(
      (edge) =>
        edge.jobId === 'replica-eu' && edge.resourceId === 'log-1',
    )
    assert.equal(
      between.filter((edge) => edge.relation === 'structure').length,
      0,
      'a structural edge was drawn for a pair that is already connected',
    )
    /*
     * The request and the ownership are both still there: they are two
     * different facts, and neither replaces the other.
     */
    assert.equal(
      between.filter((edge) => edge.relation === 'request').length,
      1,
      'the request edge went missing',
    )
    assert.equal(
      between.filter((edge) => edge.relation === 'ownership').length,
      1,
      'the ownership edge went missing',
    )
  })
})

/* ------------------------------------------------------------------ */
/* The fallback                                                        */
/* ------------------------------------------------------------------ */

describe('tier fallback', () => {
  it('still places a workload it does not recognise', () => {
    /*
     * A workload with no storage and no replicas still has to draw. The
     * tiers fall back to the generic ones and every node still lands in
     * a band.
     */
    const snapshot: TickSnapshot = {
      tick: 1,
      policy: 'unrestricted',
      jobs: [
        {
          job_id: 'alpha',
          name: 'Alpha',
          state: 'RUNNING',
          step_index: 0,
          holding: [],
          waiting_for: null,
          priority: 0,
          role: 'backup' as never,
        },
        {
          job_id: 'beta',
          name: 'Beta',
          state: 'READY',
          step_index: 0,
          holding: [],
          waiting_for: null,
          priority: 0,
          role: 'backup' as never,
        },
      ],
      ownership: {},
      wait_edges: [],
      events: [],
    }

    const layout = topologyLayout(
      snapshot,
      ['thing-1'],
      { 'thing-1': 'The thing' },
      [],
      { 'thing-1': 'mystery' },
    )

    assert.equal(layout.jobs.length, 2)
    assert.equal(layout.resources.length, 1)
    for (const node of [...layout.jobs, ...layout.resources]) {
      const band = layout.tiers.find((candidate) => candidate.tier === node.tier)
      assert.ok(band, `${node.id} is in no band`)
      assert.ok(band.nodes.some((member) => member.id === node.id))
    }
  })

  it('puts a job of an unrecognised role in coordination, not nowhere', () => {
    assert.equal(jobTier('backup'), 'coordination')
  })
})

/* ------------------------------------------------------------------ */
/* The drawing is deterministic                                         */
/* ------------------------------------------------------------------ */

describe('tier determinism', () => {
  it('draws the same coordinates every time', () => {
    const first = baselineLayout()
    const second = baselineLayout()

    for (const node of [...first.jobs, ...first.resources]) {
      const other = [...second.jobs, ...second.resources].find(
        (candidate) => candidate.id === node.id,
      )
      assert.ok(other, `${node.id} went missing`)
      assert.equal(node.position.x, other.position.x)
      assert.equal(node.position.y, other.position.y)
    }
  })

  it('keeps the order of the nodes inside a band stable', () => {
    const first = baselineLayout()
    const second = baselineLayout()

    for (const band of first.tiers) {
      const other = second.tiers.find((candidate) => candidate.tier === band.tier)
      assert.ok(other, `the ${band.tier} band went missing`)
      assert.deepEqual(
        band.nodes.map((node) => node.id),
        other.nodes.map((node) => node.id),
      )
    }
  })

  it('narrows the bands without changing their order', () => {
    /*
     * A tall, narrow field squashes the drawing sideways. The order of
     * the nodes inside each band is the architecture, so it has to
     * survive the squash.
     */
    const wide = baselineLayout()
    const narrow = topologyLayout(
      baselineSnapshot(),
      RESOURCE_IDS,
      RESOURCE_NAMES,
      CYCLE,
      RESOURCE_KINDS,
      false,
      true,
      0.6,
    )

    for (const band of wide.tiers) {
      const other = narrow.tiers.find(
        (candidate) => candidate.tier === band.tier,
      )
      assert.ok(other, `the ${band.tier} band went missing`)
      assert.deepEqual(
        band.nodes.map((node) => node.id),
        other.nodes.map((node) => node.id),
      )
    }
  })

  it('keeps the cards apart when the drawing is squashed', () => {
    const narrow = topologyLayout(
      baselineSnapshot(),
      RESOURCE_IDS,
      RESOURCE_NAMES,
      CYCLE,
      RESOURCE_KINDS,
      false,
      true,
      0.6,
    )

    const nodes = [...narrow.jobs, ...narrow.resources]
    for (let i = 0; i < nodes.length; i += 1) {
      for (let j = i + 1; j < nodes.length; j += 1) {
        const a = nodes[i]
        const b = nodes[j]
        const dx =
          Math.min(a.position.x + a.cardWidth / 2, b.position.x + b.cardWidth / 2) -
          Math.max(a.position.x - a.cardWidth / 2, b.position.x - b.cardWidth / 2)
        const dy =
          Math.min(a.position.y + a.cardHeight / 2, b.position.y + b.cardHeight / 2) -
          Math.max(a.position.y - a.cardHeight / 2, b.position.y - b.cardHeight / 2)

        assert.ok(
          dx <= 0 || dy <= 0,
          `the cards for ${a.shortName} and ${b.shortName} overlap when squashed`,
        )
      }
    }
  })

  it('scales the contents of the card down with the card', () => {
    /*
     * The card is sized to hold its icon, its name and its badge, and a
     * narrow field narrows the card. A font size does not narrow on its
     * own, so the contents are scaled to match — otherwise the name of a
     * card would be wider than the card and would run over its
     * neighbours.
     */
    const narrow = topologyLayout(
      baselineSnapshot(),
      RESOURCE_IDS,
      RESOURCE_NAMES,
      CYCLE,
      RESOURCE_KINDS,
      false,
      true,
      0.6,
    )

    for (const node of [...narrow.jobs, ...narrow.resources]) {
      assert.ok(
        node.contentScale > 0 && node.contentScale < 1,
        `the contents of ${node.shortName} were not scaled down: ${node.contentScale}`,
      )
    }
  })

  it('keeps the scaled contents inside the card', () => {
    /*
     * The scaled contents have to fit the card they sit in. The name is
     * drawn in the middle, so the scaled text must stay within the card's
     * half-width.
     */
    const narrow = topologyLayout(
      baselineSnapshot(),
      RESOURCE_IDS,
      RESOURCE_NAMES,
      CYCLE,
      RESOURCE_KINDS,
      false,
      true,
      0.6,
    )

    for (const node of [...narrow.jobs, ...narrow.resources]) {
      /*
       * The natural width of the card is the one the text was sized for,
       * so the scaled text is `natural * contentScale` wide and the card
       * is `natural * squash` wide. They match, which is the point.
       */
      const natural = pillWidth(node.shortName)
      const scaledText = natural * node.contentScale
      const card = node.cardWidth

      assert.ok(
        scaledText <= card + 1,
        `the name of ${node.shortName} is wider than its card: ${scaledText} > ${card}`,
      )
    }
  })

  it('leaves the contents of a card alone when nothing is squashed', () => {
    const wide = baselineLayout()

    for (const node of [...wide.jobs, ...wide.resources]) {
      assert.equal(
        node.contentScale,
        1,
        `the contents of ${node.shortName} were scaled when they did not need to be`,
      )
    }
  })
})
