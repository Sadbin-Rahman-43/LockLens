/**
 * LockLens — the deadlock investigation workbench.
 *
 * The screen is one fixed frame. Nothing scrolls the page: the map fills
 * the middle, the controls sit down the left, the evidence sits down the
 * right, and the transport sits in a dock along the bottom.
 *
 * The layout, in one grid:
 *
 *   header   — identity, the view switch, the workload, the run action
 *   left     — the policy and the display switches
 *   map      — the status banner, the field, and the legend under it
 *   right    — what is happening, the selected node, and the tabbed panels
 *   dock     — the transport, and the event timeline when it is opened
 *
 * The rule the whole thing is built around: the viewer should never have
 * to scroll to find out what is going on. The map is the subject and the
 * chrome around it is quiet, so the status banner says what the current
 * tick means in words, the nodes carry their state on the card, and the
 * legend explains the drawing. The map itself is only ever one screen
 * away.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  comparePolicies,
  getVersion,
  listVersions,
  runWorkload,
} from './api'
import { Playback, type PlaybackState } from './playback'
import {
  countCycleEdges,
  findCycleFrame,
  parseCycle,
  parseCycleResources,
} from './layout'
import { narrate } from './narrate'
import { tellTickStory } from './tickstory'
import {
  deriveRunPhase,
  phaseBadgeClass,
  phaseLabel,
  type RunPhase,
} from './runphase'
import type {
  Comparison,
  Incident,
  Policy,
  RecoveryAction,
  RunEvidence,
  RunResponse,
  VersionDetail,
  VersionSummary,
} from './types'
import { policyShortName } from './format'
import { ServiceMap } from './components/ServiceMap'
import { MapFilterRail } from './components/MapFilterRail'
import { WaitForGraph } from './components/WaitForGraph'
import { Transport } from './components/Transport'
import { EventOverlay } from './components/EventOverlay'
import { StatusBanner } from './components/StatusBanner'
import { InspectorRail } from './components/InspectorRail'
import { Legend } from './components/Legend'

const POLICIES: Policy[] = [
  'unrestricted',
  'prevention',
  'preemption',
  'detect_recover',
]

const INITIAL_PLAYBACK: PlaybackState = {
  tick: 1,
  playing: false,
  speed: 1,
  total: 1,
  finished: false,
  started: false,
  playedFromStart: false,
}

/**
 * The narrowest the map is allowed to get.
 *
 * Below this the cards stop being readable at a comfortable zoom, so the
 * rail is closed rather than the map being squeezed.
 *
 * At 1280px the map gets 1280 - 288 - 320 = 672px with both rails open, so
 * an ordinary laptop keeps both panels rather than losing the inspector.
 */
const MAP_MIN_WIDTH = 640

/**
 * The width of each rail when it is open.
 *
 * These are the widths the grid gives the rails, so they are what decides
 * how much room is left for the map. They are wider than they used to be
 * because the type inside them is larger and the text is shorter: a rail
 * that holds less can afford to be narrow, and a rail that holds big
 * words needs room for them.
 */
const RAIL_LEFT = 288
const RAIL_RIGHT = 344

export default function App() {
  const [versions, setVersions] = useState<VersionSummary[]>([])
  const [versionId, setVersionId] = useState<string>('')
  const [detail, setDetail] = useState<VersionDetail | null>(null)
  const [policy, setPolicy] = useState<Policy>('unrestricted')
  const [run, setRun] = useState<RunResponse | null>(null)
  const [evidence, setEvidence] = useState<RunEvidence | null>(null)
  const [comparison, setComparison] = useState<Comparison | null>(null)
  const [playback, setPlayback] = useState<PlaybackState>(INITIAL_PLAYBACK)
  /*
   * Whether the run has been parked on the frame that tells its story.
   *
   * The parking happens once per run, when the playback finishes. Without
   * this, every time the transport reached the end of the stream it would
   * pull the viewer back to the story frame, so playing on from near the
   * end would snap back and never appear to move.
   */
  const parkedOnStory = useRef(false)
  const [busy, setBusy] = useState(false)
  const [, setLoadingWorkload] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [view, setView] = useState<'topology' | 'graph'>('topology')

  /*
   * The two display switches.
   *
   * Emphasis dims what is not part of the conflict; hiding removes it.
   * They are independent, so a viewer can have the context without the
   * competition, or neither.
   */
  const [emphasis, setEmphasis] = useState(true)
  const [hideUnrelated] = useState(false)
  const [showIdle, setShowIdle] = useState(true)
  const [selectedNode, setSelectedNode] = useState<string | null>(null)

  /*
   * The nodes the viewer has picked out of the event list.
   *
   * The map marks them so a line of the event list can be traced to the
   * graph it happened in. The list is cleared when the overlay closes.
   */
  const [highlightedNodes, setHighlightedNodes] = useState<string[]>([])

  /*
   * The rails.
   *
   * They start closed on a narrow screen so the map is never squeezed, and
   * the viewer can open either one. A rail the viewer has opened stays
   * open until they close it, so the automatic rule never fights the
   * person using it.
   */
  const [leftCollapsed, setLeftCollapsed] = useState(false)
  const [rightCollapsed, setRightCollapsed] = useState(false)
  /*
   * Whether the viewer has taken charge of a rail.
   *
   * The choice is remembered per rail, not once for both. Closing the
   * right rail by hand says nothing about the left one, so the automatic
   * rule keeps running for the rail the viewer has not touched.
   */
  const [leftManual, setLeftManual] = useState(false)
  const [rightManual, setRightManual] = useState(false)

  const playbackRef = useRef<Playback | null>(null)
  const shellRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    listVersions()
      .then((items) => {
        setVersions(items)
        if (items.length > 0) setVersionId(items[0].id)
        else setLoadingWorkload(false)
      })
      .catch((err: Error) => {
        setError(err.message)
        setLoadingWorkload(false)
      })
  }, [])

  useEffect(() => {
    if (!versionId) return
    setLoadingWorkload(true)
    getVersion(versionId)
      .then((value) => {
        setDetail(value)
        setLoadingWorkload(false)
      })
      .catch((err: Error) => {
        setError(err.message)
        setLoadingWorkload(false)
      })
  }, [versionId])

  /*
   * Rebuild the transport whenever a new run arrives.
   *
   * A new run is played back from the first tick, so the viewer watches
   * the cluster move rather than being dropped onto the outcome with
   * nothing having happened. The engine produced the whole run already;
   * this is the player taking it from the top.
   */
  const incident: Incident | null = evidence?.incidents?.[0] ?? null
  const actions: RecoveryAction[] = evidence?.recovery_actions ?? []

  useEffect(() => {
    playbackRef.current?.dispose()
    const total = run?.snapshots.length ?? 1
    const transport = new Playback(total)
    playbackRef.current = transport
    const unsubscribe = transport.subscribe(setPlayback)
    // A new run has not been parked on its story frame yet.
    parkedOnStory.current = false
    if (run) {
      transport.restart()
    }
    return () => {
      unsubscribe()
      transport.dispose()
      playbackRef.current = null
    }
  }, [run])

  /**
   * The tick worth showing first.
   *
   * A frozen run is only interesting at the frame where the cycle is
   * actually visible, so that is where the visualization lands. A run that
   * completed is interesting at its last tick, where the finished jobs and
   * the released locks are visible. Landing on tick 1 would show an empty
   * field and hide the outcome the user just asked for.
   *
   * The detection tick is not always that frame. Under detect-and-recover
   * the engine records the incident and cancels the victim in the same
   * step, so the snapshot at the detection tick is already recovered and
   * holds no wait edges. The frame that shows the cycle is located from
   * the data instead of assumed.
   */
  const focusTick = useMemo(() => {
    const snapshots = run?.snapshots ?? []
    if (snapshots.length === 0) return 1

    if (incident && incident.detected_tick > 0) {
      const cycle = parseCycle(incident.cycle)
      const visible = findCycleFrame(
        snapshots,
        cycle,
        incident.detected_tick,
      )
      if (visible !== null) return visible
      return Math.min(incident.detected_tick, snapshots.length)
    }
    return snapshots.length
  }, [run, incident])

  /*
   * Land on the tick that tells the story: the detection tick for a frozen
   * run, otherwise the final tick.
   *
   * The seek happens when the run arrives, so that the outcome is what
   * the viewer is looking at before they press play, and it happens once
   * more when a playback that started at the beginning has run out.
   *
   * A playback that was resumed part way through is left where it ended.
   * The viewer pressed play from a tick they had chosen, and moving them
   * off it when the stream ran out would undo the step they had just
   * watched — which reads as the transport refusing to move.
   *
   * The transport's own state is read here rather than the state this
   * component holds. The copy in the component is a frame behind the
   * transport, so a guard written against it can be looking at a frame
   * that has already gone by.
   */
  useEffect(() => {
    if (!run || !evidence) return
    const transport = playbackRef.current
    if (!transport) return
    const state = transport.getState()
    if (state.playing) return
    if (!state.finished) return
    /*
     * Only a playback that was watched through from the beginning parks
     * on the story frame. One that was resumed part way along is left
     * where it stopped, because the viewer chose that tick.
     */
    if (!state.playedFromStart) return
    if (parkedOnStory.current) return
    /*
     * The park never moves the viewer backwards.
     *
     * The story frame is often a tick or two before the end of the
     * stream, so parking there after the run has played out would pull
     * the viewer off the last frame they had just watched. That reads as
     * the transport refusing to move.
     */
    if (focusTick < state.tick) return
    parkedOnStory.current = true
    transport.seek(focusTick)
  }, [
    run,
    evidence,
    focusTick,
    playback.playing,
    playback.finished,
    playback.playedFromStart,
  ])

  /**
   * Keep the map wide enough to read.
   *
   * The map is the subject, so it is not allowed to be squeezed into a
   * column. When the window cannot give it the room it needs, the right
   * rail closes first — it is the secondary panel — and the left rail
   * follows at the same threshold.
   *
   * The rule is per rail. Once the viewer has taken charge of one, the
   * automatic rule leaves that rail alone and keeps managing the other.
   */
  useEffect(() => {
    const shell = shellRef.current
    if (!shell) return

    const applyWidth = () => {
      const width = shell.clientWidth
      /*
       * The two rails are open at the same time in the normal case, so the
       * space left for the map is the window minus both of them.
       *
       * The map is never allowed to fall below the width its cards need,
       * so the rule is expressed in terms of what is left over for it.
       */
      const bothOpen = width - RAIL_LEFT - RAIL_RIGHT

      /*
       * Both rails close at the same threshold.
       *
       * The right rail is the secondary panel, so it is the first thing to
       * go, but the left rail follows immediately after: it holds only the
       * policy and the legend, and the map matters more than either.
       *
       * Closing both at once means the screen has one arrangement below
       * the threshold and another above it, rather than three. At 1280px
       * the map is 712px, comfortably over the minimum, so an ordinary
       * laptop keeps both panels.
       */
      if (!rightManual) {
        setRightCollapsed(bothOpen < MAP_MIN_WIDTH)
      }
      if (!leftManual) {
        setLeftCollapsed(bothOpen < MAP_MIN_WIDTH)
      }
    }

    applyWidth()
    const observer = new ResizeObserver(applyWidth)
    observer.observe(shell)
    return () => observer.disconnect()
  }, [leftManual, rightManual])

  /*
   * The initial rail state, from the width of the window.
   *
   * This runs once, before the viewer has touched anything, so the screen
   * opens in a sensible arrangement rather than one the viewer has to fix.
   * It uses the same threshold as the resize rule, so the screen does not
   * start in a different arrangement from the one it settles into.
   */
  useEffect(() => {
    const width = window.innerWidth
    const bothOpen = width - RAIL_LEFT - RAIL_RIGHT
    setRightCollapsed(bothOpen < MAP_MIN_WIDTH)
    // The left rail closes at the same threshold as the right one, so the
    // two rails always move together and the map is never given more room
    // than it needs.
    setLeftCollapsed(bothOpen < MAP_MIN_WIDTH)
  }, [])

  const jobIds = useMemo(
    () => (detail?.jobs ?? []).map((job) => job.id),
    [detail],
  )
  const resourceIds = useMemo(
    () => (detail?.resources ?? []).map((resource) => resource.id),
    [detail],
  )
  const resourceNames = useMemo(() => {
    const map: Record<string, string> = {}
    for (const resource of detail?.resources ?? []) map[resource.id] = resource.name
    return map
  }, [detail])

  // Resource kind drives the glyph shown on the resource card.
  const resourceKinds = useMemo(() => {
    const map: Record<string, string> = {}
    for (const resource of detail?.resources ?? []) map[resource.id] = resource.kind
    return map
  }, [detail])

  // Display names, so the canvas can say "Replica EU" rather than "replica-eu".
  const jobNames = useMemo(() => {
    const map: Record<string, string> = {}
    for (const job of detail?.jobs ?? []) map[job.id] = job.name
    return map
  }, [detail])

  const snapshot = useMemo(() => {
    if (!run || run.snapshots.length === 0) return null
    const index = Math.min(playback.tick, run.snapshots.length) - 1
    return run.snapshots[index] ?? null
  }, [run, playback.tick])

  const cycle = useMemo(() => {
    if (!incident) return []
    // The engine records the cycle as a closed chain, repeating the first
    // job at the end. The repeat is dropped so no job is drawn twice.
    return parseCycle(incident.cycle)
  }, [incident])

  // The cycle is only marked where the frame actually shows it. Before the
  // deadlock formed the jobs had not yet formed it, so highlighting them
  // would show a conclusion the run had not reached, and after a recovery
  // the waits are gone again.
  const visibleCycle = useMemo(() => {
    if (!snapshot || cycle.length === 0) return []
    // A frame shows the cycle when it carries the edges between its
    // members. The engine forms a cycle from the live wait graph, so a
    // frame may carry part of the loop rather than all of it.
    return countCycleEdges(snapshot, cycle) > 0 ? cycle : []
  }, [snapshot, cycle])

  /*
   * The locks the run as a whole contends for.
   *
   * The map draws the locks the run fights over in the middle of the
   * picture and the rest out at the edge. Which locks those are is
   * decided here, from the whole run, because a lock that moved between
   * the two every time the conflict reached it would never stay in one
   * place — and a viewer has to be able to follow the same lock through
   * the run.
   *
   * Where the run recorded an incident, the locks it names are the ones
   * the deadlock was over, and those are the ones that belong in the
   * middle. A lock that was waited on once, in passing, is not one of
   * them: it belongs at the edge with the rest of the context.
   */
  const contendedResourceIds = useMemo(() => {
    if (incident?.cycle_resources) {
      // The engine stores these as a JSON string, so they are parsed the
      // same way the cycle is. Splitting on commas would leave the quotes
      // attached to every id and none of them would match a lock.
      const named = parseCycleResources(incident.cycle_resources)
      if (named.length > 0) return named
    }

    const ids: string[] = []
    for (const item of run?.snapshots ?? []) {
      for (const edge of item.wait_edges) {
        if (!ids.includes(edge.resource_id)) ids.push(edge.resource_id)
      }
    }
    return ids
  }, [run, incident])

  /*
   * The phase of the run.
   *
   * One derivation, read by the badge, the banner and the inspector, so
   * the three can never tell the viewer three different stories.
   */
  const phase: RunPhase = useMemo(
    () => deriveRunPhase({ run, incident, actions }),
    [run, incident, actions],
  )

  /*
   * The recorded incident, described to the narrator.
   *
   * Under detect-and-recover the engine breaks the cycle in the same tick
   * it detects it, so the detection-tick frame no longer holds the loop
   * and the deadlock would never be narrated. The recorded cycle is
   * passed in so the deadlock can be told at the tick it happened.
   */
  const incidentContext = useMemo(() => {
    if (!incident || cycle.length < 2) return null
    const recovery = actions.find((action) => action.kind === 'recovery')
    return {
      cycle,
      detectedTick: incident.detected_tick,
      victim: recovery?.victim_job_id ?? null,
    }
  }, [incident, cycle, actions])

  /*
   * The narration for the current tick.
   *
   * It is derived here rather than inside the map, because the status
   * banner and the inspector both need it and they must never disagree
   * about what the tick means.
   */
  const narration = useMemo(
    () =>
      snapshot
        ? narrate(snapshot, resourceNames, jobNames, incidentContext)
        : null,
    [snapshot, resourceNames, jobNames, incidentContext],
  )

  /*
   * The account of what happened on this tick.
   *
   * The narration says what the cluster's state IS; this says what
   * HAPPENED on the tick being looked at. The two are different questions,
   * and a viewer scrubbing the timeline needs the second one answered.
   */
  const tickStory = useMemo(
    () =>
      snapshot ? tellTickStory(snapshot, jobNames, resourceNames) : null,
    [snapshot, jobNames, resourceNames],
  )

  const handleRun = useCallback(async () => {
    if (!versionId) return
    setBusy(true)
    setError(null)
    try {
      const result = await runWorkload(versionId, policy)
      setComparison(null)
      const detailResponse = await fetch(`/api/runs/${result.run_id}`).then((r) =>
        r.json(),
      )
      // The evidence is published before the run so both land in the same
      // render. The visualization then opens directly on the tick that tells
      // the story instead of flicking away from tick 1.
      setEvidence(detailResponse as RunEvidence)
      setRun(result)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }, [versionId, policy])

  const handleCompare = useCallback(async () => {
    if (!versionId) return
    setBusy(true)
    setError(null)
    try {
      const result = await comparePolicies(versionId)
      setComparison(result)
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setBusy(false)
    }
  }, [versionId])

  /*
   * The transport controls.
   *
   * The transport is read from the ref inside each callback rather than
   * captured at render time. It is replaced whenever a new run arrives,
   * and a callback that held on to the one it was given would be
   * talking to a transport that is no longer on the screen.
   */
  const toggle = useCallback(() => playbackRef.current?.toggle(), [])
  const stepForward = useCallback(() => playbackRef.current?.stepForward(), [])
  const stepBack = useCallback(() => playbackRef.current?.stepBack(), [])
  const seek = useCallback((tick: number) => playbackRef.current?.seek(tick), [])
  const setSpeed = useCallback(
    (speed: number) => playbackRef.current?.setSpeed(speed),
    [],
  )

  /*
   * Selecting a node opens the inspector.
   *
   * The panel the viewer just asked for should appear, so a selection
   * brings the right rail back even when it had been closed.
   *
   * Opening it must not squeeze the map below the width it needs, though.
   * When the window is too narrow for both rails and a readable map, the
   * left rail gives way instead: the map is the subject, and the left
   * rail holds only the policy and the legend.
   */
  const handleSelect = useCallback((nodeId: string | null) => {
    setSelectedNode(nodeId)
    if (!nodeId) return

    const shell = shellRef.current
    const width = shell?.clientWidth ?? window.innerWidth
    const mapWithBoth = width - RAIL_LEFT - RAIL_RIGHT
    const mapWithRight = width - RAIL_RIGHT

    if (mapWithBoth >= MAP_MIN_WIDTH) {
      setRightCollapsed(false)
      return
    }

    // The map cannot have both rails, so the left one steps aside.
    setLeftCollapsed(true)
    if (mapWithRight >= MAP_MIN_WIDTH) setRightCollapsed(false)
  }, [])

  /*
   * Opening or closing a rail by hand takes that rail out of the
   * automatic rule's hands, so the window being resized never undoes the
   * choice. The other rail keeps its own rule.
   */
  const toggleLeft = useCallback(() => {
    setLeftManual(true)
    setLeftCollapsed((value) => !value)
  }, [])

  const toggleRight = useCallback(() => {
    setRightManual(true)
    setRightCollapsed((value) => !value)
  }, [])

  return (
    <div
      className="console"
      ref={shellRef}
      data-left={leftCollapsed ? 'collapsed' : 'open'}
      data-right={rightCollapsed ? 'collapsed' : 'open'}
    >
      {/* ---------------------------------------------------------- */}
      {/* The header                                                  */}
      {/* ---------------------------------------------------------- */}
      <header className="console-header">
        <div className="console-brand">
          <span className="console-brand-mark" aria-hidden="true">
            <svg viewBox="0 0 32 32">
              <rect x="4" y="4" width="10" height="10" rx="2.5" />
              <rect x="18" y="18" width="10" height="10" rx="2.5" />
              <path d="M 14 9 h 5 a 4 4 0 0 1 4 4 v 5" />
              <circle cx="23" cy="9" r="2.4" />
            </svg>
          </span>
          <h1>LockLens</h1>
        </div>

        <nav className="console-tabs" aria-label="Views">
          <button
            className={view === 'topology' ? 'console-tab active' : 'console-tab'}
            onClick={() => setView('topology')}
            aria-pressed={view === 'topology'}
          >
            Topology
          </button>
          <button
            className={view === 'graph' ? 'console-tab active' : 'console-tab'}
            onClick={() => setView('graph')}
            aria-pressed={view === 'graph'}
          >
            Wait-for graph
          </button>
        </nav>

        <div className="console-header-actions">
          <label className="field field-inline">
            <span className="field-label">Workload</span>
            <select
              className="select"
              value={versionId}
              onChange={(event) => {
                setVersionId(event.target.value)
                setRun(null)
                setEvidence(null)
                setComparison(null)
              }}
              disabled={versions.length === 0}
              aria-label="Saved workload"
            >
              {versions.map((version) => (
                <option key={version.id} value={version.id}>
                  {version.name}
                </option>
              ))}
            </select>
          </label>

          <button
            className="primary"
            onClick={handleRun}
            disabled={busy || !versionId}
          >
            {busy ? 'Running…' : 'Run simulation'}
          </button>
        </div>
      </header>

      {error && (
        <div className="console-error" role="alert">
          {error}
        </div>
      )}

      {/* ---------------------------------------------------------- */}
      {/* The left rail                                                */}
      {/* ---------------------------------------------------------- */}
      <aside
        className={
          leftCollapsed
            ? 'console-rail console-rail-left console-rail-collapsed'
            : 'console-rail console-rail-left'
        }
        aria-label="Map controls"
      >
        {leftCollapsed ? (
          <button
            className="rail-handle"
            onClick={toggleLeft}
            title="Open the controls"
            aria-label="Open the controls"
          >
            <span aria-hidden="true">›</span>
          </button>
        ) : (
          <>
            <MapFilterRail
              policies={POLICIES}
              policy={policy}
              onPolicyChange={setPolicy}
              emphasis={emphasis}
              onEmphasisChange={setEmphasis}
              showIdle={showIdle}
              onShowIdleChange={setShowIdle}
            />
            <button
              className="rail-handle"
              onClick={toggleLeft}
              title="Hide the controls"
              aria-label="Hide the controls"
            >
              <span aria-hidden="true">‹</span>
            </button>
          </>
        )}
      </aside>

      {/* ---------------------------------------------------------- */}
      {/* The map                                                      */}
      {/* ---------------------------------------------------------- */}
      <main className="console-map" aria-label="Visualization workspace">
        <StatusBanner
          narration={narration}
          jobNames={jobNames}
          resourceNames={resourceNames}
          tick={snapshot?.tick ?? null}
          phase={phase}
          story={tickStory}
        />

        {/*
         * The map field.
         *
         * The event overlay lives inside it, floating over the canvas, so
         * opening the event list never takes the map's height and never
         * moves the topology.
         */}
        <div className="map-field-wrap">
          {view === 'topology' ? (
            <ServiceMap
              snapshot={snapshot}
              resourceIds={resourceIds}
              resourceNames={resourceNames}
              resourceKinds={resourceKinds}
              jobNames={jobNames}
              cycle={visibleCycle}
              focusOnly={hideUnrelated}
              showIdle={showIdle}
              emphasis={emphasis}
              hideUnrelated={hideUnrelated}
              selected={selectedNode}
              highlighted={highlightedNodes}
              contendedResourceIds={contendedResourceIds}
              incident={incidentContext}
              onSelect={handleSelect}
            />
          ) : (
          <WaitForGraph
            snapshot={snapshot}
            jobIds={jobIds}
            jobNames={jobNames}
            cycle={visibleCycle}
            emphasis={emphasis}
            hideUnrelated={hideUnrelated}
            selected={selectedNode}
            onSelect={handleSelect}
          />
          )}

          {/*
           * The event overlay.
           *
           * It floats over the canvas, closed by default, so the map has
           * the whole field until the viewer asks for the history.
           */}
          <EventOverlay
            snapshot={snapshot}
            snapshots={run?.snapshots ?? []}
            currentTick={playback.tick}
            onSelectTick={seek}
            jobNames={jobNames}
            resourceNames={resourceNames}
            onHighlight={setHighlightedNodes}
          />
        </div>

        {/*
         * The legend lives under the field.
         *
         * It belongs to the drawing rather than to the controls, so it
         * sits with the picture and is there whichever way the rails are
         * folded. It is a strip of six short words rather than a list of
         * sentences.
         */}
        <div className="map-toolbar">
          <div className="map-toolbar-top">
            <span className="map-tick">
              {run
                ? `${run.ticks} ticks · ${run.steps_executed} steps`
                : 'No simulation loaded'}
            </span>
            <div className="map-toolbar-right">
              {run && (
                <>
                  <span className="badge">{policyShortName(run.policy)}</span>
                  <span className={phaseBadgeClass(phase)}>
                    {phaseLabel(phase).toUpperCase()}
                  </span>
                </>
              )}
            </div>
          </div>
          <div className="map-toolbar-legend">
            <Legend layout="strip" />
          </div>
        </div>
      </main>

      {/* ---------------------------------------------------------- */}
      {/* The right rail                                               */}
      {/* ---------------------------------------------------------- */}
      <aside
        className={
          rightCollapsed
            ? 'console-rail console-rail-right console-rail-collapsed'
            : 'console-rail console-rail-right'
        }
        aria-label="Inspector"
      >
        {rightCollapsed ? (
          <button
            className="rail-handle"
            onClick={toggleRight}
            title="Open the inspector"
            aria-label="Open the inspector"
          >
            <span aria-hidden="true">‹</span>
          </button>
        ) : (
          <>
            <InspectorRail
              snapshot={snapshot}
              narration={narration}
              run={run}
              incident={incident}
              actions={actions}
              comparison={comparison}
              jobNames={jobNames}
              resourceNames={resourceNames}
              resourceKinds={resourceKinds}
              selected={selectedNode}
              onSelect={handleSelect}
              onCompare={handleCompare}
              busy={busy}
              compareDisabled={!versionId}
            />
            <button
              className="rail-handle"
              onClick={toggleRight}
              title="Hide the inspector"
              aria-label="Hide the inspector"
            >
              <span aria-hidden="true">›</span>
            </button>
          </>
        )}
      </aside>

      {/* ---------------------------------------------------------- */}
      {/* The dock                                                     */}
      {/* ---------------------------------------------------------- */}
      <div className="console-dock">
        <Transport
          state={playback}
          onToggle={toggle}
          onStepForward={stepForward}
          onStepBack={stepBack}
          onSeek={seek}
          onSpeed={setSpeed}
          disabled={!run}
        />
      </div>
    </div>
  )
}
