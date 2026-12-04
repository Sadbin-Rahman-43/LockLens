/**
 * The legend.
 *
 * The legend explains the drawing itself: what a job looks like, what a
 * lock looks like, and what each colour means.
 *
 * It is a strip of six short words rather than a list of sentences,
 * because it sits under the map and the map is what the viewer is
 * reading. "blocked" says everything "this job is blocked on a lock"
 * would, in one third of the space.
 *
 * It is plain markup rather than SVG, so it can be read, selected and
 * translated like any other text.
 *
 * The same component is used down the left rail and as a strip under the
 * field. Because it is one component, the two can never disagree about
 * what the colours mean.
 */

interface Props {
  /** 'stacked' for the rail, 'strip' for under the map. */
  layout?: 'stacked' | 'strip'
}

export function Legend({ layout = 'stacked' }: Props) {
  const className =
    layout === 'strip' ? 'legend legend-strip' : 'legend'

  return (
    <div className={className} role="group" aria-label="Legend">
      <div className="legend-group">
        <span className="legend-item">
          <i className="legend-shape legend-shape-job" aria-hidden="true" />
          job
        </span>
        <span className="legend-item">
          <i
            className="legend-shape legend-shape-resource"
            aria-hidden="true"
          />
          lock
        </span>
      </div>

      <div className="legend-group">
        <span className="legend-item">
          <i
            className="legend-swatch legend-running"
            aria-hidden="true"
          />
          running
        </span>
        <span className="legend-item">
          <i
            className="legend-swatch legend-blocked"
            aria-hidden="true"
          />
          blocked
        </span>
        <span className="legend-item">
          <i className="legend-swatch legend-cycle" aria-hidden="true" />
          cycle
        </span>
        <span className="legend-item">
          <i className="legend-swatch legend-done" aria-hidden="true" />
          done
        </span>
      </div>

      <div className="legend-group">
        {/*
         * The edges.
         *
         * A request and an ownership are drawn differently, so the legend
         * has to say so: a viewer who cannot tell a solid amber line from
         * a dashed grey one cannot follow the deadlock.
         */}
        <span className="legend-item">
          <i
            className="legend-line legend-line-request"
            aria-hidden="true"
          />
          wants
        </span>
        <span className="legend-item">
          <i className="legend-line legend-line-hold" aria-hidden="true" />
          holds
        </span>
      </div>
    </div>
  )
}
