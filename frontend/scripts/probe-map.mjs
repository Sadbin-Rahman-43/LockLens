/**
 * Probe the service map.
 *
 * Reports what the map actually drew, so a blank canvas can be diagnosed
 * rather than guessed at.
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { requireChrome, waitForPage, RUN_HAS_JOBS } from './browser.mjs'

const CHROME = requireChrome()
const PORT = 9229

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

  /* The map is measured against a drawn run, so wait for one. */
  await waitForPage(
    () => evaluate(RUN_HAS_JOBS),
    (ready) => ready === true,
    'the simulation to draw its jobs',
  )

  // Scrub to the tick where the cycle is visible, which is the frame the
  // viewer is meant to land on.
  await evaluate(`
    (() => {
      const slider = document.querySelector('.dock-scrubber')
      if (!slider) return false
      const max = Number(slider.max)
      const setter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype, 'value').set
      setter.call(slider, String(Math.max(1, Math.floor(max * 0.9))))
      slider.dispatchEvent(new Event('input', { bubbles: true }))
      slider.dispatchEvent(new Event('change', { bubbles: true }))
      return true
    })()
  `)
  await sleep(900)

  const probe = await evaluate(`
    (() => {
      const stage = document.querySelector('.map-stage')
      const sr = stage ? stage.getBoundingClientRect() : null

      // Every node with its pill text and screen position.
      const nodes = [...document.querySelectorAll('.map-node')].map(n => {
        const r = n.getBoundingClientRect()
        const pill = n.querySelector('.map-node-name')
        const card = n.querySelector('.map-node-card')
        const icon = n.querySelector('.map-node-icon')
        const badge = n.querySelector('.map-node-status')
        const statusText = n.querySelector('.map-node-status-text')
        return {
          cls: n.getAttribute('class'),
          pill: pill ? pill.textContent : null,
          icon: icon ? icon.textContent : null,
          status: statusText ? statusText.textContent : null,
          hasBadge: Boolean(badge),
          x: Math.round(r.left - (sr ? sr.left : 0) + r.width / 2),
          y: Math.round(r.top - (sr ? sr.top : 0) + r.height / 2),
          // The card's half-width, used for the overlap checks below.
          r: card ? Math.round(Number(card.getAttribute('width')) / 2) : null,
        }
      })

      // Every edge with its endpoints.
      const edges = [...document.querySelectorAll('.map-edge')].map(e => {
        const l = e.querySelector('line')
        return {
          cls: e.getAttribute('class'),
          x1: l ? Math.round(Number(l.getAttribute('x1'))) : null,
          y1: l ? Math.round(Number(l.getAttribute('y1'))) : null,
          x2: l ? Math.round(Number(l.getAttribute('x2'))) : null,
          y2: l ? Math.round(Number(l.getAttribute('y2'))) : null,
        }
      })

      // The raw edge group count, in case the class is not what we think.
      const rawEdgeGroups = document.querySelectorAll('.map-edges > g').length
      const tickLabel = document.querySelector('.canvas-tick')?.textContent ?? null

      const ledger = [...document.querySelectorAll('.event-list li')].map(tr =>
        [...tr.querySelectorAll('span')].map(td => td.textContent.trim())
      )

      // Which nodes and edges the component actually produced.
      const nodeIds = [...document.querySelectorAll('.map-node')].map(n =>
        n.getAttribute('aria-label')
      )

      /*
       * The real test of the layout is whether the cards overlap.
       *
       * The card rectangles are measured from the page, not guessed from
       * the node positions, because a card is wider than the node it
       * names and two nodes can be far apart while their cards touch.
       */
      const pills = [...document.querySelectorAll('.map-node-card')].map(rect => {
        const r = rect.getBoundingClientRect()
        const owner = rect.closest('.map-node')
        const text = owner ? owner.querySelector('.map-node-name') : null
        return {
          text: text ? text.textContent : null,
          left: Math.round(r.left - (sr ? sr.left : 0)),
          right: Math.round(r.right - (sr ? sr.left : 0)),
          top: Math.round(r.top - (sr ? sr.top : 0)),
          bottom: Math.round(r.bottom - (sr ? sr.top : 0)),
        }
      })

      const overlaps = []
      for (let i = 0; i < pills.length; i += 1) {
        for (let j = i + 1; j < pills.length; j += 1) {
          const a = pills[i]
          const b = pills[j]
          const dx = Math.min(a.right, b.right) - Math.max(a.left, b.left)
          const dy = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)
          if (dx > 0 && dy > 0) {
            overlaps.push({
              a: a.text,
              b: b.text,
              overlapX: Math.round(dx),
              overlapY: Math.round(dy),
            })
          }
        }
      }

      // A pill sitting on top of a node it does not belong to.
      const pillOverNode = []
      for (const pill of pills) {
        for (const node of nodes) {
          if (node.pill === pill.text) continue
          const dx = Math.min(pill.right, node.x + node.r) - Math.max(pill.left, node.x - node.r)
          const dy = Math.min(pill.bottom, node.y + node.r) - Math.max(pill.top, node.y - node.r)
          if (dx > 0 && dy > 0) {
            pillOverNode.push({ pill: pill.text, node: node.pill })
          }
        }
      }

      const stageSize = sr ? { width: Math.round(sr.width), height: Math.round(sr.height) } : null
      const stageSvg = document.querySelector('.map-stage svg')
      const svgSize = stageSvg
        ? { width: Math.round(stageSvg.getBoundingClientRect().width), height: Math.round(stageSvg.getBoundingClientRect().height) }
        : null

      // The field transform, so the model and the rendering can be compared.
      const field = document.querySelector('.map-field')
      const fieldTransform = field ? field.getAttribute('transform') : null

      // The transform each node carries, which is the model's position.
      const nodeTransforms = [...document.querySelectorAll('.map-node')].map(n => ({
        pill: n.querySelector('.map-node-name')?.textContent ?? null,
        transform: n.getAttribute('transform'),
        width: n.querySelector('.map-node-card')?.getAttribute('width') ?? null,
        height: n.querySelector('.map-node-card')?.getAttribute('height') ?? null,
      }))

      return {
        nodes,
        edges,
        ledger,
        nodeIds,
        rawEdgeGroups,
        tickLabel,
        stageSize,
        svgSize,
        fieldTransform,
        nodeTransforms,
        pillOverlaps: overlaps,
        pillsOverNodes: pillOverNode,
      }
    })()
  `)

  console.log(JSON.stringify(probe, null, 2))
  if (errors.length) console.log('\nERRORS:\n' + errors.join('\n'))
} catch (error) {
  console.error('PROBE ERROR:', error.message)
} finally {
  chrome.kill()
}
