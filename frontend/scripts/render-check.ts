/**
 * Render check: drive the real layout and narration against a real run from
 * the API, for every policy. This proves the visualization has content on
 * all four policies — the failure the redesign exists to fix.
 *
 * Run with: node --experimental-strip-types scripts/render-check.ts
 */

import { layout, layoutWaitForGraph } from '../src/layout.ts'
import { narrate, findCycle } from '../src/narrate.ts'
import type { RunResponse, TickSnapshot, VersionDetail } from '../src/types.ts'

const BASE = 'http://127.0.0.1:8000/api'

const POLICIES = ['unrestricted', 'prevention', 'preemption', 'detect_recover'] as const

const detail = (await (await fetch(`${BASE}/versions/v2-cluster`)).json()) as VersionDetail
const resourceIds = detail.resources.map((r) => r.id)
const resourceNames = Object.fromEntries(detail.resources.map((r) => [r.id, r.name]))
const resourceKinds = Object.fromEntries(detail.resources.map((r) => [r.id, r.kind]))
const jobNames = Object.fromEntries(detail.jobs.map((j) => [j.id, j.name]))

const resourceUsers: Record<string, string[]> = {}
for (const job of detail.jobs) {
  for (const step of job.steps) {
    if (!step.resource_id) continue
    const list = resourceUsers[step.resource_id] ?? []
    if (!list.includes(job.id)) list.push(job.id)
    resourceUsers[step.resource_id] = list
  }
}

let failures = 0

function check(label: string, condition: boolean, detailText = '') {
  if (!condition) {
    failures += 1
    console.log(`  FAIL  ${label}${detailText ? ` — ${detailText}` : ''}`)
  } else {
    console.log(`  ok    ${label}`)
  }
}

for (const policy of POLICIES) {
  const run = (await (
    await fetch(`${BASE}/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ version_id: 'v2-cluster', policy }),
    })
  ).json()) as RunResponse

  console.log(`\n=== ${policy} ===`)
  console.log(`  status=${run.status} frozen=${run.frozen} ticks=${run.ticks} victims=${run.victims}`)

  check('the run produced snapshots', run.snapshots.length > 0, `${run.snapshots.length}`)

  let emptyTicks = 0
  let minJobs = Infinity
  let minResources = Infinity
  let minHolds = Infinity
  let maxEdges = 0
  let maxHolds = 0
  let holdTotal = 0
  let eventfulTicks = 0

  for (const snapshot of run.snapshots) {
    const cycle = findCycle(snapshot)
    const result = layout(
      snapshot,
      resourceIds,
      resourceNames,
      cycle.jobs,
      resourceUsers,
      resourceKinds,
    )
    const graph = layoutWaitForGraph(snapshot, cycle.jobs)

    minJobs = Math.min(minJobs, result.jobs.length)
    minResources = Math.min(minResources, result.resources.length)
    minHolds = Math.min(minHolds, result.holds.length)
    maxEdges = Math.max(maxEdges, result.edges.length)
    maxHolds = Math.max(maxHolds, result.holds.length)
    holdTotal += result.holds.length

    // A tick is "empty" when the canvas would show nothing but background.
    const drawn =
      result.jobs.length + result.resources.length + result.holds.length + result.edges.length
    if (drawn === 0) emptyTicks += 1

    // Every job card must sit inside the canvas.
    for (const job of result.jobs) {
      if (
        job.position.x - job.width / 2 < 0 ||
        job.position.x + job.width / 2 > result.width ||
        job.position.y - job.height / 2 < 0 ||
        job.position.y + job.height / 2 > result.height
      ) {
        failures += 1
        console.log(`  FAIL  ${job.jobId} is outside the canvas at tick ${snapshot.tick}`)
      }
    }
    for (const resource of result.resources) {
      if (
        resource.position.x - resource.width / 2 < 0 ||
        resource.position.x + resource.width / 2 > result.width ||
        resource.position.y - resource.height / 2 < 0 ||
        resource.position.y + resource.height / 2 > result.height
      ) {
        failures += 1
        console.log(
          `  FAIL  ${resource.resourceId} is outside the canvas at tick ${snapshot.tick}`,
        )
      }
    }

    // The narration must always say something.
    const story = narrate(snapshot, resourceNames, jobNames)
    if (!story.headline || !story.detail) {
      failures += 1
      console.log(`  FAIL  empty narration at tick ${snapshot.tick}`)
    }
    if (story.headline.length > 60) {
      failures += 1
      console.log(`  FAIL  narration headline too long at tick ${snapshot.tick}`)
    }
    if (graph.positions.size !== snapshot.jobs.length) {
      failures += 1
      console.log(`  FAIL  wait-for graph missed a job at tick ${snapshot.tick}`)
    }
    if (snapshot.events.length > 0) eventfulTicks += 1
  }

  console.log(`  min jobs drawn=${minJobs} min resources drawn=${minResources}`)
  console.log(`  hold edges: min=${minHolds} max=${maxHolds} total=${holdTotal}`)
  console.log(`  max wait edges=${maxEdges}, ticks with events=${eventfulTicks}/${run.snapshots.length}`)

  check('no tick renders an empty canvas', emptyTicks === 0, `${emptyTicks} empty`)
  check('every job is drawn on every tick', minJobs === detail.jobs.length, `min ${minJobs}`)
  check(
    'every resource is drawn on every tick',
    minResources === detail.resources.length,
    `min ${minResources}`,
  )
  check('lock ownership is visible somewhere', maxHolds > 0, `max ${maxHolds}`)
  check('some tick has events', eventfulTicks > 0)

  // The final tick is what a viewer sees after pressing play to the end.
  const last = run.snapshots[run.snapshots.length - 1]
  const lastCycle = findCycle(last)
  const lastStory = narrate(last, resourceNames, jobNames)
  console.log(`  final tick ${last.tick}: ${lastStory.headline}`)
  console.log(`    ${lastStory.detail}`)
  if (lastCycle.jobs.length > 0) {
    console.log(`    cycle: ${lastCycle.jobs.join(' -> ')}`)
  }
}

console.log(
  failures === 0
    ? '\nAll render checks passed.'
    : `\n${failures} render check(s) FAILED.`,
)
process.exit(failures === 0 ? 0 : 1)
