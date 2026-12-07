/**
 * The event stream.
 *
 * The history of a run is worth keeping — it is how a deadlock is explained —
 * but it is not worth a floating panel over the canvas. A panel that floats
 * covers a node, and a node the viewer wanted to look at is the one it
 * covers. So the list is **docked**: it lives in the inspector sidebar, and
 * the canvas keeps every pixel.
 *
 * The list is **chronological**: one group per tick, oldest first, so the
 * run reads as a story rather than as a wall of rows. Each group carries:
 *
 *   - the tick chip, in monospace, so the ticks line up
 *   - the tick's own title, which says what the tick MEANT
 *   - its events, as indented sub-rows
 *
 * A sub-event with no actor — a compute or stage step, whose label is the
 * whole sentence — is drawn as an indented child with a `└─` connector. An
 * event with an actor is a row of its own. This is the shape the engine's
 * sentences actually have, and it is what makes a tick readable: the steps
 * hang off the thing that caused them.
 *
 * The active tick is highlighted, and the list follows the playback: when
 * the run moves to a new tick, that tick's group is scrolled into view.
 */

import { useEffect, useMemo, useRef, useState } from 'react'

import { parseEvent, type ParsedEvent } from '../events'
import { roleModifier } from '../tokens'
import { lineSentence, tellTickStory, toLine, type TickStory } from '../tickstory'
import { formatTick } from '../tickformat'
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
   * The stream tells the shell which nodes the selected event involves, and
   * the shell passes them down to the map.
   */
  onHighlight: (nodeIds: string[]) => void
  /** Which scope the list shows: this tick, or the whole run. */
  scope: 'tick' | 'run'
}

/** One tick's group: the tick, its title, and its events. */
interface TickGroup {
  tick: number
  events: ParsedEvent[]
  story: TickStory
}

export function EventStream({
  snapshot,
  snapshots,
  currentTick,
  onSelectTick,
  jobNames,
  resourceNames,
  onHighlight,
  scope,
}: Props) {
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
  const grouped = useMemo<TickGroup[]>(() => {
    const entries: TickGroup[] = []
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

  /*
   * Follow the playback.
   *
   * The group for the current tick is scrolled into view when the tick
   * changes, so the viewer watching the run does not have to hunt for it in
   * a list that is growing underneath them.
   *
   * `block: 'nearest'` is deliberate: it moves the list the least it can to
   * bring the tick into view, rather than jumping it to the top.
   */
  const activeRef = useRef<HTMLDivElement | null>(null)
  const lastScrolledTick = useRef<number | null>(null)

  useEffect(() => {
    if (scope !== 'run') return
    if (lastScrolledTick.current === currentTick) return
    lastScrolledTick.current = currentTick
    const element = activeRef.current
    if (!element) return
    element.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }, [currentTick, scope])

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

  const selectEvent = (event: ParsedEvent, tick: number) => {
    setSelectedRaw(event.raw)
    onSelectTick(tick)
    onHighlight(participants(event))
  }

  /**
   * The title of a tick group.
   *
   * The group says what the tick meant; the rows below say what happened.
   * A tick with one event does not print the same sentence twice, so the
   * count is used instead.
   */
  const groupTitle = (group: TickGroup): string => {
    if (group.story.consequence) return group.story.consequence
    if (group.story.lines.length > 1) return group.story.headline
    return `${group.story.lines.length} event${
      group.story.lines.length === 1 ? '' : 's'
    } on this tick`
  }

  /*
   * One event row.
   *
   * A row with no actor is a step that hangs off the thing above it, so it
   * is drawn with an indent and a connector. A row with an actor stands on
   * its own.
   */
  const eventRow = (event: ParsedEvent, tick: number) => {
    const orphan = event.action === 'Step' || event.jobId === null
    const isSelected = selectedRaw === event.raw

    return (
      <li
        key={`${event.raw}-${tick}`}
        className={[
          roleModifier(event.role),
          orphan ? 'event-row-orphan' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <button
          className={
            isSelected ? 'event-row event-row-selected' : 'event-row'
          }
          onClick={() => selectEvent(event, tick)}
          title="Show this event on the map"
          aria-pressed={isSelected}
        >
          {orphan && (
            <span className="event-connector" aria-hidden="true">
              └─
            </span>
          )}
          <span className="event-sentence">
            <span className="event-job">{lineSentence(toLine(event))}</span>
          </span>
        </button>
      </li>
    )
  }

  return (
    <div className="event-stream">
      {scope === 'tick' ? (
        <>
          {snapshot && (
            <p className="timeline-caption mono">
              {formatTick(snapshot.tick)} / {snapshots.length}
            </p>
          )}
          {tickEvents.length > 0 ? (
            <ul className="event-list event-list-scroll">{tickEvents.map((event) => (
              eventRow(event, snapshot?.tick ?? 0)
            ))}</ul>
          ) : (
            <p className="empty-note">No events on this tick.</p>
          )}
        </>
      ) : grouped.length > 0 ? (
        <div className="event-stream-groups">
          {grouped.map((group) => (
            <div
              key={group.tick}
              className={
                group.tick === currentTick
                  ? 'event-stream-group active'
                  : 'event-stream-group'
              }
              ref={group.tick === currentTick ? activeRef : undefined}
            >
              {/*
               * The tick's heading.
               *
               * The chip and the title are one button, because clicking
               * either of them means the same thing: go to that tick.
               */}
              <button
                className="event-stream-head"
                onClick={() => onSelectTick(group.tick)}
                title={`Jump to tick ${group.tick}`}
              >
                <span className="event-stream-chip mono">
                  {formatTick(group.tick)}
                </span>
                <span className="event-stream-title">{groupTitle(group)}</span>
              </button>
              <ul className="event-list grouped">
                {group.events.map((event) => eventRow(event, group.tick))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <p className="empty-note">No events recorded.</p>
      )}
    </div>
  )
}
