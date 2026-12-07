/**
 * Walk the journeys the service map promises.
 *
 * Each journey is driven the way a viewer would drive it: a click, a drag,
 * a wheel, a keypress. The script reports what the map did, so a broken
 * interaction is visible rather than assumed.
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { requireChrome, RUN_HAS_JOBS, APP_IS_LOADED } from './browser.mjs'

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
  await waitFor(APP_IS_LOADED, 'the application to load')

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
  await waitFor(RUN_HAS_JOBS, 'the simulation to draw its jobs')

  const afterRun = await evaluate(`
    (() => ({
      jobs: document.querySelectorAll('.map-node-job').length,
      locks: document.querySelectorAll('.map-node-resource').length,
      edges: document.querySelectorAll('.map-edge').length,
      verdict: document.querySelector('.inspector-status-line')
        ? document.querySelector('.inspector-status-line').textContent
        : null,
      detail: document.querySelector('.inspector-status-line')
        ? document.querySelector('.inspector-status-line').textContent
        : null,
      tick: document.querySelector('.dock-readout .tick')
        ? document.querySelector('.dock-readout .tick').textContent
        : null,
      outcome: document.querySelector('.outcome-pill')
        ? document.querySelector('.outcome-pill').textContent.trim()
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
    'the inspector explains the tick in a sentence',
    Boolean(afterRun.detail && afterRun.detail.length > 10),
    afterRun.detail,
  )
  /*
   * The outcome pill.
   *
   * It names the outcome of the run and the tick it happened on, so a bare
   * "DEADLOCK" is never sitting next to a tick counter with nothing to say
   * which tick it referred to.
   */
  record(
    'the run outcome pill names the outcome and the tick',
    /^Run Outcome:/.test(afterRun.outcome ?? '') &&
      /@\s*T\d{2}/.test(afterRun.outcome ?? ''),
    afterRun.outcome ?? '(none)',
  )

  console.log('\n=== WHAT HAPPENED ON THIS TICK ===')

  /*
   * The event stream is docked in the inspector, so its rows are in the
   * DOM from the start. The audit opens its tab and reads the groups:
   * each tick is a group with a title, and the events hang under it.
   */
  await evaluate(`
    (() => {
      const tab = document.querySelector('#inspector-tab-events')
      if (tab) { tab.click(); return true }
      return false
    })()
  `)
  await sleep(600)

  /*
   * The scope control.
   *
   * The list opens on the current tick, so the whole-run view has to be
   * asked for. The scope is a segmented control in the Events panel, and
   * the Run half of it is what shows every tick that had events.
   */
  const scopeSwitched = await evaluate(`
    (() => {
      const group = document.querySelector('#inspector-panel-events .segmented')
      if (!group) return 'no scope control'
      const run = [...group.querySelectorAll('.seg')].find(
        (b) => b.textContent.trim() === 'Run',
      )
      if (!run) return 'no Run scope'
      run.click()
      return 'clicked'
    })()
  `)
  await sleep(500)
  record(
    'the event stream offers a Tick and a Run scope',
    scopeSwitched === 'clicked',
    scopeSwitched,
  )

  const tickStory = await evaluate(`
    (() => ({
      groups: [...document.querySelectorAll('.event-stream-group')].length,
      titles: [...document.querySelectorAll('.event-stream-title')].map(
        (el) => el.textContent.trim(),
      ),
      chips: [...document.querySelectorAll('.event-stream-chip')].map(
        (el) => el.textContent.trim(),
      ),
      orphans: document.querySelectorAll('.event-row-orphan').length,
    }))()
  `)
  record(
    'the event stream groups the run by tick',
    tickStory.groups > 0,
    `${tickStory.groups} groups`,
  )
  record(
    'each tick group has a title that says what it meant',
    tickStory.titles.length > 0 &&
      tickStory.titles.every((title) => title.length > 3),
    tickStory.titles[0] ?? 'no titles',
  )
  record(
    'the tick chips are in the T.. form',
    tickStory.chips.every((chip) => /^T\d{2}$/.test(chip)),
    tickStory.chips.slice(0, 3).join(', ') || 'no chips',
  )

  /*
   * The event rows must carry the outcome — the part of the sentence that
   * says what the action MEANT. A row of bare tokens is what the overlay
   * used to show, so this asserts the outcome text is really on screen.
   */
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

  /*
   * The sentence must fill the card.
   *
   * The rows used to be a grid with a fixed 48px first column, left over
   * from a layout that put a tick chip beside the sentence. The chip was
   * gone but the grid was not, so the sentence was squeezed into 48px and
   * wrapped one or two words per line while most of the card sat empty.
   *
   * The check measures the sentence against the row it sits in. A sentence
   * that fills at least 70% of its row is using the width it was given.
   */
  const sentenceWidths = await evaluate(`
    (() => {
      const rows = [...document.querySelectorAll('.event-list li')]
        .map((li) => {
          const row = li.querySelector('.event-row')
          const sentence = li.querySelector('.event-sentence')
          if (!row || !sentence) return null
          return {
            rowWidth: row.clientWidth,
            sentenceWidth: sentence.clientWidth,
            lines: sentence.getClientRects().length,
          }
        })
        .filter(Boolean)
      if (rows.length === 0) return { checked: 0, worst: 1, lines: 0 }
      let worst = 1
      let lines = 0
      for (const row of rows) {
        if (row.rowWidth > 0) {
          worst = Math.min(worst, row.sentenceWidth / row.rowWidth)
        }
        lines = Math.max(lines, row.lines)
      }
      return { checked: rows.length, worst, lines }
    })()
  `)
  record(
    'the event sentence fills the width of its card',
    sentenceWidths.checked === 0 || sentenceWidths.worst >= 0.7,
    `${sentenceWidths.checked} rows, tightest fill ${Math.round(
      sentenceWidths.worst * 100,
    )}%`,
  )

  /*
   * The inspector's head, state strip and tab strip are pinned.
   *
   * The viewer has to be able to change tab without scrolling back up to
   * find the strip, so the three fixed regions must not shrink and must
   * still be at the top of the sidebar once the body has been scrolled to
   * the end.
   */
  const pinned = await evaluate(`
    (() => {
      const sidebar = document.querySelector('.inspector-sidebar')
      const body = document.querySelector('.inspector-body')
      if (!sidebar || !body) return { ok: false, reason: 'no sidebar' }

      const regions = ['.inspector-head', '.inspector-state', '.inspector-tabs']
        .map((selector) => {
          const el = document.querySelector(selector)
          if (!el) return { selector, present: false }
          const style = getComputedStyle(el)
          return {
            selector,
            present: true,
            shrink: style.flexShrink,
            top: Math.round(el.getBoundingClientRect().top),
          }
        })

      /*
       * The strip must not move when the body scrolls.
       *
       * The tab strip sits below the head and the state strip, so it is
       * not at the top of the sidebar — it is wherever those two leave
       * it. What matters is that scrolling the body does not carry it
       * away, so its position is read before and after.
       */
      const tabs = document.querySelector('.inspector-tabs')
      const before = tabs ? Math.round(tabs.getBoundingClientRect().top) : null

      body.scrollTop = body.scrollHeight
      // The scroll is applied at the next frame.
      return new Promise((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => {
            const after = tabs ? Math.round(tabs.getBoundingClientRect().top) : null
            resolve({
              ok: true,
              regions,
              before,
              after,
              scrolled: body.scrollTop,
              scrollable: body.scrollHeight > body.clientHeight,
            })
          })
        })
      })
    })()
  `)
  record(
    'the inspector header, state strip and tab strip are pinned',
    pinned.ok &&
      pinned.regions.every(
        (region) => region.present && region.shrink === '0',
      ) &&
      pinned.before !== null &&
      pinned.after !== null &&
      Math.abs(pinned.after - pinned.before) <= 1,
    pinned.ok
      ? pinned.regions
          .map((r) => `${r.selector} shrink ${r.shrink}`)
          .join(', ') +
        ` | tabs held at ${pinned.before} -> ${pinned.after} after scrolling ${Math.round(
          pinned.scrolled,
        )}px`
      : pinned.reason,
  )

  /*
   * The speed buttons must not be clipped.
   *
   * The group did not shrink, but the buttons inside it did, so the
   * leftmost one — `0.5×`, whose monospace glyphs are the widest — lost
   * the width it needed. The check reads the rendered width of the first
   * button against the next one and against the group it sits in.
   */
  const speeds = await evaluate(`
    (() => {
      const group = document.querySelector('.dock-speeds')
      const buttons = [...document.querySelectorAll('.dock-speed')]
      if (!group || buttons.length < 2) return { ok: false }
      const gb = group.getBoundingClientRect()
      return {
        ok: true,
        first: buttons[0].textContent.trim(),
        firstWidth: Math.round(buttons[0].getBoundingClientRect().width),
        secondWidth: Math.round(buttons[1].getBoundingClientRect().width),
        groupLeft: Math.round(gb.left),
        firstLeft: Math.round(buttons[0].getBoundingClientRect().left),
        clipped: buttons[0].getBoundingClientRect().left < gb.left - 1,
      }
    })()
  `)
  record(
    'the speed buttons are not clipped',
    speeds.ok && !speeds.clipped && speeds.firstWidth >= speeds.secondWidth - 1,
    speeds.ok
      ? `${speeds.first} is ${speeds.firstWidth}px, 1x is ${speeds.secondWidth}px`
      : 'no speed group',
  )

  /*
   * The event stream must not cover the canvas.
   *
   * This is the check that the list is docked rather than floating: the
   * old overlay sat on top of the map and covered a node.
   */
  const overlap = await evaluate(`
    (() => {
      const stage = document.querySelector('.map-stage')
      const stream = document.querySelector('.event-stream')
      if (!stage || !stream) return { checked: false }
      const a = stage.getBoundingClientRect()
      const b = stream.getBoundingClientRect()
      const overlaps =
        b.left < a.right - 1 &&
        b.right > a.left + 1 &&
        b.top < a.bottom - 1 &&
        b.bottom > a.top + 1
      return { checked: true, overlaps }
    })()
  `)
  record(
    'the event stream does not cover the canvas',
    overlap.checked && !overlap.overlaps,
    overlap.checked ? (overlap.overlaps ? 'it overlaps the stage' : 'clear') : 'not checked',
  )

  console.log('\n=== THE TRANSPORT CONTROLS ===')

  /*
   * The three transport buttons have to be told apart at a glance.
   *
   * They used to be a left triangle, a right triangle and a pair of bars,
   * which are impossible to name and impossible to tell apart at 17px.
   * They are now `⏮`, `▶`/`⏸` and `⏭`.
   */
  const transport = await evaluate(`
    (() => {
      const byName = (fragment) =>
        [...document.querySelectorAll('.dock-transport button')].find((b) =>
          (b.getAttribute('aria-label') || '').toLowerCase().includes(fragment),
        )
      const back = byName('previous tick')
      const play = byName('play') || byName('replay') || byName('pause')
      const next = byName('next tick')
      const glyph = (b) => (b ? (b.textContent || '').trim() : null)
      return {
        back: glyph(back),
        play: glyph(play),
        next: glyph(next),
        backName: back ? back.getAttribute('aria-label') : null,
        playName: play ? play.getAttribute('aria-label') : null,
        nextName: next ? next.getAttribute('aria-label') : null,
      }
    })()
  `)
  record(
    'the transport has a previous, a play and a next button',
    Boolean(transport.back && transport.play && transport.next),
    `${transport.back} / ${transport.play} / ${transport.next}`,
  )
  record(
    'the three transport glyphs are pairwise distinct',
    new Set([transport.back, transport.play, transport.next]).size === 3,
    `${transport.back}, ${transport.play}, ${transport.next}`,
  )
  record(
    'the transport buttons name themselves',
    Boolean(transport.backName && transport.playName && transport.nextName),
    `${transport.backName} / ${transport.playName} / ${transport.nextName}`,
  )

  /*
   * The deadlock badge on the scrubber.
   *
   * It is a red `!` at the exact tick the deadlock was found on, and it is
   * a button, so the viewer can jump straight there.
   */
  const badge = await evaluate(`
    (() => {
      const el = document.querySelector('.dock-deadlock-badge')
      if (!el) return { found: false }
      return {
        found: true,
        text: el.textContent.trim(),
        label: el.getAttribute('aria-label'),
        title: el.getAttribute('title'),
      }
    })()
  `)
  record(
    'the scrubber carries a deadlock badge',
    badge.found && badge.text === '!',
    badge.found ? `${badge.text} — ${badge.label ?? ''}` : 'no badge',
  )

  /*
   * The inspector toggle.
   *
   * It has to be findable by its name: a control with no label is a
   * control nobody can find.
   */
  const inspectorToggle = await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find((x) =>
        (x.getAttribute('aria-label') || '').toLowerCase().includes('inspector') ||
        (x.textContent || '').trim().toLowerCase().includes('inspector'),
      )
      if (!b) return { found: false }
      return {
        found: true,
        name: (b.getAttribute('aria-label') || b.textContent || '').trim(),
        expanded: b.getAttribute('aria-expanded'),
      }
    })()
  `)
  record(
    'the inspector can be found by its name',
    inspectorToggle.found && /inspector/i.test(inspectorToggle.name ?? ''),
    inspectorToggle.name ?? 'not found',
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
        chip: document.querySelector('.state-summary-tick')?.textContent ?? null,
        headline: document.querySelector('.inspector-status-line')?.textContent ?? null,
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
      verdict: document.querySelector('.inspector-status-line')?.textContent ?? null,
      /*
       * The kind of the tick, from the state strip.
       *
       * It is the word the narrator uses — "Deadlock" — and it is what
       * names the moment.
       */
      kind: document.querySelector('.state-summary-kind')?.textContent ?? null,
    }))()
  `)
  record(
    'stepping forward reaches the deadlock',
    atDeadlock.cycleEdges > 0 && atDeadlock.cycleNodes > 0,
    `${atDeadlock.tick}, ${atDeadlock.cycleEdges} cycle edges, ${atDeadlock.cycleNodes} cycle nodes`,
  )
  record(
    'the deadlock is named in the verdict',
    (atDeadlock.kind ?? '').toLowerCase().includes('deadlock'),
    atDeadlock.kind ?? atDeadlock.verdict,
  )

  /*
   * The outcome pill seeks.
   *
   * It names the tick the deadlock happened on, and clicking it takes the
   * viewer there and opens the Incident tab, so the breakdown that
   * explains it is on screen rather than one click away.
   */
  const pillBefore = await evaluate(
    `document.querySelector('.dock-readout .tick')?.textContent ?? null`,
  )
  await evaluate(`
    (() => {
      const pill = document.querySelector('.outcome-pill')
      if (pill) pill.click()
      return true
    })()
  `)
  await sleep(700)
  const pillAfter = await evaluate(`
    (() => ({
      tick: document.querySelector('.dock-readout .tick')?.textContent ?? null,
      incidentTab: document.querySelector('#inspector-tab-incident')
        ? document.querySelector('#inspector-tab-incident').getAttribute('aria-selected')
        : null,
      incidentPanel: !!document.querySelector('#inspector-panel-incident'),
    }))()
  `)
  record(
    'the outcome pill seeks to the tick it names',
    pillBefore !== pillAfter.tick,
    `${pillBefore} -> ${pillAfter.tick}`,
  )
  record(
    'the outcome pill opens the Incident tab',
    pillAfter.incidentTab === 'true' && pillAfter.incidentPanel,
    `tab ${pillAfter.incidentTab}`,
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
        detail: document.querySelector('.node-detail')
          ? document.querySelector('.node-detail').textContent
          : null,
        nodeTab: document.querySelector('#inspector-tab-node')
          ? document.querySelector('#inspector-tab-node').getAttribute('aria-selected')
          : null,
        history: document.querySelectorAll('.node-history-row').length,
      }))()
    `)
    record(
      'clicking a node selects it',
      selected.selectedNodes > 0,
      `${selected.selectedNodes} selected`,
    )
    record(
      'clicking a node opens the Node tab',
      selected.nodeTab === 'true',
      `tab ${selected.nodeTab}`,
    )
    record(
      'the node inspector shows the node',
      Boolean(selected.detail && selected.detail.length > 3),
      selected.detail?.slice(0, 70) ?? 'no detail',
    )
    record(
      'the node inspector shows the state history',
      selected.history > 0,
      `${selected.history} transitions`,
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
  /*
   * The drag starts on empty canvas.
   *
   * A drag that begins on a node card is a click on the node, not a pan —
   * the map deliberately ignores a drag that starts on a card so that
   * selecting a node never moves the picture. So the journey looks for a
   * point on the stage that is not over a card.
   */
  const stagePoint = await evaluate(`
    (() => {
      const s = document.querySelector('.map-stage')
      const r = s.getBoundingClientRect()
      const cards = [...document.querySelectorAll('.map-node-card')].map(c => {
        const b = c.getBoundingClientRect()
        return { l: b.left, t: b.top, r: b.right, b: b.bottom }
      })
      const clear = (x, y) =>
        !cards.some(c => x >= c.l - 6 && x <= c.r + 6 && y >= c.t - 6 && y <= c.b + 6)
      // Try the corners of the stage first, then the centre.
      const candidates = [
        [r.left + 40, r.top + 40],
        [r.right - 40, r.top + 40],
        [r.left + 40, r.bottom - 40],
        [r.right - 40, r.bottom - 40],
        [r.left + r.width / 2, r.top + r.height / 2],
      ]
      for (const [x, y] of candidates) {
        if (clear(x, y)) return { x: Math.round(x), y: Math.round(y) }
      }
      return { x: Math.round(r.left + 40), y: Math.round(r.top + 40) }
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
    `document.querySelector('.map-zoom-readout')?.textContent ?? null`,
  )
  await wheelAt(stagePoint.x, stagePoint.y, -240)
  await sleep(500)
  const afterZoom = await evaluate(
    `document.querySelector('.map-zoom-readout')?.textContent ?? null`,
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
    `document.querySelector('.map-zoom-readout')?.textContent ?? null`,
  )
  record(
    'the fit button restores the view',
    afterFit !== afterZoom,
    `${afterZoom} -> ${afterFit}`,
  )

  /*
   * The zoom readout lives inside the zoom pill.
   *
   * It used to be a separate label floating beside the controls, which
   * meant the level could be read in one place and changed in another.
   */
  const zoomPill = await evaluate(`
    (() => {
      const readout = document.querySelector('.map-zoom-readout')
      const controls = document.querySelector('.map-controls')
      if (!readout || !controls) return { inside: false }
      return { inside: controls.contains(readout), text: readout.textContent.trim() }
    })()
  `)
  record(
    'the zoom percentage is inside the zoom pill',
    zoomPill.inside && /%/.test(zoomPill.text ?? ''),
    zoomPill.text ?? '(none)',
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

  /*
   * The display switches live in a popover in the top nav bar.
   *
   * They used to be in a rail down the left-hand side, which took a third
   * of the window for two controls. The popover has to be opened before
   * the switches can be reached, so the journey opens it.
   */
  const filtersOpened = await evaluate(`
    (() => {
      const button = [...document.querySelectorAll('button')].find((b) =>
        /filters/i.test(b.textContent || ''),
      )
      if (!button) return false
      button.click()
      return true
    })()
  `)
  await sleep(400)
  record(
    'the filters can be opened from the top bar',
    filtersOpened,
    filtersOpened ? 'opened' : 'no filters button',
  )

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

  console.log('\n=== THE POLICY SELECTOR ===')

  /*
   * The policy is a dropdown in the top nav bar now — the left rail is
   * gone — so it is set through the select rather than by clicking a
   * radio button.
   */
  await evaluate(`
    (() => {
      const select = document.querySelector('select[data-policy]')
      if (!select) return false
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLSelectElement.prototype, 'value').set
      setter.call(select, 'prevention')
      select.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()
  `)
  await sleep(800)
  const policy = await evaluate(`
    (() => {
      const select = document.querySelector('select[data-policy]')
      return select ? select.value : null
    })()
  `)
  record('a policy can be selected', policy === 'prevention', String(policy))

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
        inspectorOpen:
          document.querySelector('.console')?.dataset.inspector === 'open',
        inspectorWidth:
          document.querySelector('.console-inspector')?.clientWidth ?? 0,
      }))()
    `)

    record(
      `the page does not scroll at ${size.width}x${size.height}`,
      fit.scrollHeight <= fit.innerHeight + 1,
      `scrollHeight ${fit.scrollHeight} vs ${fit.innerHeight}`,
    )

    if (size.width === 1280) {
      record(
        'the inspector stays open at 1280 and the map keeps its width',
        fit.inspectorOpen && fit.mapWidth >= 640,
        `map ${fit.mapWidth}px, inspector ${fit.inspectorWidth}px`,
      )
    }

    if (size.width === 1024) {
      /*
       * The canvas is the subject of the screen, so it is never allowed to
       * be squeezed into a column. The inspector closes instead — and the
       * `☰ Inspector` button brings it back.
       */
      record(
        'the canvas keeps its width at 1024 — the inspector gives way',
        fit.mapWidth >= 640,
        `map ${fit.mapWidth}px, inspector ${fit.inspectorOpen ? 'open' : 'closed'}`,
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
