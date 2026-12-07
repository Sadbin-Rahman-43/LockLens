/**
 * Locating a Chrome/Chromium binary, portably.
 *
 * The audit scripts used to hardcode
 * `C:\Program Files\Google\Chrome\Application\chrome.exe`, which only ever
 * worked on one Windows machine. This module resolves the browser in a way
 * that survives a clean checkout on any platform:
 *
 *   1. `LOCKLENS_CHROME` — explicit override for the exact binary.
 *   2. `PUPPETEER_EXECUTABLE_PATH` — the override puppeteer already honours.
 *   3. The well-known install location for the current platform.
 *   4. `chrome`/`chromium`/... on `PATH`, so a CI image or a package
 *      manager-installed browser is found.
 *
 * `resolveChrome()` returns the path to use as a browser executable.
 * `requireChrome()` throws a helpful error if nothing can be found, so a
 * missing browser reads as "install Chrome" rather than "spawn ENOENT".
 */

import fs from 'node:fs'
import path from 'node:path'

/** Candidate binaries on `PATH`, in preference order. */
const PATH_CANDIDATES = [
  'chrome',
  'google-chrome',
  'google-chrome-stable',
  'chromium',
  'chromium-browser',
  'msedge',
  'microsoft-edge',
]

/** Well-known install locations per platform. */
const INSTALL_LOCATIONS = {
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    '/usr/bin/microsoft-edge',
  ],
}

function isExecutableFile(candidate) {
  try {
    if (!fs.statSync(candidate).isFile()) return false
  } catch {
    return false
  }
  fs.accessSync(candidate, fs.constants.X_OK)
  return true
}

function fromPath() {
  const dirs = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)
  const extensions = process.platform === 'win32' ? ['.exe', '.cmd', ''] : ['']

  for (const dir of dirs) {
    for (const name of PATH_CANDIDATES) {
      for (const extension of extensions) {
        const candidate = path.join(dir, name + extension)
        if (isExecutableFile(candidate)) return candidate
      }
    }
  }
  return null
}

/**
 * The browser executable to use, or `null` when none could be found.
 */
export function resolveChrome() {
  const override = process.env.LOCKLENS_CHROME ?? process.env.PUPPETEER_EXECUTABLE_PATH
  if (override) {
    if (isExecutableFile(override)) return override
    throw new Error(
      `LOCKLENS_CHROME points at "${override}", which is not an executable file.`,
    )
  }

  const locations = INSTALL_LOCATIONS[process.platform] ?? []
  for (const candidate of locations) {
    if (isExecutableFile(candidate)) return candidate
  }

  return fromPath()
}

/**
 * The browser executable to use, with an actionable error when it is missing.
 */
export function requireChrome() {
  const resolved = resolveChrome()
  if (resolved) return resolved

  throw new Error(
    [
      'No Chrome or Chromium binary was found.',
      '',
      'Install Chrome, or point the audit scripts at an existing binary:',
      '  set LOCKLENS_CHROME=C:\\path\\to\\chrome.exe   (Windows)',
      '  export LOCKLENS_CHROME=/path/to/chrome        (macOS / Linux)',
    ].join('\n'),
  )
}

/**
 * The launch arguments every headless audit run needs.
 */
export const HEADLESS_ARGS = [
  '--headless=new',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-gpu',
]

/**
 * Wait until a page satisfies a condition.
 *
 * The audits need the application to have drawn something before they
 * measure it. A fixed sleep is a guess about how long that takes: on a
 * cold start the first request compiles the modules and the run's round
 * trip lands well after the guess, so a check reads an empty map and
 * fails for a reason that has nothing to do with the application. Polling
 * for the thing being measured keeps the checks honest on a slow machine
 * as well as a fast one.
 *
 * `read` returns the current value of the page; `predicate` decides
 * whether that value is ready.
 */
export async function waitForPage(
  read,
  predicate,
  description,
  { timeoutMs = 20000, intervalMs = 150 } = {},
) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    last = await read()
    if (predicate(last)) return last
    await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for ${description} (last saw ${JSON.stringify(last)})`,
  )
}

/**
 * The condition every audit waits for after starting a run: the map has
 * drawn its jobs.
 *
 * The map is the evidence the audits measure, so the run is ready when
 * the map has jobs in it.
 *
 * The condition is written as an expression the DevTools protocol can
 * return a value for. A bare statement evaluates to nothing, which reads
 * as "not ready" forever.
 */
export const RUN_HAS_JOBS =
  "(() => document.querySelectorAll('.map-node-job').length > 0)()"

/**
 * The condition every audit waits for before touching the application:
 * its controls are on the page.
 *
 * The policy is a dropdown in the top nav bar now — the left rail is
 * gone — so its presence is what says the header is drawn.
 */
export const APP_IS_LOADED =
  "(() => document.querySelectorAll('button').length > 0 && document.querySelector('select[data-policy]') !== null)()"
