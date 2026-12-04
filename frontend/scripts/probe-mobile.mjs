/**
 * Measure the map field at a narrow viewport.
 *
 * The topology is drawn in fixed user units and scaled to fit the field, so
 * on a phone the question is how far it has to be shrunk and whether the
 * text on the pills is still readable at that scale.
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { requireChrome, waitForPage, RUN_HAS_JOBS } from './browser.mjs'

const CHROME = requireChrome()
const PORT = 9232
const WIDTH = Number(process.argv[2] ?? 390)
const HEIGHT = Number(process.argv[3] ?? 844)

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

  await pageSend('Emulation.setDeviceMetricsOverride', {
    width: WIDTH,
    height: HEIGHT,
    deviceScaleFactor: 1,
    mobile: WIDTH < 900,
  })

  await pageSend('Page.navigate', { url: 'http://localhost:5173' })
  await sleep(3200)

  await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Run simulation')
      if (b) b.click()
      return true
    })()
  `)
  await sleep(4500)

  /* The field is measured against a drawn map, so wait for one. */
  await waitForPage(
    () => evaluate(RUN_HAS_JOBS),
    (ready) => ready === true,
    'the simulation to draw its jobs',
  )

  const probe = await evaluate(`
    (() => {
      const stage = document.querySelector('.map-stage')
      const sr = stage ? stage.getBoundingClientRect() : null
      const field = document.querySelector('.map-field')
      const transform = field ? field.getAttribute('transform') : null
      const scale = transform ? Number(transform.match(/scale\\(([\\d.]+)\\)/)?.[1] ?? 0) : 0

      // The rendered size of a label, so readability can be judged.
      const label = document.querySelector('.map-node-name')
      const lr = label ? label.getBoundingClientRect() : null

      const toggle = document.querySelector('.event-overlay-toggle')
      const tr = toggle ? toggle.getBoundingClientRect() : null
      const field2 = document.querySelector('.map-field-wrap')
      const fr = field2 ? field2.getBoundingClientRect() : null

      // The drawn extent of the graph, in screen pixels.
      const ring = document.querySelector('.map-ring')
      const rr = ring ? ring.getBoundingClientRect() : null

      // The label pills, measured from the page rather than guessed.
      const pills = [...document.querySelectorAll('.map-node-pill-bg')].map(rect => {
        const r = rect.getBoundingClientRect()
        const owner = rect.closest('.map-node')
        const text = owner ? owner.querySelector('.map-node-name') : null
        return {
          text: text ? text.textContent : null,
          left: Math.round(r.left),
          right: Math.round(r.right),
          top: Math.round(r.top),
          bottom: Math.round(r.bottom),
        }
      })

      const pillOverlaps = []
      for (let i = 0; i < pills.length; i += 1) {
        for (let j = i + 1; j < pills.length; j += 1) {
          const a = pills[i]
          const b = pills[j]
          const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left)
          const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
          if (dx > 0 && dy > 0) {
            pillOverlaps.push({
              a: a.text,
              b: b.text,
              overlapX: Math.round(dx),
              overlapY: Math.round(dy),
            })
          }
        }
      }

      return {
        viewport: [window.innerWidth, window.innerHeight],
        stage: sr ? [Math.round(sr.width), Math.round(sr.height)] : null,
        scale: Math.round(scale * 1000) / 1000,
        ringWidth: rr ? Math.round(rr.width) : null,
        ringHeight: rr ? Math.round(rr.height) : null,
        labelHeight: lr ? Math.round(lr.height) : null,
        pillOverlaps,
        // Where the events pill sits, so it can be checked against the nodes.
        eventsPill: tr && fr
          ? {
              left: Math.round(tr.left - fr.left),
              top: Math.round(tr.top - fr.top),
              right: Math.round(tr.right - fr.left),
              bottom: Math.round(tr.bottom - fr.top),
            }
          : null,
        docScrollWidth: document.documentElement.scrollWidth,
        horizontalOverflow: document.documentElement.scrollWidth - window.innerWidth,
        nodes: [...document.querySelectorAll('.map-node')].map(n => {
          const r = n.getBoundingClientRect()
          return {
            pill: n.querySelector('.map-node-name')?.textContent ?? null,
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
          }
        }),
      }
    })()
  `)

  // Whether the events pill lands on top of a node.
  const collisions = []
  if (probe.eventsPill) {
    const p = probe.eventsPill
    for (const node of probe.nodes) {
      const dx = Math.min(p.right, node.x + 30) - Math.max(p.left, node.x - 30)
      const dy = Math.min(p.bottom, node.y + 30) - Math.max(p.top, node.y - 30)
      if (dx > 0 && dy > 0) collisions.push(node.pill)
    }
  }

  console.log(
    JSON.stringify(
      { ...probe, eventsPillOverNodes: collisions },
      null,
      2,
    ),
  )
} catch (error) {
  console.error('PROBE ERROR:', error.message)
} finally {
  chrome.kill()
}
