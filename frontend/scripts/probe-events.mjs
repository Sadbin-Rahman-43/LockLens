/**
 * Probe the event stream.
 *
 * The event history used to be a floating panel over the canvas. It is now
 * the first tab of the docked inspector sidebar, so the three things that
 * could go wrong have changed with it:
 *
 *   1. The list must **not** cover the canvas. This is the opposite of
 *      what the probe used to assert — the old overlay was allowed to
 *      overlap the map, and the whole point of the redesign is that it no
 *      longer can.
 *   2. Opening the list must not resize the map, because the map is the
 *      point of the screen.
 *   3. Choosing an event seeks the replay to that event's tick and
 *      highlights the jobs and locks the event names.
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { requireChrome, waitForPage, RUN_HAS_JOBS } from './browser.mjs'

const CHROME = requireChrome()
const PORT = 9230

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

  const errors = []
  socket.addEventListener('message', (event) => {
    const message = JSON.parse(event.data)
    if (message.method === 'Runtime.exceptionThrown') {
      errors.push(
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

  await pageSend('Page.navigate', { url: 'http://localhost:5173' })
  await sleep(3000)

  await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Run simulation')
      if (b) b.click()
      return true
    })()
  `)
  await sleep(4000)

  /* The stream is measured against a drawn map, so wait for one. */
  await waitForPage(
    () => evaluate(RUN_HAS_JOBS),
    (ready) => ready === true,
    'the simulation to draw its jobs',
  )

  const mapBox = () =>
    evaluate(`
      (() => {
        const stage = document.querySelector('.map-stage')
        const r = stage ? stage.getBoundingClientRect() : null
        const svg = document.querySelector('.map-stage svg')
        const sr = svg ? svg.getBoundingClientRect() : null
        return {
          stage: r ? { width: Math.round(r.width), height: Math.round(r.height) } : null,
          svg: sr ? { width: Math.round(sr.width), height: Math.round(sr.height) } : null,
        }
      })()
    `)

  const tickOf = () =>
    evaluate(`
      (() => {
        const label = document.querySelector('.dock-readout .tick')
        return label ? label.textContent.trim() : null
      })()
    `)

  // 1. The stream is docked: it does not sit on the canvas.
  const dockedState = await evaluate(`
    (() => {
      const stream = document.querySelector('.event-stream')
      const tab = document.querySelector('#inspector-tab-events')
      const sidebar = document.querySelector('.console-inspector')
      return {
        hasTab: Boolean(tab),
        hasSidebar: Boolean(sidebar),
        // The overlay is gone: nothing may float over the canvas any more.
        hasOverlay: Boolean(document.querySelector('.event-overlay')),
        hasOverlayToggle: Boolean(document.querySelector('.event-overlay-toggle')),
        streamInsideSidebar: Boolean(
          stream && sidebar && sidebar.contains(stream),
        ),
      }
    })()
  `)

  const beforeOpen = await mapBox()
  const tickBefore = await tickOf()

  // Open the stream's tab.
  await evaluate(`
    (() => {
      const tab = document.querySelector('#inspector-tab-events')
      if (!tab) return false
      tab.click()
      return true
    })()
  `)
  await sleep(700)

  const afterOpen = await mapBox()
  const openState = await evaluate(`
    (() => {
      const stream = document.querySelector('.event-stream')
      const rows = [...document.querySelectorAll('.event-list li')]
      const stage = document.querySelector('.map-stage')
      let overlapsMap = null
      if (stream && stage) {
        const o = stream.getBoundingClientRect()
        const s = stage.getBoundingClientRect()
        const overlapsX = Math.min(o.right, s.right) - Math.max(o.left, s.left)
        const overlapsY = Math.min(o.bottom, s.bottom) - Math.max(o.top, s.top)
        overlapsMap = overlapsX > 0 && overlapsY > 0
      }
      return {
        rows: rows.length,
        firstRow: rows.length ? rows[0].textContent.trim() : null,
        streamPosition: stream ? getComputedStyle(stream).position : null,
        // The new assertion: the list must NOT cover the canvas.
        streamOverlapsMap: overlapsMap,
        // The docked list is in normal flow, never absolutely positioned.
        streamIsAbsolute:
          stream ? getComputedStyle(stream).position === 'absolute' : null,
        groups: document.querySelectorAll('.event-stream-group').length,
        titles: [...document.querySelectorAll('.event-stream-title')].map(
          (el) => el.textContent.trim(),
        ),
      }
    })()
  `)

  // 3. Choose an event and see whether the tick moves and the nodes light up.
  const highlightedBefore = await evaluate(
    `document.querySelectorAll('.map-node-highlighted').length`,
  )

  /*
   * Switch to the whole-run scope and pick an event on a different tick, so
   * the seek has somewhere to go and the highlight cannot be confused with
   * the state that was already on screen.
   */
  await evaluate(`
    (() => {
      const scope = [...document.querySelectorAll('.segmented .seg')]
        .find(b => b.textContent.trim() === 'Run')
      if (scope) { scope.click(); return true }
      return false
    })()
  `)
  await sleep(500)

  const runScope = await evaluate(`
    (() => {
      const groups = [...document.querySelectorAll('.event-stream-group')]
      return {
        groups: groups.length,
        ticks: groups.map(g => g.querySelector('.event-stream-chip')?.textContent?.trim() ?? null),
      }
    })()
  `)

  /*
   * Pick the event that names parties — the block at the detection tick —
   * so the highlight can be seen working. A compute step names nobody and
   * correctly marks nothing.
   */
  await evaluate(`
    (() => {
      const groups = [...document.querySelectorAll('.event-stream-group')]
      const group = groups.find(g => (g.querySelector('.event-stream-chip')?.textContent ?? '') === 'T19')
        ?? groups[groups.length - 1]
      if (!group) return false
      const row = group.querySelector('.event-row')
      if (!row) return false
      row.click()
      return true
    })()
  `)
  await sleep(900)

  const afterSelect = await evaluate(`
    (() => {
      const highlighted = [...document.querySelectorAll('.map-node-highlighted')].map(n =>
        n.querySelector('.map-node-name')?.textContent ?? n.getAttribute('aria-label')
      )
      const rows = [...document.querySelectorAll('.event-list li')]
      const selected = document.querySelector('.event-row-selected')
      // The full class of every node, so a near-miss is visible.
      const nodeClasses = [...document.querySelectorAll('.map-node')].map(n => ({
        label: n.getAttribute('aria-label'),
        cls: n.getAttribute('class'),
      }))
      return {
        highlighted,
        highlightedCount: highlighted.length,
        selectedRow: selected ? selected.textContent.trim() : null,
        selectedPressed: selected ? selected.getAttribute('aria-pressed') : null,
        nodeClasses,
        rowCount: rows.length,
        rowButtons: document.querySelectorAll('.event-list .event-row').length,
      }
    })()
  `)

  const tickAfter = await tickOf()

  console.log(
    JSON.stringify(
      {
        dockedState,
        openState,
        beforeOpen,
        afterOpen,
        mapResized: JSON.stringify(beforeOpen) !== JSON.stringify(afterOpen),
        tickBefore,
        tickAfter,
        tickChanged: tickBefore !== tickAfter,
        runScope,
        highlightedBefore,
        afterSelect,
        errors,
      },
      null,
      2,
    ),
  )
} catch (error) {
  console.error('PROBE ERROR:', error.message)
} finally {
  chrome.kill()
}
