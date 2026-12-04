/**
 * The inspector rail.
 *
 * This is the right-hand panel of the workbench, and it answers three
 * questions in a fixed order:
 *
 *   1. **What is happening?** The live state of the cluster at the
 *      current tick. This is what the viewer needs at every tick, so it
 *      is at the top and it is always there.
 *   2. **What is this node doing?** The detail of whatever was selected
 *      on the map. It appears when the viewer asks for it by clicking a
 *      node.
 *   3. **What happened overall?** The incident, the policy comparison and
 *      the workload, behind tabs, because they are what the viewer goes
 *      to deliberately rather than glances at.
 *
 * Everything scrolls inside the rail, so the map never moves.
 */

import { useState } from 'react'

import { POLICY_LABELS } from '../format'
import type { Narration } from '../narrate'
import type {
  Comparison,
  Incident,
  RecoveryAction,
  RunResponse,
  TickSnapshot,
} from '../types'
import { IncidentInspector } from './IncidentInspector'
import { PolicyComparison } from './PolicyComparison'

interface Props {
  snapshot: TickSnapshot | null
  narration: Narration | null
  run: RunResponse | null
  incident: Incident | null
  actions: RecoveryAction[]
  comparison: Comparison | null
  jobNames: Record<string, string>
  resourceNames: Record<string, string>
  resourceKinds: Record<string, string>
  /** The node the viewer selected, if any. */
  selected: string | null
  onSelect: (nodeId: string | null) => void
  onCompare: () => void
  busy: boolean
  compareDisabled: boolean
}

/*
 * Two panels, not three.
 *
 * The workload explorer and the lock ledger both repeated what the map
 * already draws, so they are gone rather than folded away behind another
 * tab. What is left is what the map cannot say: the verdict, the cost of
 * fixing it, and the comparison across policies.
 */
type TabId = 'incident' | 'compare'

const TABS: Array<{ id: TabId; label: string }> = [
  { id: 'incident', label: 'Incident' },
  { id: 'compare', label: 'Compare' },
]

/**
 * The state word for a job.
 *
 * It matches the word written on the node card, so the map and the
 * inspector say the same thing about the same job.
 */
function stateWord(state: string): string {
  switch (state) {
    case 'RUNNING':
      return 'running'
    case 'BLOCKED':
      return 'blocked'
    case 'DONE':
      return 'finished'
    case 'CANCELLED':
      return 'cancelled'
    default:
      return 'ready'
  }
}

export function InspectorRail({
  snapshot,
  narration,
  run,
  incident,
  actions,
  comparison,
  jobNames,
  resourceNames,
  resourceKinds,
  selected,
  onSelect,
  onCompare,
  busy,
  compareDisabled,
}: Props) {
  const [tab, setTab] = useState<TabId>('incident')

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

  /*
   * The selected node.
   *
   * The selection is a node id, which may be a job or a lock, so it is
   * resolved against the current tick here rather than in the shell. A
   * selection that no longer exists on this tick is simply not shown.
   */
  const selectedJob = snapshot?.jobs.find((job) => job.job_id === selected) ?? null
  const selectedResource = selected
    ? (resourceNames[selected] ?? null)
    : null
  const isResource = Boolean(selected) && !selectedJob && Boolean(selectedResource)

  /*
   * Who holds the lock a blocked job is waiting for.
   *
   * The snapshot's ownership map says which job holds each lock, so the
   * inspector can name the blocker without the viewer having to trace the
   * arrow on the map.
   */
  const waitingFor =
    selectedJob?.waiting_for ?? null
  const waitingForName = waitingFor
    ? (resourceNames[waitingFor] ?? waitingFor)
    : null
  const waitingForHolder = waitingFor
    ? (snapshot?.ownership[waitingFor] ?? null)
    : null
  const holderName = waitingForHolder
    ? (jobNames[waitingForHolder] ?? waitingForHolder)
    : null

  /*
   * Who holds the selected lock, and who is waiting for it.
   *
   * These are read off the tick rather than recomputed, so the inspector
   * and the drawing on the map are always talking about the same facts.
   */
  const resourceOwnerId = selected
    ? (snapshot?.ownership[selected] ?? null)
    : null
  const resourceOwnerName = resourceOwnerId
    ? (jobNames[resourceOwnerId] ?? resourceOwnerId)
    : null
  const resourceWaiterId = selected
    ? (snapshot?.wait_edges.find((edge) => edge.resource_id === selected)
        ?.requester ?? null)
    : null
  const resourceWaiterName = resourceWaiterId
    ? (jobNames[resourceWaiterId] ?? resourceWaiterId)
    : null

  const inCycle = incident?.cycle
    ? incident.cycle
        .split(/[,\s>]+/)
        .map((part) => part.trim())
        .includes(selected ?? '')
    : false

  return (
    <>
      {/* ---------------------------------------------------------- */}
      {/* 1. The live state                                          */}
      {/* ---------------------------------------------------------- */}
      <section className="inspector-section">
        <h2 className="rail-title">State</h2>

        {narration ? (
          <div className="state-summary">
            <div className="state-summary-head">
              {snapshot && (
                <span className="state-summary-tick">
                  TICK {String(snapshot.tick).padStart(2, '0')}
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
          </div>
        ) : (
          <p className="rail-note">No run yet.</p>
        )}
      </section>

      {/* ---------------------------------------------------------- */}
      {/* 2. The selected node                                       */}
      {/* ---------------------------------------------------------- */}
      <section className="inspector-section">
        {/*
         * The heading carries the way out.
         *
         * "Clear selection" is a small action, so it used to be a button
         * the same size as everything else. It belongs beside the heading
         * it belongs to, where it does not compete with the data below.
         */}
        <div className="inspector-section-head">
          <h2 className="rail-title">Node</h2>
          {(selectedJob || isResource) && (
            <button
              className="rail-clear"
              onClick={() => onSelect(null)}
              title="Clear the selection"
              aria-label="Clear the selection"
            >
              Clear
            </button>
          )}
        </div>

        {selectedJob ? (
          <div className="node-detail">
            <div className="node-detail-head">
              <span className="node-detail-name">
                {jobNames[selectedJob.job_id] ?? selectedJob.name}
              </span>
              <span className="node-detail-kind">{selectedJob.role}</span>
              <span
                className={`node-detail-state ${stateWord(selectedJob.state)}`}
              >
                {stateWord(selectedJob.state)}
              </span>
            </div>

            {inCycle && <span className="node-detail-cycle">CYCLE</span>}

            <dl className="node-detail-list">
              <div className="node-detail-row">
                <dt>Priority</dt>
                <dd>p{selectedJob.priority}</dd>
              </div>
              <div className="node-detail-row">
                <dt>Step</dt>
                <dd>{selectedJob.step_index + 1}</dd>
              </div>
            </dl>

            <div>
              <span className="node-detail-label">Holds</span>
              <div>
                {selectedJob.holding.length > 0 ? (
                  selectedJob.holding.map((resourceId) => (
                    <span className="node-detail-chip" key={resourceId}>
                      {resourceNames[resourceId] ?? resourceId}
                    </span>
                  ))
                ) : (
                  <span className="rail-note">nothing</span>
                )}
              </div>
            </div>

            {/*
             * The relationships, as a pair.
             *
             * "Waiting for X, held by Y" is one fact about one edge, so it
             * is shown as one pair rather than as two separate rows that
             * could be read as two unrelated facts.
             */}
            {(waitingForName || holderName) && (
              <div className="node-relations">
                <div className="node-relation">
                  <span className="node-relation-label">Waiting for</span>
                  <span className="node-relation-value">
                    {waitingForName ?? 'nothing'}
                  </span>
                </div>
                <div className="node-relation">
                  <span className="node-relation-label">Held by</span>
                  <span className="node-relation-value">
                    {holderName ?? 'nobody'}
                  </span>
                </div>
              </div>
            )}
          </div>
        ) : isResource ? (
          <div className="node-detail">
            <div className="node-detail-head">
              <span className="node-detail-name">{selectedResource}</span>
              <span className="node-detail-kind">
                {resourceKinds[selected ?? ''] ?? 'lock'}
              </span>
            </div>

            <div className="node-relations">
              <div className="node-relation">
                <span className="node-relation-label">Held by</span>
                <span className="node-relation-value">
                  {resourceOwnerName ?? 'free'}
                </span>
              </div>
              <div className="node-relation">
                <span className="node-relation-label">Waited for by</span>
                <span className="node-relation-value">
                  {resourceWaiterName ?? 'nobody'}
                </span>
              </div>
            </div>
          </div>
        ) : (
          <p className="rail-note">Select a job or a lock on the map.</p>
        )}
      </section>

      {/* ---------------------------------------------------------- */}
      {/* 3. The tabs                                                */}
      {/* ---------------------------------------------------------- */}
      <section className="inspector-section">
        <div
          className="inspector-tabs"
          role="tablist"
          aria-label="Investigation panels"
        >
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
              onClick={() => setTab(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>

        {tab === 'incident' && (
          <div
            className="inspector-panel"
            role="tabpanel"
            id="inspector-panel-incident"
            aria-labelledby="inspector-tab-incident"
          >
            <IncidentInspector
              run={run}
              incident={incident}
              actions={actions}
              jobNames={jobNames}
              resourceNames={resourceNames}
            />
          </div>
        )}

        {tab === 'compare' && (
          <div
            className="inspector-panel"
            role="tabpanel"
            id="inspector-panel-compare"
            aria-labelledby="inspector-tab-compare"
          >
            <PolicyComparison
              comparison={comparison}
              busy={busy}
              onCompare={onCompare}
              disabled={compareDisabled}
            />
          </div>
        )}

      </section>
    </>
  )
}
