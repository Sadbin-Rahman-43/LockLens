/**
 * The inspector sidebar.
 *
 * The right-hand panel of the workbench. It is docked — it never floats over
 * the canvas — and it answers four questions, one per tab:
 *
 *   1. **Events** — the chronological tick list, so the history of the run
 *      can be read without anything covering the picture.
 *   2. **Node** — what the selected node is and how it got there.
 *   3. **Incident** — the cycle, the four deadlock conditions, the metrics
 *      and the recovery actions.
 *   4. **Compare** — the same workload under every policy.
 *
 * Above the tabs is the **STATE** strip: the four counters of the jobs in
 * each state. It is not a tab, because it is the thing the viewer needs at
 * every tick — the shape of the cluster right now — and it is always on
 * screen.
 *
 * Nothing here is a duplicate of the old inspector rail: every capability
 * it had is still here, re-homed.
 */

import { POLICY_LABELS } from '../format'
import type { Narration } from '../narrate'
import type {
  Comparison,
  Incident,
  RecoveryAction,
  RunResponse,
  TickSnapshot,
} from '../types'
import { EventStream } from './EventStream'
import { IncidentInspector } from './IncidentInspector'
import { NodeInspector } from './NodeInspector'
import { PolicyComparison } from './PolicyComparison'

/** The four tabs of the sidebar. */
export type InspectorTab = 'events' | 'node' | 'incident' | 'compare'

interface Props {
  tab: InspectorTab
  onTabChange: (tab: InspectorTab) => void
  /** Hide the sidebar. */
  onHide: () => void

  /* The state strip and the event stream. */
  snapshot: TickSnapshot | null
  snapshots: TickSnapshot[]
  currentTick: number
  narration: Narration | null
  run: RunResponse | null
  jobNames: Record<string, string>
  resourceNames: Record<string, string>
  onSelectTick: (tick: number) => void
  onHighlight: (nodeIds: string[]) => void
  eventScope: 'tick' | 'run'
  onEventScopeChange: (scope: 'tick' | 'run') => void

  /* The node tab. */
  selected: string | null
  onSelect: (nodeId: string | null) => void
  inCycle: boolean

  /* The incident and compare tabs. */
  incident: Incident | null
  actions: RecoveryAction[]
  comparison: Comparison | null
  onCompare: () => void
  busy: boolean
  compareDisabled: boolean
}

const TABS: Array<{ id: InspectorTab; label: string }> = [
  { id: 'events', label: 'Events' },
  { id: 'node', label: 'Node' },
  { id: 'incident', label: 'Incident' },
  { id: 'compare', label: 'Compare' },
]

export function InspectorSidebar({
  tab,
  onTabChange,
  onHide,
  snapshot,
  snapshots,
  currentTick,
  narration,
  run,
  jobNames,
  resourceNames,
  onSelectTick,
  onHighlight,
  eventScope,
  onEventScopeChange,
  selected,
  onSelect,
  inCycle,
  incident,
  actions,
  comparison,
  onCompare,
  busy,
  compareDisabled,
}: Props) {
  /*
   * The counts of the jobs in each state.
   *
   * These are the shape of the cluster at this tick, and they are the
   * quickest way to see that something has gone wrong without reading
   * every card.
   */
  const counts = snapshot
    ? {
        running: snapshot.jobs.filter((job) => job.state === 'RUNNING').length,
        blocked: snapshot.jobs.filter((job) => job.state === 'BLOCKED').length,
        done: snapshot.jobs.filter((job) => job.state === 'DONE').length,
        cancelled: snapshot.jobs.filter((job) => job.state === 'CANCELLED')
          .length,
      }
    : { running: 0, blocked: 0, done: 0, cancelled: 0 }

  return (
    <div className="inspector-sidebar">
      <header className="inspector-head">
        <h2 className="inspector-title">Inspector</h2>
        <button
          className="rail-clear"
          onClick={onHide}
          title="Hide the inspector"
          aria-label="Hide the inspector"
        >
          Hide
        </button>
      </header>

      {/*
       * The state strip.
       *
       * It is not a tab. It is the live shape of the cluster, and it is
       * the one thing the viewer needs at every tick, so it sits above the
       * tabs and never scrolls away.
       */}
      <section className="inspector-state">
        <h3 className="rail-title">State</h3>

        {narration ? (
          <div className="state-summary">
            <div className="state-summary-head">
              {snapshot && (
                <span className="state-summary-tick mono">
                  TICK {String(snapshot.tick).padStart(2, '0')}
                </span>
              )}
              {/*
               * The kind of tick this is.
               *
               * It is the word the narrator uses — "Deadlock", "Recovered",
               * "Running" — and it is the same word the old status banner
               * carried in its chip, so the reader is told what kind of
               * moment they are looking at before they read a sentence.
               */}
              {narration && (
                <span
                  className={`state-summary-tick state-summary-kind state-summary-kind-${narration.tone}`}
                >
                  {narration.label}
                </span>
              )}
              {run && (
                <span className="state-summary-tick">
                  {POLICY_LABELS[run.policy].toUpperCase()}
                </span>
              )}
            </div>

            {snapshot && (
              <dl className="state-counts">
                <div className="state-count">
                  <dt>running</dt>
                  <dd className="running">{counts.running}</dd>
                </div>
                <div className="state-count">
                  <dt>blocked</dt>
                  <dd className="blocked">{counts.blocked}</dd>
                </div>
                <div className="state-count">
                  <dt>done</dt>
                  <dd className="done">{counts.done}</dd>
                </div>
                <div className="state-count">
                  <dt>cancelled</dt>
                  <dd className="cancelled">{counts.cancelled}</dd>
                </div>
              </dl>
            )}

            {/*
             * The run-status line.
             *
             * This is what the old PROGRESS banner said. It lives here
             * rather than in a strip of its own, because the Event Stream
             * is the thing that carries the run's history, and the banner
             * was floating over the canvas to say the same thing.
             */}
            <p className="inspector-status-line">{narration.detail}</p>
          </div>
        ) : (
          <p className="rail-note">No run yet.</p>
        )}
      </section>

      {/*
       * The tab strip.
       */}
      <div className="inspector-tabs" role="tablist" aria-label="Inspector panels">
        {TABS.map((item) => (
          <button
            key={item.id}
            className={
              tab === item.id ? 'inspector-tab active' : 'inspector-tab'
            }
            role="tab"
            id={`inspector-tab-${item.id}`}
            aria-selected={tab === item.id}
            aria-controls={`inspector-panel-${item.id}`}
            onClick={() => onTabChange(item.id)}
          >
            {item.label}
          </button>
        ))}
      </div>

      <div className="inspector-body">
        {/*
         * All four panels stay in the DOM.
         *
         * A tab says which panel it controls with `aria-controls`, and
         * that target has to exist — a tab pointing at a panel that is not
         * there is a broken reference. The inactive panels are hidden
         * rather than unmounted, so the reference always resolves.
         *
         * They are hidden with `hidden`, not with a class, so they are
         * removed from the accessibility tree as well as from the screen.
         */}
        <div
          className="inspector-panel"
          role="tabpanel"
          id="inspector-panel-events"
          aria-labelledby="inspector-tab-events"
          hidden={tab !== 'events'}
        >
          <div className="segmented" role="group" aria-label="Timeline scope">
            <button
              className={eventScope === 'tick' ? 'seg active' : 'seg'}
              onClick={() => onEventScopeChange('tick')}
              aria-pressed={eventScope === 'tick'}
            >
              Tick
            </button>
            <button
              className={eventScope === 'run' ? 'seg active' : 'seg'}
              onClick={() => onEventScopeChange('run')}
              aria-pressed={eventScope === 'run'}
            >
              Run
            </button>
          </div>

          <EventStream
            snapshot={snapshot}
            snapshots={snapshots}
            currentTick={currentTick}
            onSelectTick={onSelectTick}
            jobNames={jobNames}
            resourceNames={resourceNames}
            onHighlight={onHighlight}
            scope={eventScope}
          />
        </div>

        <div
          className="inspector-panel"
          role="tabpanel"
          id="inspector-panel-node"
          aria-labelledby="inspector-tab-node"
          hidden={tab !== 'node'}
        >
          <NodeInspector
            snapshot={snapshot}
            snapshots={snapshots}
            jobNames={jobNames}
            resourceNames={resourceNames}
            resourceKinds={{}}
            selected={selected}
            onSelect={onSelect}
            inCycle={inCycle}
          />
        </div>

        <div
          className="inspector-panel"
          role="tabpanel"
          id="inspector-panel-incident"
          aria-labelledby="inspector-tab-incident"
          hidden={tab !== 'incident'}
        >
          <IncidentInspector
            run={run}
            incident={incident}
            actions={actions}
            jobNames={jobNames}
            resourceNames={resourceNames}
          />
        </div>

        <div
          className="inspector-panel"
          role="tabpanel"
          id="inspector-panel-compare"
          aria-labelledby="inspector-tab-compare"
          hidden={tab !== 'compare'}
        >
          <PolicyComparison
            comparison={comparison}
            busy={busy}
            onCompare={onCompare}
            disabled={compareDisabled}
          />
        </div>
      </div>
    </div>
  )
}
