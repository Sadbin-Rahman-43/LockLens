/**
 * Incident inspector: what happened, in plain language.
 *
 * The verdict comes first, because it is the answer to the question the
 * viewer arrived with. The cycle chain, the recovery actions and the
 * numbers follow as evidence for that verdict.
 */

import type { Incident, RecoveryAction, RunResponse } from '../types'
import {
  collapseSharedPrefix,
  formatBytes,
  humanise,
  parseList,
  policyShortName,
} from '../format'

interface Props {
  run: RunResponse | null
  incident: Incident | null
  actions: RecoveryAction[]
  jobNames: Record<string, string>
  resourceNames: Record<string, string>
}

export function IncidentInspector({
  run,
  incident,
  actions,
  jobNames,
  resourceNames,
}: Props) {
  if (!run) {
    return (
      <div className="inspector-empty">
        <p className="empty-note">
          Run a policy to see the verdict, the cycle it produced, and the
          cost of fixing it.
        </p>
      </div>
    )
  }

  const cycle = parseList(incident?.cycle)
  const cycleResources = parseList(incident?.cycle_resources)

  // The engine closes the loop by repeating the first job, so drop the
  // duplicate before drawing the chain.
  const chain =
    cycle.length > 1 && cycle[0] === cycle[cycle.length - 1]
      ? cycle.slice(0, -1)
      : cycle

  // The verdict colour states what actually happened: a freeze is red, a
  // job the policy refused is amber, and a clean finish is green.
  const outcome = run.frozen
    ? 'bad'
    : run.status === 'rejected'
      ? 'warn'
      : 'good'

  const preempted = actions.filter((action) => action.kind === 'preemption')
  const recovered = actions.filter((action) => action.kind === 'recovery')

  const headline = run.frozen
    ? 'The cluster froze'
    : run.status === 'rejected'
      ? 'The ordering rule refused the run'
      : 'The cluster kept moving'

  const summary = (() => {
    if (run.frozen) {
      return `${chain.length || run.victims} job${(chain.length || 1) === 1 ? '' : 's'} froze holding a cycle of locks. No policy could break it, so the run ended wedged.`
    }
    if (preempted.length > 0) {
      return `${preempted.length} ${preempted.length === 1 ? 'job was' : 'jobs were'} preempted so the cluster could keep going. Priority decided who lost.`
    }
    if (recovered.length > 0) {
      return `${recovered.length} ${recovered.length === 1 ? 'job was' : 'jobs were'} rolled back to break the cycle, and the run completed.`
    }
    if (run.status === 'rejected') {
      return 'The global resource ordering refused an out-of-order acquire, so no cycle could ever form.'
    }
    return 'No deadlock formed. Every job finished before a cycle could close.'
  })()

  return (
    <div className="inspector">
      <div className={`verdict verdict-${outcome}`}>
        <span className={`verdict-dot ${outcome}`} aria-hidden="true" />
        <div className="verdict-body">
          <h3 className="verdict-title">{headline}</h3>
          <p className="verdict-meta">
            <span className="mono">{policyShortName(run.policy)}</span>
            <span className="dot-sep" aria-hidden="true">·</span>
            <span className="mono">{run.steps_executed} steps</span>
            <span className="dot-sep" aria-hidden="true">·</span>
            <span className="mono">{run.ticks} ticks</span>
          </p>
          <p className="verdict-summary">{summary}</p>
        </div>
      </div>

      {incident && (
        <div className="inspector-block">
          <h3 className="subhead">Deadlock at tick {incident.detected_tick}</h3>

          <div className="cycle">
            {chain.map((jobId, index) => (
              <span key={`${jobId}-${index}`} className="cycle-step">
                <span className="chip cycle-node">
                  {jobNames[jobId] ?? jobId}
                </span>
                {index < chain.length - 1 && (
                  <span className="arrow" aria-hidden="true">
                    →
                  </span>
                )}
              </span>
            ))}
            {chain.length > 1 && (
              <span className="cycle-close">
                ↺ back to {jobNames[chain[0]] ?? chain[0]}
              </span>
            )}
          </div>

          {cycleResources.length > 0 && (
            <p className="muted small">
              Fighting over{' '}
              {collapseSharedPrefix(
                cycleResources.map((id) => resourceNames[id] ?? id),
              )}
              .
            </p>
          )}

          <p className="muted small">{incident.characterization}</p>
        </div>
      )}

      {actions.length > 0 && (
        <div className="inspector-block">
          <h3 className="subhead">
            {preempted.length > 0 ? 'Preemptions' : 'Recovery actions'}
          </h3>
          {actions.map((action) => (
            <div
              className={`action ${action.kind === 'preemption' ? 'action-warn' : 'action-bad'}`}
              key={`${action.tick}-${action.victim_job_id}-${action.id}`}
            >
              <div className="action-head">
                <span
                  className={
                    action.kind === 'preemption' ? 'badge warn' : 'badge bad'
                  }
                >
                  {jobNames[action.victim_job_id] ?? action.victim_job_id}
                </span>
                <span className="badge">tick {action.tick}</span>
                <span className="badge">
                  {formatBytes(Number(action.discarded_bytes))} lost
                </span>
              </div>
              <p className="muted small">
                {humanise(action.reason, jobNames, resourceNames)}
              </p>
              <p className="action-cost">
                <span className="mono">
                  recompute {Number(action.recomputation_cost).toFixed(2)}
                </span>
                <span className="dot-sep" aria-hidden="true">·</span>
                <span className="mono">cost {Number(action.cost).toFixed(2)}</span>
              </p>
            </div>
          ))}
        </div>
      )}

      <div className="inspector-block">
        <h3 className="subhead">Run metrics</h3>
        <dl className="metric-grid">
          <div className="metric">
            <dt>Steps</dt>
            <dd className="mono">{run.steps_executed}</dd>
          </div>
          <div className="metric">
            <dt>Ticks</dt>
            <dd className="mono">{run.ticks}</dd>
          </div>
          <div className="metric">
            <dt>Total cost</dt>
            <dd className="mono">{run.total_cost.toFixed(2)}</dd>
          </div>
          <div className="metric">
            <dt>Discarded</dt>
            <dd className="mono">{formatBytes(run.discarded_bytes)}</dd>
          </div>
          <div className="metric">
            <dt>Recompute</dt>
            <dd className="mono">{run.recomputation_cost.toFixed(2)}</dd>
          </div>
          <div className="metric">
            <dt>Victims</dt>
            <dd className="mono">{run.victims}</dd>
          </div>
        </dl>
      </div>
    </div>
  )
}
