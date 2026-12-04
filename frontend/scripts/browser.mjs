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
