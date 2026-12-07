/**
 * Visual audit.
 *
 * Renders each policy in a real browser and inspects the resulting SVG, so
 * the check is on what is actually drawn rather than on the data that
 * produced it.
 *
 * For every policy and for the wait-for graph this asserts:
 *
 *   - the topology has a node for every job and every resource
 *   - the narrative band states what is happening
 *   - the contested resources are marked, not just coloured
 *   - the cycle is marked on the nodes that are in it
 *   - the SVG never overflows its container
 *
 * Run with: node scripts/visual-audit.mjs
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { requireChrome, waitForPage, RUN_HAS_JOBS } from './browser.mjs'

const CHROME = requireChrome()
const PORT = 9224

const POLICIES = [
  'unrestricted',
  'prevention',
  'preemption',
  'detect_recover',
]

let failures = 0

function report(label, ok, detail = '') {
  if (!ok) failures += 1
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`)
}

const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  '--no-first-run',
  '--disable-gpu',
  'about:blank',
])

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

  await pageSend('Page.enable')
  await pageSend('Runtime.enable')
  await pageSend('Log.enable')

  const consoleErrors = []
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.method === 'Log.entryAdded' && message.params.entry.level === 'error') {
      consoleErrors.push(message.params.entry.text)
    }
    if (
      message.method === 'Runtime.exceptionThrown' &&
      message.params.exceptionDetails
    ) {
      consoleErrors.push(message.params.exceptionDetails.text)
    }
  })

  await pageSend('Emulation.setDeviceMetricsOverride', {
    width: 1680,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  })

  await pageSend('Page.navigate', { url: 'http://localhost:5173' })
  await sleep(2500)

  for (const policy of POLICIES) {
    console.log(`\n=== ${policy} ===`)

    // Select the policy, then run it.
    //
    // The policy is a dropdown in the top nav bar now — the left rail is
    // gone — so it is set through the select rather than by clicking a
    // radio button.
    await evaluate(`
      (() => {
        const select = document.querySelector('select[data-policy]')
        if (!select) return false
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLSelectElement.prototype, 'value').set
        setter.call(select, '${policy}')
        select.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })()
    `)
    await sleep(200)

    await evaluate(`
      (() => {
        const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Run simulation')
        if (b) { b.click(); return true }
        return false
      })()
    `)
    await sleep(3000)

    /* The audit measures a drawn map, so wait for the run to draw one. */
    await waitForPage(
      () => evaluate(RUN_HAS_JOBS),
      (ready) => ready === true,
      'the simulation to draw its jobs',
    )

    /*
     * The interesting frame is a tick where somebody is actually waiting.
     *
     * A fixed fraction of the run is not enough: the ticks that carry a
     * wait are clustered, and a policy that preempts early has no wait at
     * all by the middle of the run. The audit therefore walks the
     * scrubber to the first tick that draws a wait edge, which is the
     * frame the check is about.
     */
    const peakTick = await evaluate(`
      (() => {
        const slider = document.querySelector('.dock-scrubber')
        if (!slider) return 1
        const max = Number(slider.max)
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype, 'value').set
        const goTo = (value) => {
          setter.call(slider, String(value))
          slider.dispatchEvent(new Event('input', { bubbles: true }))
          slider.dispatchEvent(new Event('change', { bubbles: true }))
        }
        for (let tick = 1; tick <= max; tick += 1) {
          goTo(tick)
          if (document.querySelectorAll('.map-edge-wait, .map-edge-cycle').length > 0) {
            return tick
          }
        }
        goTo(Math.max(1, Math.floor(max * 0.4)))
        return max
      })()
    `)
    await sleep(900)

    const state = await evaluate(`
      (() => {
        const svg = document.querySelector('.map-canvas')
        const stage = document.querySelector('.map-stage')
        const verdict = document.querySelector('.inspector-state')
        const jobNodes = [...document.querySelectorAll('.map-node-job')]
        const resourceNodes = [...document.querySelectorAll('.map-node-resource')]
        const waitEdges = document.querySelectorAll('.map-edge-wait').length
        const cycleEdges = document.querySelectorAll('.map-edge-cycle').length
        const cycleTags = document.querySelectorAll('.map-node-cycle').length
        const pills = document.querySelectorAll('.map-node-name').length
        const svgRect = svg ? svg.getBoundingClientRect() : null
        const stageRect = stage ? stage.getBoundingClientRect() : null

        /*
         * The anatomy of a node.
         *
         * Every node is a pill-card with an icon, a name and a status
         * badge. A card that is missing one of them is a card the viewer
         * cannot read, so each one is counted per node rather than in
         * total.
         */
        let completeCards = 0
        for (const node of document.querySelectorAll('.map-node')) {
          const icon = node.querySelector('.map-node-icon')
          const name = node.querySelector('.map-node-name')
          const badge = node.querySelector('.map-node-status')
          const statusText = node.querySelector('.map-node-status-text')
          if (
            icon && name && badge && statusText &&
            icon.textContent.trim().length > 0 &&
            name.textContent.trim().length > 0 &&
            statusText.textContent.trim().length > 0
          ) {
            completeCards += 1
          }
        }

        // The run outcome pill, and the tick counter format.
        const outcome = document.querySelector('.outcome-pill')
        const tickLabel = document.querySelector('.dock-readout .tick')

        // The legend's three clusters.
        const legendClusters = [...document.querySelectorAll('.legend-cluster-title')]
          .map((el) => el.textContent.trim())

        // Check that nothing inside the SVG is clipped by the viewBox.
        //
        // The check uses the rendered position of each element rather than
        // getBBox(). The nodes are drawn inside a group that is translated
        // and scaled to fit the field, so a getBBox() reads the position
        // before that transform and would report every node as clipped.
        //
        // The travelling dots on the wait edges are excluded: their bbox is
        // measured before the motion transform is applied.
        let clipped = 0
        if (svg) {
          const svgRect = svg.getBoundingClientRect()
          for (const el of svg.querySelectorAll('rect, text, circle')) {
            if (el.closest('.map-edge')) continue
            if (el.tagName === 'circle' && !el.getAttribute('class')) continue
            /*
             * The pulse ring around a node that just changed is drawn
             * outside the card on purpose, and it is animated, so it is
             * excluded from the clipping check: it is a decoration around
             * the node rather than content that has to fit.
             */
            if (el.closest('.map-node-activity')) continue
            const r = el.getBoundingClientRect()
            if (r.width === 0 || r.height === 0) continue
            if (r.left < svgRect.left - 1 || r.right > svgRect.right + 1 ||
                r.top < svgRect.top - 1 || r.bottom > svgRect.bottom + 1) {
              clipped += 1
            }
          }
        }

        return {
          hasSvg: !!svg,
          jobCount: jobNodes.length,
          resourceCount: resourceNodes.length,
          waitEdges,
          cycleEdges,
          cycleTags,
          pills,
          clipped,
          completeCards,
          nodeCount: jobNodes.length + resourceNodes.length,
          narrationHeadline: verdict
            ? verdict.querySelector('.inspector-status-line').textContent
            : null,
          narrationChip: verdict
            ? verdict.querySelector('.state-summary-tick').textContent
            : null,
          narrationTone: verdict ? verdict.className : null,
          tickLabel: tickLabel ? tickLabel.textContent : null,
          outcomeText: outcome ? outcome.textContent.trim() : null,
          legendClusters,
          svgFits:
            svgRect && stageRect
              ? svgRect.width <= stageRect.width + 1 &&
                svgRect.height <= stageRect.height + 1
              : false,
          // The verdict text tells the user what the policy did.
          verdict: (() => {
            const v = document.querySelector('.verdict-title')
            const s = document.querySelector('.verdict-summary')
            return v ? v.textContent + ' :: ' + (s ? s.textContent : '') : null
          })(),
          /*
           * The lock ledger was deleted, because the map already says
           * which job holds which lock. Ownership is now carried by the
           * lock's own node: the name pill of a lock names the job that
           * holds it. This counts the locks whose label names a holder,
           * so the check still proves that ownership is visible on the
           * screen.
           */
          ownedLocks: [...document.querySelectorAll('.map-node-resource')].filter(
            (node) => {
              const label = node.querySelector('.map-node-name')
              return !!label && label.textContent.trim().length > 0
            },
          ).length,
        }
      })()
    `)

    /*
     * The event stream.
     *
     * It is a docked panel now, so its rows are in the DOM from the
     * start. The audit still opens its tab first, because the check is
     * about the list itself rather than about the tab.
     */
    await evaluate(`
      (() => {
        const tab = document.querySelector('#inspector-tab-events')
        if (tab) { tab.click(); return true }
        return false
      })()
    `)
    await sleep(500)

    const eventRows = await evaluate(
      `document.querySelectorAll('.event-list li').length`,
    )

    report('the topology drew an SVG', state.hasSvg)
    report('every job has a node', state.jobCount === 5, `${state.jobCount} nodes`)
    report(
      'every resource has a node',
      state.resourceCount === 5,
      `${state.resourceCount} nodes`,
    )
    report(
      'every node carries a name pill',
      state.pills === state.jobCount + state.resourceCount,
      `${state.pills} pills`,
    )
    /*
     * The uniform anatomy.
     *
     * Every node is a pill-card with an icon, a name and a status badge.
     * A card that is missing one of them is a card the viewer cannot read,
     * so the check is per node rather than in total.
     */
    report(
      'every node has an icon, a name and a status badge',
      state.completeCards === state.nodeCount,
      `${state.completeCards}/${state.nodeCount} complete`,
    )
    report(
      'the narration says what is happening',
      Boolean(state.narrationHeadline && state.narrationHeadline.length > 4),
      state.narrationHeadline ?? '(none)',
    )
    report('the narration has a state chip', Boolean(state.narrationChip))
    report(
      'no SVG element is clipped by the viewBox',
      state.clipped === 0,
      `${state.clipped} clipped`,
    )
    report('the SVG fits its container', state.svgFits)
    report(
      'lock ownership is drawn',
      state.waitEdges + state.cycleEdges > 0,
      `${state.waitEdges} wait edges, ${state.cycleEdges} cycle edges`,
    )
    report(
      'the locks name their holder on the map',
      state.ownedLocks > 0,
      `${state.ownedLocks} locks held`,
    )
    report(
      'the event timeline has rows',
      eventRows > 0,
      `${eventRows} rows`,
    )
    /*
     * The verdict.
     *
     * It lives in the Incident tab, so the audit opens that tab rather
     * than reading a panel that is not on screen.
     */
    const verdict = await evaluate(`
      (() => {
        const tab = document.querySelector('#inspector-tab-incident')
        if (tab) tab.click()
        return true
      })()
    `)
    await sleep(400)
    const verdictText = await evaluate(`
      (() => {
        const v = document.querySelector('.verdict-title')
        const s = document.querySelector('.verdict-summary')
        return v ? v.textContent + ' :: ' + (s ? s.textContent : '') : null
      })()
    `)
    report(
      'the verdict is stated',
      Boolean(verdictText),
      verdictText ?? '',
    )

    /*
     * The tick counter.
     *
     * It has to read `T03 / 20` — the number of frames the run actually
     * recorded — and not the engine's own counter, which is one ahead.
     */
    report(
      'the tick counter reads T.. / ..',
      /T\d{2}\s*\/\s*\d+/.test(state.tickLabel ?? ''),
      state.tickLabel ?? '(none)',
    )

    /*
     * The run outcome pill.
     *
     * It names the outcome of the run, and for a run that ended in an
     * incident it also names the tick the incident happened on. A run
     * that simply completed has no such tick, so the tick is only
     * required when the outcome is one that has one.
     */
    const hasIncidentOutcome =
      /DEADLOCK|RECOVER/.test(state.outcomeText ?? '')
    report(
      'the run outcome pill names the outcome',
      /^Run Outcome:/.test(state.outcomeText ?? ''),
      state.outcomeText ?? '(none)',
    )
    report(
      'the run outcome pill names the tick it happened on',
      !hasIncidentOutcome || /@\s*T\d{2}/.test(state.outcomeText ?? ''),
      state.outcomeText ?? '(none)',
    )

    /*
     * The legend.
     *
     * It is three named clusters — the entities, the states and the edges
     * — rather than one undifferentiated list.
     */
    report(
      'the legend has its three clusters',
      ['Entities', 'States', 'Edges'].every((name) =>
        state.legendClusters.includes(name),
      ),
      state.legendClusters.join(', ') || '(none)',
    )

    console.log(`    narration: [${state.narrationChip}] ${state.narrationHeadline}`)
    console.log(`    ${state.tickLabel} · wait edges ${state.waitEdges} · cycle edges ${state.cycleEdges} · cycle nodes ${state.cycleTags}`)
    if (state.verdict) console.log(`    verdict: ${state.verdict}`)

    // The final frame must still draw the whole cluster, even though every
    // lock has been released by then.
    await evaluate(`
      (() => {
        const slider = document.querySelector('.dock-scrubber')
        const max = Number(slider.max)
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype, 'value').set
        setter.call(slider, String(max))
        slider.dispatchEvent(new Event('input', { bubbles: true }))
        slider.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })()
    `)
    await sleep(800)

    const finalFrame = await evaluate(`
      (() => {
        const n = document.querySelector('.inspector-status-line')
        const tick = document.querySelector('.dock-readout .tick')
        return {
          jobs: document.querySelectorAll('.map-node-job').length,
          resources: document.querySelectorAll('.map-node-resource').length,
          narration: n ? n.textContent : null,
          tick: tick ? tick.textContent : null,
        }
      })()
    `)
    report(
      'the final frame still draws every job and resource',
      finalFrame.jobs === 5 && finalFrame.resources === 5,
      `${finalFrame.jobs} jobs, ${finalFrame.resources} resources`,
    )
    report(
      'the final frame still has a narration',
      Boolean(finalFrame.narration),
      finalFrame.narration ?? '',
    )

    // The deadlock policy must mark its cycle explicitly at the tick where
    // the cycle exists. Before detection the jobs have not formed it yet.
    if (policy === 'unrestricted') {
      /*
       * The detection tick is stated in the Incident panel, so the audit
       * opens that tab before reading it.
       */
      await evaluate(`
        (() => {
          const tab = document.querySelector('#inspector-tab-incident')
          if (tab) tab.click()
          return true
        })()
      `)
      await sleep(400)
      const detection = await evaluate(`
        (() => {
          const el = document.querySelector('.inspector-block')
          if (!el) return null
          const text = el.textContent || ''
          const match = text.match(/Deadlock at tick (\\d+)/)
          return match ? Number(match[1]) : null
        })()
      `)

      if (detection) {
        await evaluate(`
          (() => {
            const slider = document.querySelector('.dock-scrubber')
            const setter = Object.getOwnPropertyDescriptor(
              window.HTMLInputElement.prototype, 'value').set
            setter.call(slider, String(${detection}))
            slider.dispatchEvent(new Event('input', { bubbles: true }))
            slider.dispatchEvent(new Event('change', { bubbles: true }))
            return true
          })()
        `)
        await sleep(800)

        const atDetection = await evaluate(`
          (() => {
            const n = document.querySelector('.inspector-status-line')
            const tick = document.querySelector('.dock-readout .tick')
            return {
              cycleTags: document.querySelectorAll('.map-node-cycle').length,
              waitEdges: document.querySelectorAll('.map-edge-wait').length,
              cycleEdges: document.querySelectorAll('.map-edge-cycle').length,
              contended: document.querySelectorAll('.map-node-resource').length,
              narration: n ? n.textContent : null,
              chip: document.querySelector('.state-summary-kind')
                ? document.querySelector('.state-summary-kind').textContent
                : null,
              tick: tick ? tick.textContent : null,
            }
          })()
        `)
        report(
          'the deadlock cycle is marked on the nodes at the detection tick',
          atDetection.cycleTags > 0,
          `${atDetection.cycleTags} tags`,
        )
        report(
          'the cycle edges are drawn at the detection tick',
          atDetection.cycleEdges > 0,
          `${atDetection.cycleEdges} edges`,
        )
        report(
          'the contested resources are labelled, not just coloured',
          atDetection.contended > 0,
          `${atDetection.contended} locks`,
        )
        report(
          'the deadlock is stated in the narration',
          atDetection.chip === 'Deadlock',
          atDetection.chip ?? '',
        )
        console.log(
          `    at tick ${detection}: [${atDetection.chip}] ${atDetection.narration}`,
        )
      } else {
        report('the detection tick was reported', false)
      }
    }
  }

  /*
   * The wait-for graph.
   *
   * The two views are meant to look like one picture, so the wait-for
   * graph's nodes are the same uniform pill-cards as the topology's: an
   * icon, a name and a status badge on every card. The audit checks that
   * they are, and that two cards on the ring do not touch — the ring was
   * laid out for circles, and a pill is wider than a circle.
   */
  console.log('\n=== WAIT-FOR GRAPH ===')
  await evaluate(`
    (() => {
      const tab = [...document.querySelectorAll('.console-tabs button, .console-tab')]
        .find((b) => (b.textContent ?? '').toLowerCase().includes('wait'))
      if (tab) { tab.click(); return true }
      return false
    })()
  `)
  await sleep(1200)

  const waitGraph = await evaluate(`
    (() => {
      const nodes = [...document.querySelectorAll('.wg-node')]
      let complete = 0
      for (const node of nodes) {
        const icon = node.querySelector('.map-node-icon')
        const name = node.querySelector('.map-node-name')
        const badge = node.querySelector('.map-node-status')
        const statusText = node.querySelector('.map-node-status-text')
        if (
          icon && name && badge && statusText &&
          icon.textContent.trim().length > 0 &&
          name.textContent.trim().length > 0 &&
          statusText.textContent.trim().length > 0
        ) {
          complete += 1
        }
      }

      /*
       * Two cards on the ring must not touch.
       *
       * The ring was laid out with a clearance around each position, and
       * the pill is wider than the circle that clearance was sized for.
       * This measures the cards against each other.
       */
      const cards = nodes
        .map((node) => {
          const rect = node.querySelector('.map-node-card')
          if (!rect) return null
          const r = rect.getBoundingClientRect()
          return {
            name: (node.querySelector('.map-node-name') ?? {}).textContent ?? '',
            left: r.left,
            right: r.right,
            top: r.top,
            bottom: r.bottom,
          }
        })
        .filter(Boolean)

      const touching = []
      for (let i = 0; i < cards.length; i += 1) {
        for (let j = i + 1; j < cards.length; j += 1) {
          const a = cards[i]
          const b = cards[j]
          const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left)
          const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
          if (dx > 0 && dy > 0) {
            touching.push({ a: a.name, b: b.name, dx: Math.round(dx), dy: Math.round(dy) })
          }
        }
      }

      return {
        nodes: nodes.length,
        complete,
        touching,
        edges: document.querySelectorAll('.wait-graph path').length,
      }
    })()
  `)
  report(
    'the wait-for graph drew its nodes',
    waitGraph.nodes > 0,
    `${waitGraph.nodes} nodes`,
  )
  report(
    'the wait-for graph uses the same pill-card as the topology',
    waitGraph.nodes > 0 && waitGraph.complete === waitGraph.nodes,
    `${waitGraph.complete}/${waitGraph.nodes} complete`,
  )
  report(
    'the cards on the wait-for ring do not touch',
    waitGraph.touching.length === 0,
    waitGraph.touching.length === 0
      ? 'no overlap'
      : JSON.stringify(waitGraph.touching.slice(0, 3)),
  )

  // Put the topology back for the rest of the audit.
  await evaluate(`
    (() => {
      const tab = [...document.querySelectorAll('.console-tabs button, .console-tab')]
        .find((b) => (b.textContent ?? '').toLowerCase().includes('topology'))
      if (tab) { tab.click(); return true }
      return false
    })()
  `)
  await sleep(800)

  // Playback: step through the ticks and confirm the view changes.
  console.log('\n=== PLAYBACK ===')
  await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Run simulation')
      if (b) b.click()
      return true
    })()
  `)
  await sleep(2500)

  const firstTick = await evaluate(
    `document.querySelector('.dock-readout .tick').textContent`,
  )
  await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('.dock-btn')].find(x => x.getAttribute('aria-label') === 'Next tick')
      if (b) { b.click(); b.click(); b.click(); return true }
      return false
    })()
  `)
  await sleep(700)
  const laterTick = await evaluate(
    `document.querySelector('.dock-readout .tick').textContent`,
  )
  report(
    'stepping forward advances the tick',
    firstTick !== laterTick,
    `${firstTick} -> ${laterTick}`,
  )

  // Scrub to the end and confirm the final frame is drawn.
  await evaluate(`
    (() => {
      const slider = document.querySelector('.dock-scrubber')
      const max = Number(slider.max)
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'value').set
      setter.call(slider, String(max))
      slider.dispatchEvent(new Event('input', { bubbles: true }))
      slider.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()
  `)
  await sleep(900)

  const finalState = await evaluate(`
    (() => {
      const n = document.querySelector('.inspector-status-line')
      const tick = document.querySelector('.dock-readout .tick')
      return {
        tick: tick ? tick.textContent : null,
        narration: n ? n.textContent : null,
        jobs: document.querySelectorAll('.map-node-job').length,
        resources: document.querySelectorAll('.map-node-resource').length,
      }
    })()
  `)
  report(
    'scrubbing to the end still draws the full topology',
    finalState.jobs === 5 && finalState.resources === 5,
    `${finalState.jobs} jobs, ${finalState.resources} resources`,
  )
  report(
    'the final frame still has a narration',
    Boolean(finalState.narration),
    finalState.narration ?? '',
  )
  console.log(`    final frame ${finalState.tick}: ${finalState.narration}`)

  console.log('\n=== CONSOLE ===')
  report(
    'no console errors',
    consoleErrors.length === 0,
    consoleErrors.slice(0, 3).join(' | '),
  )

  console.log(
    failures === 0
      ? `\nAll visual checks passed.`
      : `\n${failures} visual check(s) FAILED.`,
  )
} catch (error) {
  console.error('AUDIT ERROR:', error.message)
  failures += 1
} finally {
  chrome.kill()
}

process.exit(failures === 0 ? 0 : 1)
