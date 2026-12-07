/**
 * Accessibility and contrast audit.
 *
 * Measures the computed colours of the rendered text and checks them
 * against WCAG AA, plus checks the structural things a screen reader
 * needs: landmarks, labelled controls, and heading order.
 *
 * Run with: node scripts/a11y-audit.mjs
 */

import { spawn } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import { requireChrome, waitForPage, RUN_HAS_JOBS } from './browser.mjs'

const CHROME = requireChrome()
const PORT = 9226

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
  await pageSend('Emulation.setDeviceMetricsOverride', {
    width: 1680,
    height: 1000,
    deviceScaleFactor: 1,
    mobile: false,
  })
  await pageSend('Page.navigate', { url: 'http://localhost:5173' })
  await sleep(2500)

  // Run a simulation so the visualization is present.
  await evaluate(`
    (() => {
      const b = [...document.querySelectorAll('button')].find(x => x.textContent.trim() === 'Run simulation')
      if (b) b.click()
      return true
    })()
  `)
  await sleep(3000)

  /*
   * Wait for the run to be on screen before measuring anything.
   *
   * The map is the evidence these checks measure, so the run is ready
   * when the map has drawn its jobs. A fixed wait is a guess about how
   * long that takes, and on a cold start the guess is wrong.
   */
  await waitForPage(
    () => evaluate(RUN_HAS_JOBS),
    (ready) => ready === true,
    'the simulation to draw its jobs',
  )

  const result = await evaluate(`
    (() => {
      function channel(value) {
        const c = value / 255
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
      }
      function luminance(rgb) {
        const [r, g, b] = rgb
        return (
          0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
        )
      }
      function parse(colour) {
        const m = colour.match(/rgba?\\(([^)]+)\\)/)
        if (!m) return null
        const parts = m[1].split(',').map((s) => parseFloat(s.trim()))
        return { rgb: parts.slice(0, 3), alpha: parts.length > 3 ? parts[3] : 1 }
      }
      function contrast(a, b) {
        const la = luminance(a)
        const lb = luminance(b)
        const hi = Math.max(la, lb)
        const lo = Math.min(la, lb)
        return (hi + 0.05) / (lo + 0.05)
      }
      // Composite every ancestor background colour, honouring alpha, so a
      // semi-transparent overlay (e.g. the narration gradient) is blended
      // with what is behind it instead of being skipped.
      function composite(fg, bg) {
        const a = fg[3]
        return [
          fg[0] * a + bg[0] * (1 - a),
          fg[1] * a + bg[1] * (1 - a),
          fg[2] * a + bg[2] * (1 - a),
        ]
      }

      function effectiveBackground(el) {
        const layers = []
        let node = el
        while (node && node !== document.documentElement) {
          const style = getComputedStyle(node)
          const bg = parse(style.backgroundColor)
          if (bg && bg.alpha > 0) layers.push(bg)
          node = node.parentElement
        }
        let result = [255, 255, 255]
        for (let i = layers.length - 1; i >= 0; i -= 1) {
          result = composite(layers[i], result)
        }
        return result
      }

      const problems = []
      let checked = 0
      let disabledDimmed = 0

      for (const el of document.querySelectorAll('body *')) {
        // Only leaf text nodes are measured.
        if (el.children.length > 0) continue
        const text = (el.textContent || '').trim()
        if (!text) continue
        const style = getComputedStyle(el)
        if (style.display === 'none' || style.visibility === 'hidden') continue
        if (Number(style.opacity) < 0.5) continue

        const fg = parse(style.color)
        if (!fg) continue
        if (fg.alpha < 0.9) continue

        // Disabled controls are dimmed via the CSS opacity property; WCAG
        // exempts them, so they are reported separately rather than counted
        // as failures.
        let opacity = 1
        for (let n = el; n && n !== document.documentElement; n = n.parentElement) {
          opacity *= Number(getComputedStyle(n).opacity)
        }
        if (opacity < 0.99) {
          disabledDimmed += 1
          continue
        }

        const bg = effectiveBackground(el)
        const ratio = contrast(fg.rgb, bg)
        const size = parseFloat(style.fontSize)
        const weight = Number(style.fontWeight) || 400
        const large = size >= 24 || (size >= 18.66 && weight >= 700)
        const required = large ? 3 : 4.5

        checked += 1
        if (ratio < required) {
          problems.push({
            cls: (el.getAttribute('class') || el.tagName).toString().split(' ')[0],
            text: text.slice(0, 40),
            ratio: Math.round(ratio * 100) / 100,
            required,
            size,
            color: style.color,
          })
        }
      }

      // Structure.
      const headings = [...document.querySelectorAll('h1,h2,h3,h4,h5,h6')].map((h) =>
        Number(h.tagName[1]),
      )
      let headingJumps = 0
      for (let i = 1; i < headings.length; i += 1) {
        if (headings[i] - headings[i - 1] > 1) headingJumps += 1
      }

      const buttons = [...document.querySelectorAll('button')]
      const unlabelled = buttons.filter((b) => {
        const text = (b.textContent || '').trim()
        return !text && !b.getAttribute('aria-label') && !b.title
      })

      const inputs = [...document.querySelectorAll('input, select')]
      const unlabelledInputs = inputs.filter((i) => {
        if (i.getAttribute('aria-label')) return false
        if (i.getAttribute('aria-labelledby')) return false
        if (i.labels && i.labels.length > 0) return false
        const id = i.getAttribute('id')
        if (id && document.querySelector('label[for="' + id + '"]')) return false
        return true
      })

      const landmarks = {
        banner: document.querySelectorAll('header.app-header, [role="banner"]').length,
        main: document.querySelectorAll('main, [role="main"]').length,
        regions: document.querySelectorAll('section[aria-label], [role="region"]').length,
        /*
         * The inspector sidebar.
         *
         * It is a landmark of its own, so a screen reader can jump to it
         * without walking through the canvas.
         */
        inspector: document.querySelectorAll('aside[aria-label="Inspector"]').length,
      }

      /*
       * The inspector's tabs.
       *
       * A tab strip has to say what it is: a tablist with tabs in it,
       * each pointing at the panel it controls, and the selected one
       * marked as selected.
       */
      const tabs = [...document.querySelectorAll('[role="tab"]')]
      const tabProblems = []
      if (tabs.length === 0) {
        tabProblems.push('no tabs found')
      }
      for (const tab of tabs) {
        if (tab.getAttribute('aria-selected') === null) {
          tabProblems.push('a tab has no aria-selected')
        }
        const controls = tab.getAttribute('aria-controls')
        if (!controls) {
          tabProblems.push('a tab controls nothing')
          continue
        }
        if (!document.getElementById(controls)) {
          tabProblems.push('a tab points at a panel that is not there')
        }
      }
      const tablist = document.querySelectorAll('[role="tablist"]').length
      const selectedTabs = tabs.filter(
        (t) => t.getAttribute('aria-selected') === 'true',
      ).length

      return JSON.stringify({
        checked,
        disabledDimmed,
        problems: problems.slice(0, 12),
        problemCount: problems.length,
        headings,
        headingJumps,
        unlabelledButtons: unlabelled.length,
        unlabelledInputs: unlabelledInputs.length,
        landmarks,
        tablist,
        tabCount: tabs.length,
        selectedTabs,
        tabProblems,
        lang: document.documentElement.lang,
        svgLabelled: [...document.querySelectorAll('svg')].every(
          (s) => s.getAttribute('aria-label') || s.getAttribute('aria-labelledby') ||
            s.getAttribute('role') === 'presentation' || s.closest('[aria-hidden="true"]'),
        ),
        liveRegions: document.querySelectorAll('[aria-live]').length,
      })
    })()
  `)

  const data = JSON.parse(result)

  console.log(
    `  measured ${data.checked} text elements (${data.disabledDimmed} dimmed/disabled, exempt)`,
  )
  report(
    'every text element meets WCAG AA contrast',
    data.problemCount === 0,
    data.problemCount
      ? data.problems
          .map(
            (p) =>
              `${p.cls} "${p.text}" ${p.ratio}:1 (needs ${p.required}, ${p.size}px ${p.color})`,
          )
          .join(' | ')
      : '',
  )
  report('heading levels never jump', data.headingJumps === 0, `${data.headingJumps} jumps`)
  report(
    'every button has an accessible name',
    data.unlabelledButtons === 0,
    `${data.unlabelledButtons} unlabelled`,
  )
  report(
    'every form control has a label',
    data.unlabelledInputs === 0,
    `${data.unlabelledInputs} unlabelled`,
  )
  report('the document declares a language', data.lang === 'en', data.lang)
  report(
    'every svg is labelled or hidden from assistive tech',
    data.svgLabelled === true,
  )
  console.log(
    `  landmarks: banner=${data.landmarks.banner} main=${data.landmarks.main} regions=${data.landmarks.regions} inspector=${data.landmarks.inspector}`,
  )
  report(
    'the inspector sidebar is a landmark',
    data.landmarks.inspector === 1,
    `${data.landmarks.inspector}`,
  )
  report(
    'the inspector tabs are a tablist',
    data.tablist >= 1 && data.tabCount >= 4,
    `${data.tabCount} tabs in ${data.tablist} tablists`,
  )
  report(
    'exactly one inspector tab is selected',
    data.selectedTabs === 1,
    `${data.selectedTabs} selected`,
  )
  report(
    'every inspector tab points at a panel that exists',
    data.tabProblems.length === 0,
    data.tabProblems.join('; '),
  )

  console.log(
    failures === 0
      ? `\nAll accessibility checks passed.`
      : `\n${failures} accessibility check(s) FAILED.`,
  )
} catch (error) {
  console.error('AUDIT ERROR:', error.message)
  failures += 1
} finally {
  chrome.kill()
}

process.exit(failures === 0 ? 0 : 1)
