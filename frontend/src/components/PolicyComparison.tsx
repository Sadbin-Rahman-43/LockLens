/**
 * Cross-policy comparison.
 *
 * This is the "which policy won and why" answer, so it is full width and
 * carries all seven metrics: policy, frozen jobs, status, steps,
 * recomputation cost, discarded bytes, and victims.
 *
 * On a wide screen it is a table, because the metrics line up and are easy
 * to scan down a column. Below the table breakpoint it becomes one card
 * per policy, so a phone never has to scroll sideways through a wide grid.
 *
 * Both renderings read from the same data, so no metric is ever visible in
 * one and hidden in the other.
 */

import type { Comparison } from '../types'
import { formatBytes, policyShortName } from '../format'

interface Props {
  comparison: Comparison | null
  busy: boolean
  onCompare: () => void
  disabled: boolean
}

export function PolicyComparison({
  comparison,
  busy,
  onCompare,
  disabled,
}: Props) {
  if (!comparison) {
    return (
      <div className="comparison-empty">
        <div>
          <p className="empty-title">No comparison yet</p>
          <p className="empty-note">
            Replay the workload under all four policies to see which one
            avoided a freeze, and what it cost to do it.
          </p>
        </div>
        <button
          className="secondary"
          onClick={onCompare}
          disabled={busy || disabled}
        >
          {busy ? 'Comparing…' : 'Compare all policies'}
        </button>
      </div>
    )
  }

  const { runs, answer } = comparison
  const maxSteps = Math.max(...runs.map((run) => run.steps_executed), 1)
  const maxDiscarded = Math.max(
    ...runs.map((run) => Number(run.discarded_bytes)),
    1,
  )

  const winner = answer
    ? runs.find((run) => run.policy === answer.policy)
    : undefined

  return (
    <div className="comparison-wrap">
      {/* Desktop: the table. */}
      <div className="comparison-table" role="table" aria-label="Policy comparison">
        <table className="grid-table">
          <thead>
            <tr>
              <th scope="col">Policy</th>
              <th scope="col">Frozen jobs</th>
              <th scope="col">Status</th>
              <th scope="col">Steps</th>
              <th scope="col">Recompute cost</th>
              <th scope="col">Discarded bytes</th>
              <th scope="col">Victims</th>
            </tr>
          </thead>
          <tbody>
            {runs.map((run) => {
              const isWinner = answer?.policy === run.policy
              const frozen = Number(run.frozen) === 1
              return (
                <tr
                  key={run.policy}
                  className={isWinner ? 'winner' : ''}
                >
                  <th scope="row" className="policy-cell">
                    {policyShortName(run.policy)}
                    {isWinner && (
                      <span className="badge good winner-tag">best</span>
                    )}
                  </th>
                  <td>
                    {frozen ? (
                      <span className="badge bad">frozen</span>
                    ) : (
                      <span className="badge good">clear</span>
                    )}
                  </td>
                  <td>
                    <span
                      className={
                        run.status === 'deadlock'
                          ? 'badge bad'
                          : run.status === 'rejected'
                            ? 'badge warn'
                            : 'badge good'
                      }
                    >
                      {run.status}
                    </span>
                  </td>
                  <td>
                    <div className="bar-cell">
                      <div className="bar-track">
                        <div
                          className="bar"
                          style={{
                            width: `${(run.steps_executed / maxSteps) * 100}%`,
                          }}
                        />
                      </div>
                      <span className="bar-value mono">
                        {run.steps_executed}
                      </span>
                    </div>
                  </td>
                  <td className="mono">
                    {Number(run.recomputation_cost).toFixed(2)}
                  </td>
                  <td>
                    <div className="bar-cell">
                      <div className="bar-track">
                        <div
                          className="bar warn"
                          style={{
                            width: `${(Number(run.discarded_bytes) / maxDiscarded) * 100}%`,
                          }}
                        />
                      </div>
                      <span className="bar-value mono">
                        {formatBytes(Number(run.discarded_bytes))}
                      </span>
                    </div>
                  </td>
                  <td className="mono">{run.victims}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {/* Mobile: one card per policy. */}
      <div className="comparison-cards" role="list" aria-label="Policy comparison">
        {runs.map((run) => {
          const isWinner = answer?.policy === run.policy
          const frozen = Number(run.frozen) === 1
          return (
            <article
              className={isWinner ? 'comparison-card winner' : 'comparison-card'}
              key={run.policy}
              role="listitem"
            >
              <header className="comparison-card-head">
                <h3 className="comparison-card-policy">
                  {policyShortName(run.policy)}
                </h3>
                {isWinner && <span className="badge good">best</span>}
              </header>

              <div className="comparison-card-status">
                {frozen ? (
                  <span className="badge bad">frozen</span>
                ) : (
                  <span className="badge good">clear</span>
                )}
                <span
                  className={
                    run.status === 'deadlock'
                      ? 'badge bad'
                      : run.status === 'rejected'
                        ? 'badge warn'
                        : 'badge good'
                  }
                >
                  {run.status}
                </span>
              </div>

              <dl className="comparison-card-metrics">
                <div>
                  <dt>Frozen jobs</dt>
                  <dd className="mono">{frozen ? 'yes' : 'no'}</dd>
                </div>
                <div>
                  <dt>Status</dt>
                  <dd className="mono">{run.status}</dd>
                </div>
                <div>
                  <dt>Steps</dt>
                  <dd className="mono">{run.steps_executed}</dd>
                </div>
                <div>
                  <dt>Recompute cost</dt>
                  <dd className="mono">
                    {Number(run.recomputation_cost).toFixed(2)}
                  </dd>
                </div>
                <div>
                  <dt>Discarded bytes</dt>
                  <dd className="mono">
                    {formatBytes(Number(run.discarded_bytes))}
                  </dd>
                </div>
                <div>
                  <dt>Victims</dt>
                  <dd className="mono">{run.victims}</dd>
                </div>
              </dl>
            </article>
          )
        })}
      </div>

      {answer && winner && (
        <p className="answer">
          <strong>{policyShortName(answer.policy)}</strong> kept the cluster
          moving at the lowest price —{' '}
          <span className="mono">
            {Number(answer.recomputation_cost).toFixed(2)}
          </span>{' '}
          recomputation cost,{' '}
          <span className="mono">
            {formatBytes(Number(answer.discarded_bytes))}
          </span>{' '}
          discarded,{' '}
          <span className="mono">{winner.victims}</span>{' '}
          {winner.victims === 1 ? 'job' : 'jobs'} rolled back.
        </p>
      )}
    </div>
  )
}
