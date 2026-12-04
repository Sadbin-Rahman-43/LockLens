/**
 * Walk the journeys the service map promises.
 *
 * Each journey is driven the way a viewer would drive it: a click, a drag,
 * a wheel, a keypress. The script reports what the map did, so a broken
 * interaction is visible rather than assumed.
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { requireChrome } from './browser.mjs'

const CHROME = requireChrome()
const PORT = 9231
const URL = 'http://localhost:5173'

const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  '--no-first-run',
  '--disable-gpu',
  'about:blank',
])

/** The checks that were run, and what each one found. */
const results = []

function record(name, ok, detail) {
  results.push({ name, ok, detail })
  const mark = ok ? 'ok  ' : 'FAIL'
  console.log(`  ${mark} ${name}${detail ? ` — ${detail}` : ''}`)
}

try {
  let version = null
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      version = await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()
      break
    } catch {
      await sleep(250)
    }
  }

  const socket = new WebSocket(version.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve)
    socket.addEventListener('error', reject)
  })

  let nextId = 0
  const pending = new Map()
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.id && pending.has(message.id)) {
      const { resolve, reject } = pending.get(message.id)
      pending.delete(message.id)
      if (message.error) reject(new Error(JSON.stringify(message.error)))
      else resolve(message.result)
    }
  })

  const send = (method, params = {}, sessionId) => {
    const id = ++nextId
    socket.send(
      JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }),
    )
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id)
          reject(new Error(`timeout: ${method}`))
        }
      }, 30000)
    })
  }

  const { targetId } = await send('Target.createTarget', { url: 'about:blank' })
  const { sessionId } = await send('Target.attachToTarget', {
    targetId,
    flatten: true,
  })
  const pageSend = (method, params) => send(method, params, sessionId)

  const evaluate = async (expression) => {
    const result = await pageSend('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails) {
      throw new Error(
        `${result.exceptionDetails.text} ${result.exceptionDetails.exception?.description ?? ''}`,
      )
    }
    return result.result.value
  }

  /**
   * Wait until the page satisfies a condition.
   *
   * A fixed sleep is a guess about how long the app needs. On a cold start
   * the first request compiles the modules and the run's round trip lands
   * well after the guess, so the checks read an empty map and fail for a
   * reason that has nothing to do with the app. Polling for the thing the
   * test is actually about keeps the check honest on a slow machine as well
   * as a fast one.
   */
  const waitFor = async (expression, description, timeoutMs = 20000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (await evaluate(expression)) return true
      await sleep(150)
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for ${description}`)
  }

  /** A real mouse click at a point on the page. */
  const clickAt = async (x, y) => {
    await pageSend('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
      buttons: 1,
    })
    await pageSend('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
      buttons: 0,
    })
  }

  /** A real drag, the way a viewer pans the map. */
  const dragBy = async (x, y, dx, dy) => {
    await pageSend('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
      buttons: 1,
    })
    for (let step = 1; step <= 6; step += 1) {
      await pageSend('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: x + (dx * step) / 6,
        y: y + (dy * step) / 6,
        button: 'left',
        buttons: 1,
      })
    }
    await pageSend('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x: x + dx,
      y: y + dy,
      button: 'left',
      clickCount: 1,
      buttons: 0,
    })
  }

  /** A real wheel gesture over the map. */
  const wheelAt = async (x, y, deltaY) => {
    await pageSend('Input.dispatchMouseEvent', {
      type: 'mouseWheel',
      x,
      y,
      deltaX: 0,
      deltaY,
    })
  }

  await pageSend('Page.enable')
  await pageSend('Runtime.enable')

  const consoleErrors = []
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.method === 'Runtime.exceptionThrown') {
      consoleErrors.push(
        message.params.exceptionDetails?.exception?.description ??
          message.params.exceptionDetails?.text,
      )
    }
  })

  await pageSend('Emulation.setDeviceMetricsOverride', {
    width: 1680,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  })

  await pageSend('Page.navigate', { url: URL })
  await sleep(3000)

  /* The app is up when its controls are on the page. */
  await waitFor(
    "document.querySelectorAll('button').length > 0 && document.querySelector('.rail-option') !== null",
    'the application to load',
  )

  console.log('\n=== RUNNING THE SIMULATION ===')

  await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Run simulation')
      if (b) b.click()
      return true
    })()
  `)
  await sleep(4500)

  /*
   * Wait for the run to actually be on screen.
   *
   * The map is the evidence, so the run is ready when the map has jobs in
   * it. Waiting for that rather than for a length of time keeps the check
   * from reading a half-drawn map on a slow or cold start.
   */
  await waitFor(
    "document.querySelectorAll('.map-node-job').length > 0",
    'the simulation to draw its jobs',
  )

  const afterRun = await evaluate(`
    (() => ({
      jobs: document.querySelectorAll('.map-node-job').length,
      locks: document.querySelectorAll('.map-node-resource').length,
      edges: document.querySelectorAll('.map-edge').length,
      verdict: document.querySelector('.status-banner-headline')
        ? document.querySelector('.status-banner-headline').textContent
        : null,
      detail: document.querySelector('.status-banner-detail')
        ? document.querySelector('.status-banner-detail').textContent
        : document.querySelector('.status-story-line')
          ? document.querySelector('.status-story-line').textContent
          : null,
      tick: document.querySelector('.dock-readout .tick')
        ? document.querySelector('.dock-readout .tick').textContent
        : null,
    }))()
  `)
  record(
    'running the simulation draws the map',
    afterRun.jobs > 0 && afterRun.locks > 0,
    `${afterRun.jobs} jobs, ${afterRun.locks} locks`,
  )
  record(
    'the map states what is happening',
    Boolean(afterRun.verdict && afterRun.verdict.length > 4),
    afterRun.verdict,
  )
  record(
    'the status banner explains the tick in a sentence',
    Boolean(afterRun.detail && afterRun.detail.length > 10),
    afterRun.detail,
  )

  console.log('\n=== WHAT HAPPENED ON THIS TICK ===')

  /*
   * The banner has to say what HAPPENED on the tick being looked at, not
   * only what state the cluster is in. This is the check that stops the
   * per-tick account from being dropped again.
   */
  const tickStory = await evaluate(`
    (() => ({
      label: document.querySelector('.status-story-label')?.textContent ?? null,
      lines: [...document.querySelectorAll('.status-story-line')].map(
        (el) => el.textContent.trim(),
      ),
      consequence: document.querySelector('.status-story-consequence')?.textContent ?? null,
    }))()
  `)
  record(
    'the banner says what happened on this tick',
    Boolean(tickStory.label && tickStory.lines.length > 0),
    tickStory.lines.length
      ? tickStory.lines[0]
      : `no story lines (label: ${tickStory.label})`,
  )
  record(
    'the tick story reads as a sentence about an actor',
    tickStory.lines.every(
      (line) => line.length > 8 && /[A-Za-z]/.test(line),
    ),
    `${tickStory.lines.length} line(s)`,
  )

  /*
   * The event rows must carry the outcome — the part of the sentence that
   * says what the action MEANT. A row of bare tokens is what the overlay
   * used to show, so this asserts the outcome text is really on screen.
   */
  const eventRows = await evaluate(`
    (() => {
      const overlay = document.querySelector('.event-overlay')
      const toggle = [...document.querySelectorAll('button')].find((b) =>
        (b.getAttribute('aria-label') || '').toLowerCase().includes('event'),
      )
      if (toggle) toggle.click()
      return {
        opened: Boolean(overlay),
        rows: [...document.querySelectorAll('.event-list li')].map((el) => ({
          text: el.textContent.trim(),
          outcome: el.querySelector('.event-outcome')?.textContent ?? null,
        })),
      }
    })()
  `)
  await sleep(600)

  const openedRows = await evaluate(`
    (() => ({
      rows: [...document.querySelectorAll('.event-list li')].map((el) => ({
        text: el.textContent.trim(),
        sentence: el.querySelector('.event-sentence')?.textContent ?? null,
      })),
    }))()
  `)

  record(
    'the event rows carry their outcome text',
    openedRows.rows.length === 0 ||
      openedRows.rows.every((row) => Boolean(row.sentence && row.sentence.trim())),
    `${openedRows.rows.length} rows, ${openedRows.rows.filter((r) => r.sentence).length} with a sentence`,
  )
  record(
    'the event rows read as sentences rather than bare tokens',
    openedRows.rows.length === 0 ||
      openedRows.rows.every((row) => row.text.length > 12),
    openedRows.rows[0] ? openedRows.rows[0].text : 'no rows',
  )

  console.log('\n=== SCRUBBING TO THE DEADLOCK ===')

  /*
   * The transport is stopped before the timeline is driven by hand.
   *
   * A run plays back on its own as soon as it is executed, and a run that
   * is playing moves the frame under the viewer. Stepping forward by hand
   * while it plays would race it, and the frame the deadlock is checked
   * on would be one the test had not chosen.
   */
  await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(x =>
        (x.getAttribute('aria-label') || '').toLowerCase().startsWith('pause')
      );
      if (b) b.click();
      return true;
    })()
  `)
  await sleep(400)

  // Step forward to the tick where the cycle is closed, rather than
  // guessing at it.
  let deadlockVerdict = null
  for (let step = 0; step < 24; step += 1) {
    const frame = await evaluate(`
      (() => ({
        tick: document.querySelector('.dock-readout .tick')?.textContent ?? null,
        chip: document.querySelector('.status-banner-chip')?.textContent ?? null,
        headline: document.querySelector('.status-banner-headline')?.textContent ?? null,
        cycleEdges: document.querySelectorAll('.map-edge-cycle').length,
      }))()
    `)
    if (frame.cycleEdges > 0 && /deadlock/i.test(frame.headline ?? '')) {
      deadlockVerdict = frame
      break
    }
    await evaluate(`
      (() => {
        const b = [...document.querySelectorAll('button')].find(x =>
          (x.getAttribute('aria-label') || '').toLowerCase().includes('next tick'))
        if (b) b.click()
        return true
      })()
    `)
    await sleep(350)
  }
  await sleep(500)

  const atDeadlock = await evaluate(`
    (() => ({
      tick: document.querySelector('.dock-readout .tick')?.textContent ?? null,
      cycleEdges: document.querySelectorAll('.map-edge-cycle').length,
      cycleNodes: document.querySelectorAll('.map-node-cycle').length,
      verdict: document.querySelector('.status-banner-headline')?.textContent ?? null,
      chip: document.querySelector('.status-banner-chip')?.textContent ?? null,
    }))()
  `)
  record(
    'stepping forward reaches the deadlock',
    atDeadlock.cycleEdges > 0 && atDeadlock.cycleNodes > 0,
    `${atDeadlock.tick}, ${atDeadlock.cycleEdges} cycle edges, ${atDeadlock.cycleNodes} cycle nodes`,
  )
  record(
    'the deadlock is named in the verdict',
    (atDeadlock.verdict ?? '').toLowerCase().includes('deadlock'),
    atDeadlock.verdict,
  )

  console.log('\n=== SELECTING A NODE ===')

  const nodePoint = await evaluate(`
    (() => {
      const node = document.querySelector('.map-node-job')
      if (!node) return null
      const r = node.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()
  `)
  if (nodePoint) {
    await clickAt(nodePoint.x, nodePoint.y)
    await sleep(600)
    const selected = await evaluate(`
      (() => ({
        selectedNodes: document.querySelectorAll('.map-node-selected').length,
        detail: document.querySelector('.entity-detail, .rail-detail, .map-detail')
          ? document.querySelector('.entity-detail, .rail-detail, .map-detail').textContent
          : null,
      }))()
    `)
    record(
      'clicking a node selects it',
      selected.selectedNodes > 0,
      `${selected.selectedNodes} selected`,
    )
  } else {
    record('clicking a node selects it', false, 'no node was drawn')
  }

  console.log('\n=== PANNING AND ZOOMING ===')

  const beforePan = await evaluate(`
    (() => {
      const g = document.querySelector('.map-field')
      return g ? g.getAttribute('transform') : null
    })()
  `)
  const stagePoint = await evaluate(`
    (() => {
      const s = document.querySelector('.map-stage')
      const r = s.getBoundingClientRect()
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
    })()
  `)
  await dragBy(stagePoint.x, stagePoint.y, 120, 60)
  await sleep(500)
  const afterPan = await evaluate(`
    (() => {
      const g = document.querySelector('.map-field')
      return g ? g.getAttribute('transform') : null
    })()
  `)
  record(
    'dragging the map pans it',
    beforePan !== afterPan,
    `${beforePan} -> ${afterPan}`,
  )

  const beforeZoom = await evaluate(
    `document.querySelector('.map-scale')?.textContent ?? null`,
  )
  await wheelAt(stagePoint.x, stagePoint.y, -240)
  await sleep(500)
  const afterZoom = await evaluate(
    `document.querySelector('.map-scale')?.textContent ?? null`,
  )
  record(
    'the wheel zooms the map',
    beforeZoom !== afterZoom,
    `${beforeZoom} -> ${afterZoom}`,
  )

  // The fit button puts the map back.
  await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(x =>
        (x.getAttribute('aria-label') || '').includes('Fit'))
      if (b) b.click()
      return true
    })()
  `)
  await sleep(500)
  const afterFit = await evaluate(
    `document.querySelector('.map-scale')?.textContent ?? null`,
  )
  record(
    'the fit button restores the view',
    afterFit !== afterZoom,
    `${afterZoom} -> ${afterFit}`,
  )

  console.log('\n=== PLAYBACK ===')

  /*
   * A run plays back on its own as soon as it is executed, so the
   * transport is stopped first. The check below is that pressing play
   * moves the timeline on, which is a different thing from the run
   * having started by itself.
   */
  const wasPlaying = await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(x =>
        (x.getAttribute('aria-label') || '').toLowerCase().startsWith('pause')
      );
      if (!b) return false;
      b.click();
      return true;
    })()
  `)
  if (wasPlaying) await sleep(400)

  const beforePlay = await evaluate(
    `document.querySelector('.dock-readout .tick')?.textContent ?? null`,
  )
  await evaluate(`
    (() => {
      // The button is "Play the run" or "Replay the run from the
      // beginning". Either way it is the one whose name starts with
      // "play" or "replay", and neither of them is the pause.
      const b = [...document.querySelectorAll('button')].find(x => {
        const label = (x.getAttribute('aria-label') || '').toLowerCase();
        return label.startsWith('play') || label.startsWith('replay');
      });
      if (b) b.click();
      return true;
    })()
  `)
  await sleep(2200)
  const afterPlay = await evaluate(
    `document.querySelector('.dock-readout .tick')?.textContent ?? null`,
  )
  record(
    'play advances the timeline',
    beforePlay !== afterPlay,
    `${beforePlay} -> ${afterPlay}`,
  )

  // Pause again so the rest of the run is on a fixed frame.
  await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(x =>
        (x.getAttribute('aria-label') || '').toLowerCase().startsWith('pause')
      );
      if (b) b.click();
      return true;
    })()
  `)
  await sleep(400)


  console.log('\n=== THE FILTERS ===')

  const beforeFocus = await evaluate(
    `document.querySelectorAll('.map-node-job').length`,
  )
  await evaluate(`
    (() => {
      const rows = [...document.querySelectorAll('.rail-check')]
      const row = rows.find(r => r.textContent.includes('Emphasise the conflict'))
      const sw = row ? row.querySelector('.rail-switch') : null
      if (sw) sw.click()
      return true
    })()
  `)
  await sleep(700)
  const afterFocus = await evaluate(`
    (() => ({
      jobs: document.querySelectorAll('.map-node-job').length,
      locks: document.querySelectorAll('.map-node-resource').length,
    }))()
  `)
  record(
    '"Emphasise the conflict" dims the quiet jobs rather than removing them',
    afterFocus.jobs === beforeFocus &&
      afterFocus.locks > 0,
    `${beforeFocus} jobs -> ${afterFocus.jobs}, ${afterFocus.locks} locks`,
  )

  // Put it back.
  await evaluate(`
    (() => {
      const rows = [...document.querySelectorAll('.rail-check')]
      const row = rows.find(r => r.textContent.includes('Emphasise the conflict'))
      const sw = row ? row.querySelector('.rail-switch') : null
      if (sw) sw.click()
      return true
    })()
  `)
  await sleep(700)

  const beforeIdle = await evaluate(
    `document.querySelectorAll('.map-node-resource').length`,
  )
  await evaluate(`
    (() => {
      const rows = [...document.querySelectorAll('.rail-check')]
      const row = rows.find(r => r.textContent.includes('Idle locks'))
      const sw = row ? row.querySelector('.rail-switch') : null
      if (sw) sw.click()
      return true
    })()
  `)
  await sleep(700)
  const afterIdle = await evaluate(
    `document.querySelectorAll('.map-node-resource').length`,
  )
  record(
    '"Idle locks" clears the locks nobody waits for',
    afterIdle !== beforeIdle,
    `${beforeIdle} locks -> ${afterIdle} locks`,
  )

  await evaluate(`
    (() => {
      const rows = [...document.querySelectorAll('.rail-check')]
      const row = rows.find(r => r.textContent.includes('Idle locks'))
      const sw = row ? row.querySelector('.rail-switch') : null
      if (sw) sw.click()
      return true
    })()
  `)
  await sleep(700)

  console.log('\n=== THE INSPECTOR RAIL ===')

  const inspector = await evaluate(`
    (() => ({
      live: !!document.querySelector('.state-summary-headline')
        || !!document.querySelector('.state-counts'),
      counts: document.querySelectorAll('.state-count').length,
      tabs: document.querySelectorAll('.inspector-tab').length,
    }))()
  `)
  record(
    'the inspector says what is happening',
    inspector.live && inspector.counts > 0,
    `${inspector.counts} state counts`,
  )
  record(
    'the inspector carries the tabbed panels',
    inspector.tabs >= 2,
    `${inspector.tabs} tabs`,
  )

  // Clicking a node on the map fills in the detail panel.
  await evaluate(`
    (() => {
      const node = document.querySelector('.map-node-job')
      if (node) node.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      return true
    })()
  `)
  await sleep(500)
  const selected = await evaluate(`
    (() => ({
      selected: document.querySelectorAll('.map-node-selected').length,
      name: document.querySelector('.node-detail-name')?.textContent ?? null,
    }))()
  `)
  record(
    'clicking a node shows its detail',
    selected.selected > 0 && Boolean(selected.name),
    selected.name,
  )

  console.log('\n=== THE POLICY CHIPS ===')

  await evaluate(`
    (() => {
      const chip = document.querySelector('[data-policy="prevention"]')
      if (chip) chip.click()
      return true
    })()
  `)
  await sleep(800)
  const policy = await evaluate(`
    (() => {
      const active = document.querySelector('[data-policy].active')
      return active ? active.getAttribute('data-policy') : null
    })()
  `)
  record('a policy chip can be selected', policy === 'prevention', String(policy))

  console.log('\n=== COMPARING POLICIES ===')

  // The comparison lives behind a tab in the inspector, so it is opened
  // from there rather than from a button on the page.
  await evaluate(`
    (() => {
      const tab = [...document.querySelectorAll('.inspector-tab')].find(t =>
        t.textContent.trim() === 'Compare')
      if (tab) tab.click()
      return true
    })()
  `)
  await sleep(400)
  await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(x =>
        x.textContent.trim() === 'Compare all policies')
      if (b) b.click()
      return true
    })()
  `)
  await sleep(5000)
  const comparison = await evaluate(`
    (() => ({
      cards: document.querySelectorAll('.comparison-card, .policy-card').length,
      visible: !!document.querySelector('.comparison, .policy-comparison'),
    }))()
  `)
  record(
    'comparing the policies produces a result',
    comparison.cards > 0 || comparison.visible,
    `${comparison.cards} cards`,
  )

  console.log('\n=== THE PAGE DOES NOT SCROLL ===')

  for (const size of [
    { width: 1680, height: 1000 },
    { width: 1280, height: 800 },
    { width: 1024, height: 768 },
  ]) {
    await pageSend('Emulation.setDeviceMetricsOverride', {
      width: size.width,
      height: size.height,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await sleep(700)

    const fit = await evaluate(`
      (() => ({
        scrollHeight: document.documentElement.scrollHeight,
        innerHeight: window.innerHeight,
        mapWidth: document.querySelector('.console-map')?.clientWidth ?? 0,
        rightCollapsed:
          document.querySelector('.console')?.dataset.right === 'collapsed',
        leftCollapsed:
          document.querySelector('.console')?.dataset.left === 'collapsed',
      }))()
    `)

    record(
      `the page does not scroll at ${size.width}x${size.height}`,
      fit.scrollHeight <= fit.innerHeight + 1,
      `scrollHeight ${fit.scrollHeight} vs ${fit.innerHeight}`,
    )

    if (size.width === 1280) {
      record(
        'the right rail stays open at 1280 and the map keeps its width',
        !fit.rightCollapsed && fit.mapWidth >= 640,
        `map ${fit.mapWidth}px, right ${fit.rightCollapsed ? 'collapsed' : 'open'}`,
      )
    }

    if (size.width === 1024) {
      record(
        'both rails are collapsed at 1024 so the map takes the width',
        fit.leftCollapsed && fit.rightCollapsed,
        `left ${fit.leftCollapsed ? 'collapsed' : 'open'}, right ${
          fit.rightCollapsed ? 'collapsed' : 'open'
        }`,
      )
    }
  }

  // Back to the wide layout for the remaining checks.
  await pageSend('Emulation.setDeviceMetricsOverride', {
    width: 1680,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await sleep(600)

  console.log('\n=== CONSOLE ===')
  record(
    'no errors were raised along the way',
    consoleErrors.length === 0,
    consoleErrors.length ? consoleErrors.join(' | ') : 'clean',
  )

  const failed = results.filter((r) => !r.ok)
  console.log(
    `\n${results.length - failed.length}/${results.length} journey checks passed.`,
  )
  if (failed.length) {
    console.log('\nFAILED:')
    for (const f of failed) console.log(`  - ${f.name}: ${f.detail ?? ''}`)
    process.exitCode = 1
  }
} catch (error) {
  console.error('JOURNEY ERROR:', error.message)
  process.exitCode = 1
} finally {
  chrome.kill()
}
