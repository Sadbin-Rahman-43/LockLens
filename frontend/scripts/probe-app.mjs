/**
 * Probe: the app end to end.
 *
 * Runs a policy, watches the transport play the run back, and checks the
 * wait-for graph fits its panel.
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { requireChrome } from './browser.mjs'

const CHROME = requireChrome()
const PORT = 9243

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
    width: 1366,
    height: 768,
    deviceScaleFactor: 1,
    mobile: false,
  })

  await pageSend('Page.navigate', { url: 'http://localhost:5173' })
  await sleep(3000)

  // The page loaded and found its workload.
  console.log('=== THE PAGE ===')
  console.log(
    JSON.stringify(
      await evaluate(`
      (() => ({
        title: document.title,
        workload: document.querySelector('select[aria-label="Saved workload"]')?.selectedOptions?.[0]?.textContent ?? null,
        runButton: [...document.querySelectorAll('button')].some(b => b.textContent.trim() === 'Run simulation'),
        tabs: [...document.querySelectorAll('.console-tab')].map(t => t.textContent.trim()),
      }))()
    `),
      null,
      2,
    ),
  )

  // Run the simulation and watch the transport play it back.
  console.log('=== THE RUN ===')
  console.log(
    JSON.stringify(
      await evaluate(`
      (async () => {
        const tick = () => document.querySelector('.dock-readout .tick')?.textContent ?? null;
        const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Run simulation');
        if (!b) return { error: 'no run button' };
        b.click();
        const seen = [];
        let last = null;
        for (let i = 0; i < 40; i += 1) {
          await new Promise(r => setTimeout(r, 250));
          const now = tick();
          if (now !== last) seen.push(now);
          last = now;
        }
        return {
          ticks: seen,
          startedAtOne: seen[0] === 'T01',
          phase: document.querySelector('.status-banner-chip')?.textContent ?? null,
          headline: document.querySelector('.status-banner-headline')?.textContent ?? null,
        };
      })()
    `),
      null,
      2,
    ),
  )

  // The wait-for graph, and whether it fits its panel.
  console.log('=== THE WAIT-FOR GRAPH ===')
  console.log(
    JSON.stringify(
      await evaluate(`
      (async () => {
        const tab = [...document.querySelectorAll('.console-tab')].find(t => /graph/i.test(t.textContent));
        if (tab) tab.click();
        await new Promise(r => setTimeout(r, 1500));
        const svg = document.querySelector('.wait-graph');
        if (!svg) return { error: 'no wait-for graph' };
        const view = svg.closest('.graph-view');
        const viewRect = view.getBoundingClientRect();
        const svgRect = svg.getBoundingClientRect();

        const nodes = [...svg.querySelectorAll('.wg-node')].map(g => {
          const c = g.querySelector('circle');
          return {
            cx: c ? Number(c.getAttribute('cx')) : null,
            cy: c ? Number(c.getAttribute('cy')) : null,
            r: c ? Number(c.getAttribute('r')) : null,
          };
        });
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
        for (const n of nodes) {
          minX = Math.min(minX, n.cx - n.r); maxX = Math.max(maxX, n.cx + n.r);
          minY = Math.min(minY, n.cy - n.r); maxY = Math.max(maxY, n.cy + n.r);
        }
        const vb = (svg.getAttribute('viewBox') || '0 0 0 0').split(/[\\s,]+/).map(Number);

        return {
          panel: { width: Math.round(viewRect.width), height: Math.round(viewRect.height) },
          svgOnScreen: { width: Math.round(svgRect.width), height: Math.round(svgRect.height) },
          viewBox: vb,
          nodeCount: nodes.length,
          nodeExtent: { minX: Math.round(minX), maxX: Math.round(maxX), minY: Math.round(minY), maxY: Math.round(maxY) },
          ringSpread: Math.round(maxX - minX),
          overflows: {
            left: minX < vb[0], top: minY < vb[1],
            right: maxX > vb[0] + vb[2], bottom: maxY > vb[1] + vb[3],
          },
        };
      })()
    `),
      null,
      2,
    ),
  )

  if (errors.length) console.log('\nERRORS:\n' + errors.join('\n'))
  else console.log('\nNo console errors.')
} catch (error) {
  console.error('PROBE ERROR:', error.message)
} finally {
  chrome.kill()
}
