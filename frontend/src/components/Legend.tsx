/**
 * The legend.
 *
 * The legend explains the drawing itself, and it is split into the three
 * things a reader has to know:
 *
 *   - **Entities** — what a job looks like, what a lock looks like, and what
 *     storage looks like
 *   - **States** — what each colour means
 *   - **Edges** — what the two kinds of line mean
 *
 * The clusters are separated by vertical dividers rather than by boxes, so
 * the legend reads as one strip that happens to be in three parts.
 *
 * The job and the lock are told apart by **shape and hue**, not by size
 * alone. A job is a filled blue rounded square; a lock is a hexagonal
 * outline in a teal that is not in the palette anywhere else. Two swatches
 * that differ only in size are two swatches that cannot be told apart when
 * the picture is small.
 *
 * It is plain markup rather than SVG, so it can be read, selected and
 * translated like any other text.
 */

interface Props {
  /** 'stacked' for a column, 'strip' for under the map. */
  layout?: 'stacked' | 'strip'
}

export function Legend({ layout = 'stacked' }: Props) {
  const className = layout === 'strip' ? 'legend legend-strip' : 'legend'

  return (
    <div className={className} role="group" aria-label="Legend">
      {/*
       * The entities.
       *
       * These are the shapes the nodes are drawn with: a job is a diamond,
       * a lock is a hexagon, and storage is a filled block. The swatches
       * use the same silhouettes, so the legend and the map are describing
       * the same picture.
       */}
      <div className="legend-cluster">
        <span className="legend-cluster-title">Entities</span>
        <div className="legend-group">
          <span className="legend-item">
            <i className="legend-shape legend-shape-job" aria-hidden="true" />
            Job / Worker
          </span>
          <span className="legend-item">
            <i
              className="legend-shape legend-shape-resource"
              aria-hidden="true"
            />
            Lock / Resource
          </span>
          <span className="legend-item">
            <i
              className="legend-shape legend-shape-storage"
              aria-hidden="true"
            />
            Storage
          </span>
        </div>
      </div>

      {/*
       * The states.
       *
       * These are the five words a card's badge can carry, and the colours
       * are the ones the badge is drawn in, so the legend and the map can
       * never disagree about what a colour means.
       */}
      <div className="legend-cluster">
        <span className="legend-cluster-title">States</span>
        <div className="legend-group">
          <span className="legend-item">
            <i className="legend-swatch legend-ready" aria-hidden="true" />
            Ready
          </span>
          <span className="legend-item">
            <i className="legend-swatch legend-running" aria-hidden="true" />
            Running
          </span>
          <span className="legend-item">
            <i className="legend-swatch legend-blocked" aria-hidden="true" />
            Blocked
          </span>
          <span className="legend-item">
            <i className="legend-swatch legend-cycle" aria-hidden="true" />
            Cycle
          </span>
          <span className="legend-item">
            <i className="legend-swatch legend-held" aria-hidden="true" />
            Held
          </span>
        </div>
      </div>

      {/*
       * The edges.
       *
       * A request and an ownership are drawn differently, so the legend
       * has to say so: a viewer who cannot tell a solid amber line from
       * a dashed grey one cannot follow the deadlock.
       */}
      <div className="legend-cluster">
        <span className="legend-cluster-title">Edges</span>
        <div className="legend-group">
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
    </div>
  )
}
