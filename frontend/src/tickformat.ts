/**
 * Tick labels, in one place.
 *
 * The workbench shows the current tick in four different spots — the
 * header pill, the event stream, the node inspector and the scrubber — and
 * they all have to say the same thing. They used to disagree: the toolbar
 * said "21 ticks" while the scrubber said "T03 / 20", because the toolbar
 * was reading the engine's tick counter and the scrubber was reading the
 * number of recorded frames, and the engine's counter runs one ahead of
 * the last frame it recorded.
 *
 * So there is one formatter, and every readout goes through it.
 *
 * This module is pure and has no React dependency, so the format can be
 * unit-tested without a browser.
 */

/**
 * The label for one tick, e.g. `T03`.
 *
 * Ticks are two-digit and zero-padded, so they line up in a column and a
 * list of them reads as a sequence rather than as a set of numbers.
 */
export function formatTick(tick: number): string {
  const safe = Number.isFinite(tick) ? Math.max(1, Math.round(tick)) : 1
  return `T${String(safe).padStart(2, '0')}`
}

/**
 * The counter for the transport, e.g. `T03 / 20`.
 *
 * The total is the number of recorded frames, which is the same number the
 * scrubber's range input is built from. That is deliberate: the counter
 * has to agree with the scrubber it sits next to, or one of them is
 * describing a run the other does not have.
 */
export function formatTickCounter(tick: number, total: number): string {
  const safeTotal = Number.isFinite(total) ? Math.max(0, Math.round(total)) : 0
  const safeTick = Number.isFinite(tick) ? Math.min(Math.max(1, Math.round(tick)), Math.max(safeTotal, 1)) : 1
  return `${formatTick(safeTick)} / ${safeTotal}`
}
