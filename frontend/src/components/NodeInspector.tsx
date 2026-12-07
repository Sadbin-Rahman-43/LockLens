/**
 * The node inspector.
 *
 * Everything the viewer can know about one node on the map:
 *
 *   - **what it is** — a job's role or a lock's kind
 *   - **what state it is in** — the same word the card on the map carries
 *   - **what it holds and what it wants** — the locks either side of it
 *   - **how it got there** — the state transitions, tick by tick
 *
 * The history is the part that is new. The engine records one snapshot per
 * tick and each snapshot carries the state of every job, so a job's story
 * can be read back out of the run. Only the ticks where the state actually
 * changed are kept: a row that repeats the previous one says nothing.
 *
 * The look is the one the old inspector rail had, so the panel is familiar
 * where it is familiar — only the history is new.
 */

import { stateHistory, stateWord } from '../nodehistory'
import { formatTick } from '../tickformat'
import type { TickSnapshot } from '../types'

interface Props {
  snapshot: TickSnapshot | null
  /** The whole run, so the state history can be read out of it. */
  snapshots: TickSnapshot[]
  jobNames: Record<string, string>
  resourceNames: Record<string, string>
  resourceKinds: Record<string, string>
  /** The node the viewer selected, if any. */
  selected: string | null
  onSelect: (nodeId: string | null) => void
  /** True when the selected node is part of the deadlock cycle. */
  inCycle: boolean
}

export function NodeInspector({
  snapshot,
  snapshots,
  jobNames,
  resourceNames,
  resourceKinds,
  selected,
  onSelect,
  inCycle,
}: Props) {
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
   * The snapshot's ownership map says which job holds the lock, so the
   * inspector can name the blocker without the viewer having to trace the
   * arrow on the map.
   */
  const waitingFor = selectedJob?.waiting_for ?? null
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

  /*
   * The state history of the selected job.
   *
   * It is derived from the run rather than kept, so it can never disagree
   * with the frames the map is drawn from.
   */
  const history = selectedJob
    ? stateHistory(snapshots, selectedJob.job_id)
    : []

  return (
    <div className="node-inspector">
      <div className="inspector-section-head">
        <h3 className="rail-title">Node</h3>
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
        <>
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

          {/*
           * The state history.
           *
           * Every tick the job changed state on, with the tick it changed
           * on. It is the answer to "how did it get stuck", which is the
           * question a deadlock investigation actually asks.
           */}
          <div className="node-history">
            <span className="node-detail-label">State history</span>
            {history.length > 0 ? (
              <ol className="node-history-list">
                {history.map((transition) => (
                  <li key={transition.tick} className="node-history-row">
                    <span className="node-history-tick mono">
                      {formatTick(transition.tick)}
                    </span>
                    <span
                      className={`node-history-state ${stateWord(
                        transition.state,
                      )}`}
                    >
                      {stateWord(transition.state)}
                    </span>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="rail-note">No history for this job.</p>
            )}
          </div>
        </>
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
    </div>
  )
}
