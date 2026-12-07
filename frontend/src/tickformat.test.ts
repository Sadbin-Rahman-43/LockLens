/**
 * Tick labels.
 *
 * The whole point of this module is that every readout says the same
 * thing, so the tests are about the format rather than about the
 * formatting of one particular caller.
 */

import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { formatTick, formatTickCounter } from './tickformat.ts'

describe('formatTick', () => {
  it('pads a tick to two digits', () => {
    assert.equal(formatTick(3), 'T03')
    assert.equal(formatTick(18), 'T18')
  })

  it('keeps a tick above ninety readable', () => {
    assert.equal(formatTick(120), 'T120')
  })

  it('never shows a tick below one', () => {
    assert.equal(formatTick(0), 'T01')
    assert.equal(formatTick(-4), 'T01')
  })

  it('falls back to the first tick for a value that is not a number', () => {
    assert.equal(formatTick(Number.NaN), 'T01')
  })
})

describe('formatTickCounter', () => {
  it('reads the current tick against the total', () => {
    assert.equal(formatTickCounter(3, 20), 'T03 / 20')
  })

  it('says the same thing for every tick of the run', () => {
    /*
     * The defect this module exists to fix was two readouts disagreeing
     * about how many ticks the run has. So the total has to be the same
     * number on every tick.
     */
    for (const tick of [1, 2, 19, 20]) {
      assert.ok(formatTickCounter(tick, 20).endsWith('/ 20'))
    }
  })

  it('holds the tick inside the run', () => {
    assert.equal(formatTickCounter(99, 20), 'T20 / 20')
    assert.equal(formatTickCounter(0, 20), 'T01 / 20')
  })

  it('copes with a run that has not loaded yet', () => {
    assert.equal(formatTickCounter(1, 0), 'T01 / 0')
  })
})
