/**
 * Screenshot capture for visual review.
 *
 * Drives the real application in headless Chrome through the DevTools
 * protocol, so the captures show the same DOM the browser renders rather
 * than a reimplementation. SMIL and CSS animations are frozen so the
 * captures are deterministic.
 *
 * Run with: node scripts/shoot.mjs [outputDir]
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { requireChrome, waitForPage, RUN_HAS_JOBS } from './browser.mjs'

const CHROME = requireChrome()
const PORT = 9227
// Default into the artifacts home so captures never clutter the project root.
// Anchored to this script's location so it works from any working directory.
const DEFAULT_OUT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'artifacts', 'screenshots', 'shots')
const OUT = path.resolve(process.argv[2] ?? DEFAULT_OUT)

const VIEWPORTS = [
  { name: 'laptop-1366', width: 1366, height: 768 },
  { name: 'desktop-1920', width: 1920, height: 1080 },
  { name: 'desktop-1680', width: 1680, height: 1150 },
  { name: 'desktop-1240', width: 1240, height: 1000 },
  { name: 'tablet-1024', width: 1024, height: 1000 },
  { name: 'tablet-820', width: 820, height: 1100 },
  { name: 'mobile-430', width: 430, height: 1200 },
  { name: 'mobile-390', width: 390, height: 1200 },
]

let failures = 0
const consoleErrors = []
const networkErrors = []

async function main() {
  await mkdir(OUT, { recursive: true })

  const chrome = spawn(CHROME, [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    '--no-first-run',
    '--disable-gpu',
    '--hide-scrollbars',
    '--force-device-scale-factor=1',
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
    if (!version) throw new Error('Chrome did not expose a debugging endpoint')

    const socket = new WebSocket(version.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve)
      socket.addEventListener('error', reject)
    })

    let nextId = 0
    const pending = new Map()
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
        consoleErrors.push(
          (message.params.args ?? [])
            .map((a) => a.value ?? a.description ?? '')
            .join(' '),
        )
      }
      if (message.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(
          message.params.exceptionDetails?.exception?.description ??
            message.params.exceptionDetails?.text ??
            'exception',
        )
      }
      if (message.method === 'Network.loadingFailed') {
        networkErrors.push(
          `${message.params.type} ${message.params.errorText} ${message.params.requestId}`,
        )
      }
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

    await pageSend('Page.enable')
    await pageSend('Runtime.enable')
    await pageSend('Network.enable')

    const evaluate = async (expression) => {
      const result = await pageSend('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      })
      if (result.exceptionDetails) {
        throw new Error(
          result.exceptionDetails.exception?.description ??
            result.exceptionDetails.text,
        )
      }
      return result.result.value
    }

    const freeze = () =>
      evaluate(`
        (() => {
          document.getAnimations().forEach((a) => {
            try { a.pause() } catch (e) { /* ignore */ }
          })
          const style = document.createElement('style')
          style.textContent = '*, *::before, *::after { animation-play-state: paused !important; transition: none !important; }'
          document.head.appendChild(style)
          return true
        })()
      `)

    const shoot = async (name, fullPage = true) => {
      const result = await pageSend('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: fullPage,
        optimizeForSpeed: false,
      })
      const file = path.join(OUT, `${name}.png`)
      await writeFile(file, Buffer.from(result.data, 'base64'))
      console.log(`  wrote ${file}`)
    }

    const setViewport = async (width, height) => {
      await pageSend('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        deviceScaleFactor: 1,
        mobile: width < 768,
      })
      await sleep(400)
    }

    // --- Boot ---------------------------------------------------------
    await setViewport(1680, 1150)
    await pageSend('Page.navigate', { url: 'http://localhost:5173' })
    await sleep(3000)

    console.log('capturing: initial state')
    await freeze()
    await shoot('01-initial')

    // --- Run under the unrestricted policy -----------------------------
    await evaluate(`
      (() => {
        const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Run simulation')
        if (b) b.click()
        return true
      })()
    `)
    await sleep(4000)

    /* The captures are only worth taking once the map has drawn. */
    await waitForPage(
      () => evaluate(RUN_HAS_JOBS),
      (ready) => ready === true,
      'the simulation to draw its jobs',
    )
    await freeze()
    console.log('capturing: unrestricted run')
    await shoot('02-unrestricted')

    // --- Wait-for graph ------------------------------------------------
    await evaluate(`
      (() => {
        const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Wait-for graph')
        if (b) b.click()
        return true
      })()
    `)
    await sleep(1200)
    await freeze()
    console.log('capturing: wait-for graph')
    await shoot('03-wait-for-graph')

    // --- Comparison ----------------------------------------------------
    /*
     * The comparison lives behind the Compare tab of the inspector, so
     * it is opened from there rather than from a button on the page.
     */
    await evaluate(`
      (() => {
        const tab = [...document.querySelectorAll('.inspector-tab')].find(t =>
          t.textContent.trim() === 'Compare')
        if (tab) { tab.click(); return true }
        return false
      })()
    `)
    await sleep(4000)
    await freeze()
    console.log('capturing: policy comparison')
    await shoot('04-comparison')

    // --- Responsive sweeps ---------------------------------------------
    // The service map is the main view, so the sweep shows that rather
    // than the wait-for graph.
    await evaluate(`
      (() => {
        const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Topology')
        if (b) b.click()
        return true
      })()
    `)
    await sleep(600)
    for (const viewport of VIEWPORTS) {
      await setViewport(viewport.width, viewport.height)
      await sleep(700)
      await freeze()
      console.log(`capturing: ${viewport.name}`)
      await shoot(`05-${viewport.name}`)
    }

    // --- The other three policies --------------------------------------
    for (const policy of ['prevention', 'preemption', 'detect_recover']) {
      await setViewport(1680, 1150)
      await evaluate(`
        (() => {
          /*
           * The policy is a dropdown in the top nav bar now, so it is set
           * through the select rather than by clicking a chip.
           */
          const select = document.querySelector('select[data-policy]')
          if (!select) return false
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLSelectElement.prototype, 'value').set
          setter.call(select, '${policy}')
          select.dispatchEvent(new Event('change', { bubbles: true }))
          return true
        })()
      `)
      await sleep(600)
      await evaluate(`
        (() => {
          const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Run simulation')
          if (b) b.click()
          return true
        })()
      `)
      await sleep(4000)
      await freeze()
      console.log(`capturing: ${policy}`)
      await shoot(`06-${policy}`)
    }

    /*
     * --- The event overlay, open and pointed at an event ---------------
     *
     * The overlay floats over the map, so it is captured open with an
     * event chosen: the map should show what the event was about, and the
     * map underneath should not have moved.
     */
    await setViewport(1680, 1150)
    await evaluate(`
      (() => {
        const select = document.querySelector('select[data-policy]')
        if (!select) return false
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLSelectElement.prototype, 'value').set
        setter.call(select, 'unrestricted')
        select.dispatchEvent(new Event('change', { bubbles: true }))
        return true
      })()
    `)
    await sleep(600)
    await evaluate(`
      (() => {
        const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Run simulation')
        if (b) b.click()
        return true
      })()
    `)
    await sleep(4000)
    await evaluate(`
      (() => {
        const tab = document.querySelector('#inspector-tab-events')
        if (tab) tab.click()
        return true
      })()
    `)
    await sleep(700)
    await evaluate(`
      (() => {
        const scope = [...document.querySelectorAll('.segmented .seg')]
          .find(b => b.textContent.trim() === 'Run')
        if (scope) scope.click()
        return true
      })()
    `)
    await sleep(600)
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
    await freeze()
    console.log('capturing: the event stream')
    await shoot('07-event-stream')

    console.log(`\nconsole errors: ${consoleErrors.length}`)
    for (const error of consoleErrors.slice(0, 8)) console.log(`  ! ${error}`)
    console.log(`network failures: ${networkErrors.length}`)
    for (const error of networkErrors.slice(0, 8)) console.log(`  ! ${error}`)

    if (consoleErrors.length > 0 || networkErrors.length > 0) failures += 1
  } catch (error) {
    console.error('CAPTURE ERROR:', error.message)
    failures += 1
  } finally {
    chrome.kill()
  }

  process.exit(failures === 0 ? 0 : 1)
}

main()
