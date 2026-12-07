/**
 * Headless layout audit.
 *
 * Drives the running dev server with headless Chrome over the DevTools
 * protocol, measures the rendered DOM at each required breakpoint, and
 * reports horizontal overflow, clipped text, and elements that stick out
 * past the viewport edge.
 *
 * Run with: node scripts/layout-audit.mjs
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { requireChrome, waitForPage, RUN_HAS_JOBS } from './browser.mjs'

const CHROME = requireChrome()
const APP = 'http://localhost:5173'
const PORT = 9222

const WIDTHS = [1680, 1240, 1024, 820, 430, 390]

let failures = 0

function report(label, ok, detail = '') {
  if (!ok) failures += 1
  console.log(`    ${ok ? 'ok  ' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`)
}

const chrome = spawn(CHROME, [
  '--headless=new',
  `--remote-debugging-port=${PORT}`,
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
  '--hide-scrollbars',
  'about:blank',
])

try {
  let version = null
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json/version`)
      version = await response.json()
      break
    } catch {
      await sleep(250)
    }
  }
  if (!version) throw new Error('Chrome DevTools endpoint did not come up')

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

  function send(method, params = {}, sessionId) {
    const id = ++nextId
    socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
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

  async function evaluate(expression) {
    const result = await pageSend('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (result.exceptionDetails) {
      throw new Error(
        `evaluate failed: ${result.exceptionDetails.text} ${
          result.exceptionDetails.exception?.description ?? ''
        }`,
      )
    }
    return result.result.value
  }

  await pageSend('Page.enable')
  await pageSend('Runtime.enable')
  await pageSend('Log.enable')

  const consoleErrors = []
  await pageSend('Log.enable')

  async function load(url) {
    await pageSend('Page.navigate', { url })
    for (let attempt = 0; attempt < 60; attempt += 1) {
      const ready = await evaluate(`document.querySelector('.console') !== null`)
      if (ready) break
      await sleep(150)
    }
    await sleep(500)
  }

  async function resize(width) {
    await pageSend('Emulation.setDeviceMetricsOverride', {
      width,
      height: 900,
      deviceScaleFactor: 1,
      mobile: width < 768,
    })
    await sleep(300)
  }

  async function measure(label) {
    const metrics = await evaluate(`
      (() => {
        const de = document.documentElement
        const overflow = de.scrollWidth - de.clientWidth

        const offenders = []
        for (const el of document.querySelectorAll('body *')) {
          const style = getComputedStyle(el)
          if (style.display === 'none' || style.visibility === 'hidden') continue
          const rect = el.getBoundingClientRect()
          if (rect.width === 0 || rect.height === 0) continue
          /*
           * The map is a canvas the viewer can pan and zoom, so its
           * contents are allowed to reach past the edge of the page.
           * Only the frame around it has to fit.
           */
          if (el.closest('.map-stage')) continue
          /*
           * A table inside a horizontally scrolling box is allowed to be
           * wider than the box: the box is what scrolls, so the content
           * past the edge is reachable rather than lost. The frame that
           * scrolls still has to fit, and that is checked separately.
           */
          if (el.closest('.comparison-table')) continue
          if (rect.right > de.clientWidth + 1) {
            offenders.push({
              tag: el.tagName.toLowerCase(),
              cls: (el.getAttribute('class') || '').split(' ')[0],
              right: Math.round(rect.right),
            })
          }
        }

        const clipped = []
        for (const el of document.querySelectorAll('body *')) {
          if (el.children.length > 0) continue
          const text = (el.textContent || '').trim()
          if (!text) continue
          const style = getComputedStyle(el)
          if (style.overflow === 'hidden' || style.overflowX === 'hidden') {
            if (el.scrollWidth > el.clientWidth + 1) {
              clipped.push({
                cls: (el.getAttribute('class') || '').split(' ')[0],
                text: text.slice(0, 40),
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
              })
            }
          }
        }

        /*
         * The overlays on the canvas.
         *
         * Nothing is allowed to cover the picture except the zoom pill,
         * which sits in the corner of the field where there is nothing to
         * cover. This is the check that the event list is docked rather
         * than floating: a floating list would show up here as an
         * element sitting on top of the stage.
         *
         * Only elements that are *not* ancestors of the stage are
         * considered. The shell, the canvas column and the field wrapper
         * all contain the stage, so they enclose it rather than cover it,
         * and counting them would report every layout as broken.
         */
        const stage = document.querySelector('.map-stage')
        const overlaps = []
        if (stage) {
          const stageRect = stage.getBoundingClientRect()
          for (const el of document.querySelectorAll('body *')) {
            if (stage.contains(el)) continue
            if (el.closest('.map-controls')) continue
            if (el.closest('.map-stage')) continue
            /*
             * An ancestor of the stage encloses it rather than covering
             * it, so it is not an overlay.
             */
            if (el.contains(stage)) continue
            const style = getComputedStyle(el)
            if (style.display === 'none' || style.visibility === 'hidden') continue
            /*
             * An element that is merely a container for other content
             * whose own children are laid out inside it is not an overlay
             * either — the check is about a *leaf* floating over the
             * picture.
             */
            const rect = el.getBoundingClientRect()
            if (rect.width === 0 || rect.height === 0) continue
            const overlapsStage =
              rect.left < stageRect.right - 1 &&
              rect.right > stageRect.left + 1 &&
              rect.top < stageRect.bottom - 1 &&
              rect.bottom > stageRect.top + 1
            if (overlapsStage) {
              overlaps.push({
                tag: el.tagName.toLowerCase(),
                cls: (el.getAttribute('class') || '').split(' ')[0],
                text: (el.textContent || '').trim().slice(0, 30),
              })
            }
          }
        }

        /*
         * The width of the inspector.
         *
         * It is resizable, but only within its range. A sidebar outside
         * that range would either crowd the map or clip the counters.
         */
        const inspector = document.querySelector('.console-inspector')
        const inspectorWidth = inspector
          ? Math.round(inspector.getBoundingClientRect().width)
          : null

        return {
          clientWidth: de.clientWidth,
          scrollWidth: de.scrollWidth,
          overflow,
          offenders: offenders.slice(0, 8),
          clipped: clipped.slice(0, 8),
          overlaps: overlaps.slice(0, 8),
          inspectorWidth,
        }
      })()
    `)
    console.log(
      `    viewport ${metrics.clientWidth}px, scrollWidth ${metrics.scrollWidth}px`,
    )
    report(
      `${label}: no horizontal overflow`,
      metrics.overflow <= 0,
      `overflow ${metrics.overflow}px`,
    )
    if (metrics.offenders.length > 0) {
      report(
        `${label}: nothing sticks out past the right edge`,
        false,
        metrics.offenders
          .map((o) => `${o.tag}.${o.cls}@${o.right}`)
          .join(', '),
      )
    } else {
      report(`${label}: nothing sticks out past the right edge`, true)
    }
    if (metrics.clipped.length > 0) {
      report(
        `${label}: no clipped text`,
        false,
        metrics.clipped
          .map((c) => `${c.cls} "${c.text}" ${c.scrollWidth}>${c.clientWidth}`)
          .join('; '),
      )
    } else {
      report(`${label}: no clipped text`, true)
    }
    if (metrics.overlaps.length > 0) {
      report(
        `${label}: nothing covers the canvas`,
        false,
        metrics.overlaps.map((o) => `${o.tag}.${o.cls}`).join(', '),
      )
    } else {
      report(`${label}: nothing covers the canvas`, true)
    }
    if (metrics.inspectorWidth !== null && metrics.inspectorWidth > 0) {
      report(
        `${label}: the inspector is between 340 and 380 pixels wide`,
        metrics.inspectorWidth >= 340 && metrics.inspectorWidth <= 380,
        `${metrics.inspectorWidth}px`,
      )
    }
    return metrics
  }

  await load(APP)

  console.log('\n=== EMPTY STATE ===')
  for (const width of WIDTHS) {
    console.log(`  ${width}px`)
    await resize(width)
    await measure(`empty @ ${width}px`)
  }

  // Drive a run through the app's own code path by clicking the button.
  console.log('\n=== RUNNING STATE (unrestricted) ===')
  await resize(1680)
  await evaluate(`
    (() => {
      const buttons = [...document.querySelectorAll('button')]
      const run = buttons.find((b) => b.textContent.trim() === 'Run simulation')
      if (run) { run.click(); return true }
      return false
    })()
  `)
  await sleep(2500)

  /*
   * Wait for the run to draw before measuring the layout.
   *
   * The audit below measures the map at several widths, and a map that
   * has not drawn yet measures as empty. Waiting for the jobs to appear
   * keeps a slow or cold start from being reported as a layout fault.
   */
  await waitForPage(
    () => evaluate(RUN_HAS_JOBS),
    (ready) => ready === true,
    'the simulation to draw its jobs',
  )

  const ran = await evaluate(
    `document.querySelectorAll('.map-node-job').length`,
  )
  report('the topology drew job nodes after a run', ran > 0, `${ran} nodes`)

  for (const width of WIDTHS) {
    console.log(`  ${width}px`)
    await resize(width)
    await measure(`run @ ${width}px`)
  }

  // The comparison table and cards.
  //
  // The comparison lives behind a tab in the inspector, so it is opened
  // from there rather than from a button on the page.
  console.log('\n=== COMPARISON STATE ===')
  await resize(1680)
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
      const buttons = [...document.querySelectorAll('button')]
      const cmp = buttons.find((b) => b.textContent.trim() === 'Compare all policies')
      if (cmp) { cmp.click(); return true }
      return false
    })()
  `)
  await sleep(5000)

  const compared = await evaluate(
    `document.querySelectorAll('.comparison-card').length`,
  )
  report('the comparison produced four cards', compared === 4, `${compared}`)

  for (const width of WIDTHS) {
    console.log(`  ${width}px`)
    await resize(width)
    await measure(`comparison @ ${width}px`)
  }

  // The wait-for graph view.
  console.log('\n=== WAIT-FOR GRAPH VIEW ===')
  await resize(1680)
  await evaluate(`
    (() => {
      const tabs = [...document.querySelectorAll('.console-tab')]
      const tab = tabs.find((t) => t.textContent.includes('Wait-for'))
      if (tab) { tab.click(); return true }
      return false
    })()
  `)
  await sleep(800)

  const graphNodes = await evaluate(
    `document.querySelectorAll('.wg-node').length`,
  )
  report('the wait-for graph drew nodes', graphNodes > 0, `${graphNodes} nodes`)

  for (const width of WIDTHS) {
    console.log(`  ${width}px`)
    await resize(width)
    await measure(`graph @ ${width}px`)
  }

  console.log('\n=== CONSOLE ===')
  const banner = await evaluate(`
    (() => {
      const el = document.querySelector('.console-error')
      return el ? el.textContent : null
    })()
  `)
  report('no error banner', banner === null, banner ?? '')

  console.log(
    failures === 0
      ? `\nAll layout checks passed.`
      : `\n${failures} layout check(s) FAILED.`,
  )
} catch (error) {
  console.error('AUDIT ERROR:', error.message)
  failures += 1
} finally {
  chrome.kill()
}

process.exit(failures === 0 ? 0 : 1)
