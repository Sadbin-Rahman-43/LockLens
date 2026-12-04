/**
 * The status banner.
 *
 * The viewer should never have to decode the drawing to find out what the
 * current tick means, so the banner says it in words, above the picture it
 * describes, and it is always on screen.
 *
 * It says three things and stops:
 *
 *   - a chip naming the kind of tick this is,
 *   - a headline saying what happened, and
 *   - the chain, saying who is waiting for what.
 *
 * There is no paragraph. The narration module still produces a prose
 * sentence for anything that wants one, but the banner does not print it:
 * the chain below the headline already says the same thing in a form that
 * can be read in one pass, and a sentence underneath it would say it
 * twice.
 */

import type { Narration } from '../narrate'
import { phaseLabel, phaseTone, type RunPhase } from '../runphase'
import { lineSentence, type TickStory } from '../tickstory'

interface Props {
  narration: Narration | null
  jobNames: Record<string, string>
  resourceNames: Record<string, string>
  /** The tick the narration describes, for the readout. */
  tick: number | null
  /**
   * What happened on this tick, in words.
   *
   * The narration says what the cluster's state IS; the story says what
   * HAPPENED. Without it the banner shows a verdict and never an event,
   * so a reader is told the cluster is blocked but not what made it
   * blocked.
   */
  story?: TickStory | null
  /**
   * The phase of the run.
   *
   * The narration describes a tick; the phase describes the run. A frozen
   * run that is being replayed past the deadlock would otherwise narrate
   * an unrelated final tick while the badge says the cluster is wedged, so
   * the phase is what the banner defers to when the two disagree.
   */
  phase: RunPhase
}

/**
 * The tick's account, rendered as a block.
 *
 * This is the part of the banner that says what HAPPENED, rather than what
 * the state IS. It sits under the verdict so the reader gets the conclusion
 * first and the events that produced it second.
 *
 * The whole block is omitted when there is nothing to say, so a tick with
 * no events does not leave an empty gap in the banner.
 */
function storyBlock(story: TickStory | null) {
  if (!story || story.lines.length === 0) return null

  return (
    <div className="status-story">
      <span className="status-story-label">On this tick</span>
      <ul className="status-story-list">
        {story.lines.map((line, index) => (
          <li
            key={`${line.actor}-${line.action}-${index}`}
            className={`status-story-line ${line.role}`}
          >
            {lineSentence(line)}
          </li>
        ))}
      </ul>
      {story.consequence && (
        <p className="status-story-consequence">{story.consequence}</p>
      )}
    </div>
  )
}

export function StatusBanner({
  narration,
  jobNames,
  resourceNames,
  tick,
  phase,
  story = null,
}: Props) {
  if (!narration) {
    return (
      <div className="status-banner">
        <div className="status-banner-verdict">
          <div className="status-banner-line">
            <span className="status-banner-chip">Idle</span>
            <span className="status-banner-headline">No run yet</span>
          </div>
        </div>
      </div>
    )
  }

  /*
   * A frozen run, replayed past the deadlock.
   *
   * The cluster stopped at the detection tick, so the ticks after it say
   * nothing about what happened. Narrating them would tell the viewer the
   * run was doing something else while the badge said it was wedged, so
   * the freeze is stated instead.
   */
  if (phase.kind === 'deadlocked' && tick !== null && tick > phase.detectedTick) {
    return (
      <div className="status-banner status-banner-danger">
        <div className="status-banner-verdict">
          <div className="status-banner-line">
            <span className="status-banner-chip">{phaseLabel(phase)}</span>
            <span className="status-banner-headline">
              Frozen since tick {String(phase.detectedTick).padStart(2, '0')}
            </span>
            {tick !== null && (
              <span className="state-summary-tick">
                TICK {String(tick).padStart(2, '0')}
              </span>
            )}
          </div>
        </div>
        {storyBlock(story)}
      </div>
    )
  }

  /*
   * A run that recovered.
   *
   * The recovery is the answer to "what happened", so the banner says it
   * even when the current tick is an ordinary one some way along the run.
   */
  if (phase.kind === 'recovered') {
    return (
      <div className="status-banner status-banner-good">
        <div className="status-banner-verdict">
          <div className="status-banner-line">
            <span className="status-banner-chip">{phaseLabel(phase)}</span>
            <span className="status-banner-headline">
              {phase.victim
                ? `Broken by cancelling ${
                    jobNames[phase.victim] ?? phase.victim
                  }`
                : 'A deadlock was detected and broken'}
            </span>
            {tick !== null && (
              <span className="state-summary-tick">
                TICK {String(tick).padStart(2, '0')}
              </span>
            )}
          </div>
        </div>
        {storyBlock(story)}
      </div>
    )
  }

  /*
   * The phase wins over the narration when the two disagree.
   *
   * A run that was rejected or that recovered carries a terminal phase,
   * and the phase is the authoritative account of what happened to the
   * run, so its label and tone are used rather than the tick's.
   */
  const phaseIsTerminal =
    phase.kind === 'rejected' || phase.kind === 'completed'

  return (
    <div
      className={`status-banner status-banner-${
        phaseIsTerminal ? phaseTone(phase) : narration.tone
      }`}
    >
      <div className="status-banner-verdict">
        <div className="status-banner-line">
          <span className="status-banner-chip">
            {phaseIsTerminal ? phaseLabel(phase) : narration.label}
          </span>
          <span className="status-banner-headline">{narration.headline}</span>
          {tick !== null && (
            <span className="state-summary-tick">
              TICK {String(tick).padStart(2, '0')}
            </span>
          )}
        </div>
      </div>

      {storyBlock(story)}

      {/*
       * The wait chain.
       *
       * The headline says what happened. These steps say who is waiting
       * for what, left to right in one pass, and they match the
       * relationships the edges show in the field below, so the words and
       * the picture say the same thing.
       */}
      {narration.chain.length > 0 && (
        <ol className="status-chain" aria-label="Who is waiting for what">
          {narration.chain.map((step, index) => (
            <li
              key={`${step.requester}-${step.resource}-${index}`}
              className={step.cyclic ? 'chain-step cyclic' : 'chain-step'}
            >
              <span className="chain-requester">
                {jobNames[step.requester] ?? step.requester}
              </span>
              <span className="chain-arrow" aria-hidden="true">
                →
              </span>
              <span className="chain-resource">
                {resourceNames[step.resource] ?? step.resource}
              </span>
              {step.holder && (
                <>
                  <span className="chain-arrow" aria-hidden="true">
                    →
                  </span>
                  <span className="chain-holder">
                    {jobNames[step.holder] ?? step.holder}
                  </span>
                </>
              )}
            </li>
          ))}
        </ol>
      )}
    </div>
  )
}
