/**
 * The event overlay.
 *
 * The event history is worth keeping — it is how a deadlock is explained —
 * but it is not worth a panel. The drawer it used to live in took about
 * 220px of the map's height, which is most of a laptop screen spent on a
 * list of sentences while the picture it describes is squeezed into the
 * top third.
 *
 * So the list floats over the canvas instead:
 *
 *   - it is **closed by default**, so the map has the whole field
 *   - it **floats above** the canvas, so opening it does not resize the
 *     topology and the viewer does not lose their place in the picture
 *   - selecting an event **navigates to its tick** and highlights the
 *     nodes it names, so a line of text can always be traced back to the
 *     graph it happened in
 *
 * The two scopes are kept: this tick, for what just happened, and the
 * whole run, for the whole story.
 */

import { useMemo, useState } from 'react'

import { roleModifier } from '../tokens'
import { parseEvent, type ParsedEvent } from '../events'
import { lineSentence, tellTickStory, toLine, type TickStory } from '../tickstory'
import type { TickSnapshot } from '../types'

interface Props {
  snapshot: TickSnapshot | null
  /** The full run, so the list can offer every tick, not just this one. */
  snapshots: TickSnapshot[]
  currentTick: number
  /** Jump the playback to a tick. */
  onSelectTick: (tick: number) => void
  jobNames: Record<string, string>
  resourceNames: Record<string, string>
  /**
   * The nodes an event names, so the map can mark them.
   *
   * The overlay tells the shell which nodes the selected event involves,
   * and the shell passes them down to the map.
   */
  onHighlight: (nodeIds: string[]) => void
}

export function EventOverlay({
  snapshot,
  snapshots,
  currentTick,
  onSelectTick,
  jobNames,
  resourceNames,
  onHighlight,
}: Props) {
  const [open, setOpen] = useState(false)
  const [scope, setScope] = useState<'tick' | 'all'>('tick')
  /*
   * The event the viewer chose.
   *
   * It is remembered so the list can mark which row is the active one, and
   * so the choice survives the scope being changed.
   */
  const [selectedRaw, setSelectedRaw] = useState<string | null>(null)

  /*
   * The events of the current tick.
   *
   * They are parsed into their parts, so the row can show who did what to
   * which lock, rather than showing a whole sentence.
   */
  const tickEvents = useMemo(() => {
    if (!snapshot) return []
    return snapshot.events.map((raw) =>
      parseEvent(raw, snapshot.tick, jobNames, resourceNames),
    )
  }, [snapshot, jobNames, resourceNames])

  /*
   * The events of the whole run, grouped by the tick they belong to.
   *
   * Each group carries the tick's own account as its heading, so the whole
   * run reads as a narrative: what happened, tick by tick, rather than a
   * flat list of rows the reader has to group by eye.
   */
  const grouped = useMemo(() => {
    const entries: Array<{
      tick: number
      events: ParsedEvent[]
      story: TickStory
    }> = []
    for (const item of snapshots) {
      if (item.events.length === 0) continue
      entries.push({
        tick: item.tick,
        events: item.events.map((raw) =>
          parseEvent(raw, item.tick, jobNames, resourceNames),
        ),
        story: tellTickStory(item, jobNames, resourceNames),
      })
    }
    return entries
  }, [snapshots, jobNames, resourceNames])

  /**
   * The nodes an event involves.
   *
   * The parser collects the job ids and the lock ids the sentence names —
   * a block names the waiter, the lock and the holder, and a cycle names
   * every job in the loop — so the map can mark exactly what the event was
   * about. A step that names nobody marks nothing, and the map is left
   * alone.
   */
  const participants = (event: ParsedEvent): string[] => {
    const ids: string[] = []
    for (const id of event.participants) {
      if (!ids.includes(id)) ids.push(id)
    }
    if (event.jobId && !ids.includes(event.jobId)) ids.push(event.jobId)
    return ids
  }

  const openOverlay = () => {
    setOpen(true)
    onHighlight([])
  }

  const closeOverlay = () => {
    setOpen(false)
    onHighlight([])
  }

  const selectEvent = (event: ParsedEvent, tick: number) => {
    setSelectedRaw(event.raw)
    onSelectTick(tick)
    onHighlight(participants(event))
  }

  /*
   * The summary of the current tick, shown on the closed button.
   *
   * The closed overlay still says something, so the viewer learns what
   * happened without having to open it.
   *
   * The summary is written in words rather than in the bare action labels:
   * "Acquire · Release" says that two things happened but not what, while
   * "Replica EU acquired WAL segment 1 · Replica US finished" says what.
   */
  const summary = tickEvents.length
    ? tickEvents
        .slice(0, 2)
        .map((event) => {
          const parts = [event.jobName, event.action]
          if (event.resource) parts.push(event.resource)
          return parts.join(' ')
        })
        .join(' · ')
    : snapshot
      ? 'Idle tick'
      : 'No run'

  return (
    <div className={open ? 'event-overlay event-overlay-open' : 'event-overlay'}>
      {open && (
        <>
          <header className="event-overlay-head">
            <h3 className="section-title">Events</h3>
            <div className="segmented" role="group" aria-label="Timeline scope">
              <button
                className={scope === 'tick' ? 'seg active' : 'seg'}
                onClick={() => setScope('tick')}
                aria-pressed={scope === 'tick'}
              >
                Tick
              </button>
              <button
                className={scope === 'all' ? 'seg active' : 'seg'}
                onClick={() => setScope('all')}
                aria-pressed={scope === 'all'}
              >
                Run
              </button>
            </div>
            <button
              className="event-overlay-close"
              onClick={closeOverlay}
              aria-label="Close the event list"
            >
              ×
            </button>
          </header>

          {scope === 'tick' && (
            <>
              {snapshot && (
                <p className="timeline-caption">
                  T<span className="mono">{snapshot.tick}</span> /{' '}
                  <span className="mono">{snapshots.length}</span>
                </p>
              )}
              {tickEvents.length > 0 ? (
                <ul className="event-list event-list-scroll">
                  {tickEvents.map((event, index) => (
                    <li
                      key={`${event.raw}-${index}`}
                      className={roleModifier(event.role)}
                    >
                      <button
                        className={
                          selectedRaw === event.raw
                            ? 'event-row event-row-selected'
                            : 'event-row'
                        }
                        onClick={() => selectEvent(event, snapshot?.tick ?? 0)}
                        title="Show this event on the map"
                        aria-pressed={selectedRaw === event.raw}
                      >
                        <span className="event-tick mono">
                          T{String(snapshot?.tick ?? 0).padStart(2, '0')}
                        </span>
                        <span className="event-sentence">
                          <span className="event-job">
                            {lineSentence(toLine(event))}
                          </span>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="empty-note">No events on this tick.</p>
              )}
            </>
          )}

          {scope === 'all' && (
            <>
              {grouped.length > 0 ? (
                <div className="timeline-groups">
                  {grouped.map((group) => (
                    <div className="timeline-group" key={group.tick}>
                      <button
                        className={
                          group.tick === currentTick
                            ? 'timeline-group-tick active mono'
                            : 'timeline-group-tick mono'
                        }
                        onClick={() => onSelectTick(group.tick)}
                        title={`Jump to tick ${group.tick}`}
                      >
                        T{String(group.tick).padStart(2, '0')}
                      </button>
                      {/*
                       * The tick's own account, as the heading of the group.
                       *
                       * Without it the reader has to assemble the rows
                       * into a sentence themselves, which is the work the
                       * overlay exists to save them.
                       *
                       * The heading names what the tick MEANT, and the
                       * rows below say what happened, so a tick with one
                       * event does not print the same sentence twice.
                       */}
                      {group.story.lines.length > 0 && (
                        <p className="timeline-group-story">
                          {group.story.consequence ??
                            group.story.lines.length > 1
                              ? group.story.headline
                              : `${group.story.lines.length} event${
                                  group.story.lines.length === 1 ? '' : 's'
                                } on this tick`}
                        </p>
                      )}
                      <ul className="event-list grouped">
                        {group.events.map((event, index) => (
                          <li
                            key={`${event.raw}-${index}`}
                            className={roleModifier(event.role)}
                          >
                            <button
                              className={
                                selectedRaw === event.raw
                                  ? 'event-row event-row-selected'
                                  : 'event-row'
                              }
                              onClick={() => selectEvent(event, group.tick)}
                              title="Show this event on the map"
                              aria-pressed={selectedRaw === event.raw}
                            >
                              <span className="event-sentence">
                                <span className="event-job">
                                  {lineSentence(toLine(event))}
                                </span>
                              </span>
                            </button>
                          </li>
                        ))}
                      </ul>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="empty-note">No events recorded.</p>
              )}
            </>
          )}
        </>
      )}

      {/*
       * The closed control.
       *
       * It sits over the canvas, in the corner, so it never takes the
       * map's height. The summary says what happened on this tick.
       */}
      {!open && (
        <button
          className="event-overlay-toggle"
          onClick={openOverlay}
          aria-expanded={false}
          aria-label="Show the event list"
        >
          <span className="event-overlay-dot" aria-hidden="true" />
          <span className="event-overlay-label">Events</span>
          <span className="event-overlay-summary">{summary}</span>
        </button>
      )}
    </div>
  )
}
