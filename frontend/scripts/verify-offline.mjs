/**
 * Offline check for the production build.
 *
 * The fonts are self-hosted, so the built app must render correctly with
 * no network at all. This serves the production bundle from disk, blocks
 * every request that is not the local origin, and confirms that the page
 * still lays out, the fonts still load, and the deadlock still draws.
 */

import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { mkdir } from 'node:fs/promises'
import puppeteer from 'puppeteer-core'
import { requireChrome } from './browser.mjs'

const CHROME = requireChrome()
const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..')
const DIST = path.join(ROOT, 'dist')
const OUT = path.join(ROOT, 'artifacts', 'screenshots', 'offline')

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
}

const server = http.createServer(async (request, response) => {
  const url = new URL(request.url, 'http://127.0.0.1')

  // API calls go to the local backend. The point of this test is that no
  // *external* host is needed; the backend is part of the app.
  if (url.pathname.startsWith('/api')) {
    try {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const body = Buffer.concat(chunks)

      const upstream = await fetch(
        `http://127.0.0.1:8000${url.pathname}${url.search}`,
        {
          method: request.method,
          headers: { 'Content-Type': 'application/json' },
          body: ['GET', 'HEAD'].includes(request.method) ? undefined : body,
        },
      )
      const buffer = Buffer.from(await upstream.arrayBuffer())
      response.writeHead(upstream.status, {
        'Content-Type': upstream.headers.get('content-type') ?? 'application/json',
      })
      response.end(buffer)
    } catch (error) {
      response.writeHead(502)
      response.end(JSON.stringify({ detail: String(error) }))
    }
    return
  }

  let filePath = path.join(DIST, decodeURIComponent(url.pathname))

  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    filePath = path.join(DIST, 'index.html')
  }

  const body = fs.readFileSync(filePath)
  response.writeHead(200, {
    'Content-Type': TYPES[path.extname(filePath)] ?? 'application/octet-stream',
  })
  response.end(body)
})

await new Promise((resolve) => server.listen(4173, '127.0.0.1', resolve))
const ORIGIN = 'http://127.0.0.1:4173/'

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--disable-gpu', '--hide-scrollbars', '--window-size=1680,1050'],
  defaultViewport: { width: 1680, height: 1050 },
})

const page = await browser.newPage()

const errors = []
const blocked = []

page.on('pageerror', (error) => errors.push(String(error)))
page.on('console', (message) => {
  if (message.type() === 'error') errors.push(message.text())
})
page.on('requestfailed', (request) => {
  blocked.push(request.url())
})

// Block anything that is not served by the local origin. This is the
// point of the test: nothing external may be needed.
await page.setRequestInterception(true)
page.on('request', (request) => {
  const target = new URL(request.url())
  if (target.hostname === '127.0.0.1' || target.hostname === 'localhost') {
    request.continue()
  } else {
    blocked.push(request.url())
    request.abort()
  }
})

await page.goto(ORIGIN, { waitUntil: 'networkidle0' })
await page.waitForSelector('select[data-policy]')
console.log(
  'loaded from disk, policy options:',
  await page.$$eval('select[data-policy] option', (n) => n.length),
)

/*
 * Run the deadlock policy and scrub to the decisive frame.
 *
 * The policy is a dropdown in the top nav bar now — the left rail is
 * gone — so it is set through the select rather than by clicking a radio
 * button.
 */
await page.evaluate(() => {
  const select = document.querySelector('select[data-policy]')
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLSelectElement.prototype,
    'value',
  ).set
  setter.call(select, 'unrestricted')
  select.dispatchEvent(new Event('change', { bubbles: true }))
})
await page.evaluate(() => {
  const button = [...document.querySelectorAll('button')].find(
    (b) => b.textContent.trim() === 'Run simulation',
  )
  if (button) button.click()
})
await page.waitForSelector('.map-field')
await page.waitForSelector('.dock-scrubber')
await new Promise((r) => setTimeout(r, 1200))

/*
 * Wait for the run to draw.
 *
 * The scrubber is on the page as soon as the run is registered, so
 * waiting for it is not waiting for the map. The cycle is only on screen
 * once the map has drawn the jobs, so that is what is waited for.
 */
await page.waitForFunction(
  () => document.querySelectorAll('.map-node-job').length > 0,
  { timeout: 20000 },
)

/*
 * Scrub to the decisive frame.
 *
 * A new run starts at tick 1, so the cycle is not on screen until the
 * timeline is moved to a frame that carries the wait edges. The scrubber
 * is read back afterwards: a selector that no longer matches would leave
 * the timeline at tick 1 and silently measure an empty map, so the check
 * that the scrub took effect is part of the audit rather than an
 * assumption.
 */
const scrubbed = await page.evaluate(() => {
  const scrub = document.querySelector('.dock-scrubber')
  if (!scrub) return { ok: false, reason: 'no scrubber found' }
  const max = Number(scrub.getAttribute('max') ?? '1')
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype,
    'value',
  ).set
  setter.call(scrub, String(max))
  scrub.dispatchEvent(new Event('input', { bubbles: true }))
  scrub.dispatchEvent(new Event('change', { bubbles: true }))
  return { ok: true, max }
})
if (!scrubbed.ok) throw new Error(`Could not scrub the timeline: ${scrubbed.reason}`)
await new Promise((r) => setTimeout(r, 900))

const scrubState = await page.evaluate(() => {
  const scrub = document.querySelector('.dock-scrubber')
  const max = Number(scrub?.getAttribute('max') ?? '1')
  return { value: Number(scrub?.value ?? 0), max }
})
console.log(
  '  scrubbed to    :',
  scrubState.value,
  'of',
  scrubState.max,
  scrubState.value === scrubState.max ? '' : '(NOT AT THE END)',
)

const result = await page.evaluate(async () => {
  await document.fonts.ready

  const headline = document.querySelector('.inspector-status-line')
  const focus = document.querySelectorAll('.map-node-job')
  const cyclic = document.querySelectorAll('.map-edge-cycle')
  /*
   * The cycle markers.
   *
   * The map used to draw a ring around the cycle. It does not any more:
   * the nodes are pill-cards now, and the cycle is marked by the cards
   * themselves turning to the cycle tone. The ring class is gone, so the
   * check reads the cards that carry the cycle tone instead.
   */
  const tags = document.querySelectorAll('.map-node-cycle')

  // The headline must be rendered in Inter, not a fallback.
  const headlineFont = headline
    ? getComputedStyle(headline).fontFamily
    : ''

  return {
    interLoaded: document.fonts.check('400 16px Inter'),
    interBold: document.fonts.check('800 16px Inter'),
    monoLoaded: document.fonts.check('400 16px "JetBrains Mono"'),
    headlineFont,
    headline: headline?.textContent?.trim() ?? '',
    focusCards: focus.length,
    cyclicEdges: cyclic.length,
    cycleTags: tags.length,
    // The card must have real dimensions, not a collapsed box.
    canvasWidth: document.querySelector('.map-field')?.getBoundingClientRect().width ?? 0,
  }
})

await mkdir(OUT, { recursive: true })
await page.screenshot({ path: path.join(OUT, 'gui-offline.png') })

console.log('\n--- offline build ---')
console.log('  inter 400      :', result.interLoaded)
console.log('  inter 800      :', result.interBold)
console.log('  mono 400       :', result.monoLoaded)
console.log('  headline font  :', result.headlineFont)
console.log('  headline       :', result.headline)
console.log('  focus cards    :', result.focusCards)
console.log('  cyclic edges   :', result.cyclicEdges)
console.log('  cycle nodes    :', result.cycleTags)
console.log('  canvas width   :', Math.round(result.canvasWidth))
console.log('  blocked reqs   :', blocked.length ? blocked : 'none (all local)')
console.log('  page errors    :', errors.length ? errors : 'none')

await browser.close()
server.close()

const ok =
  result.interLoaded &&
  result.interBold &&
  result.monoLoaded &&
  result.focusCards > 0 &&
  result.cyclicEdges > 0 &&
  result.cycleTags > 0 &&
  scrubState.value === scrubState.max &&
  blocked.length === 0 &&
  errors.length === 0

console.log('\nresult:', ok ? 'PASS' : 'FAIL')
if (!ok) process.exitCode = 1
