/**
 * LockLens — the deadlock investigation workbench.
 *
 * The screen is one fixed frame with three panes:
 *
 *   header   — identity, the view switch, the workload, the policy, the
 *              filters, the run action and the outcome pill
 *   canvas   — the map field and the legend under it. Nothing floats over
 *              it except the zoom pill in its corner
 *   inspector— the docked sidebar: the event stream, the node inspector,
 *              the incident and the comparison
 *   dock     — the transport and the timeline, spanning the full width
 *
 * The rule the whole thing is built around: the viewer should never have to
 * scroll to find out what is going on, and nothing should ever cover the
 * map. The event history used to float over the canvas; it is now the first
 * tab of the docked sidebar, so it can never hide a node.
 *
 * ## One tick total
 *
 * The engine's `run.ticks` counter and the number of recorded frames
 * disagree by one: the engine increments its tick and records a snapshot
 * per instruction, and the finalisation leaves the counter one ahead of the
 * last frame. So the number the viewer sees comes from
 * `run.snapshots.length` — the frames that actually exist — and every
 * readout in the interface uses it. The counter reads `T03 / 20`, not
 * `T03 / 21`.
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
} from './layout'
import { narrate } from './narrate'
import {
  deriveRunPhase,
  phaseLabel,
  phaseTone,
  type RunPhase,
} from './runphase'
import { formatTick } from './tickformat'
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
import { POLICY_HINTS, policyShortName } from './format'
import { ServiceMap } from './components/ServiceMap'
import { WaitForGraph } from './components/WaitForGraph'
import { Transport } from './components/Transport'
import { Legend } from './components/Legend'
import {
  InspectorSidebar,
  type InspectorTab,
} from './components/InspectorSidebar'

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
 * The width of the inspector sidebar.
 *
 * It is resizable, and this is the range it is resized within. A narrower
 * sidebar cannot hold the four counters without them wrapping, and a wider
 * one takes room from the map, which is the subject.
 */
const INSPECTOR_MIN = 340
const INSPECTOR_MAX = 380
const INSPECTOR_DEFAULT = 360

/**
 * The narrowest the canvas is allowed to get.
 *
 * Below this the cards stop being readable at a comfortable zoom, so the
 * inspector is closed rather than the map being squeezed. The canvas is
 * the subject of the screen, and it wins.
 */
const CANVAS_MIN_WIDTH = 420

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
   * graph it happened in.
   */
  const [highlightedNodes, setHighlightedNodes] = useState<string[]>([])

  /*
   * The inspector.
   *
   * The sidebar is docked and it has four tabs. The tab is part of the
   * shell rather than of the sidebar, because clicking a node on the map
   * has to be able to open the Node tab — the sidebar cannot know that
   * the map was clicked.
   */
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('events')
  const [inspectorOpen, setInspectorOpen] = useState(true)
  const [eventScope, setEventScope] = useState<'tick' | 'run'>('tick')
  const [filtersOpen, setFiltersOpen] = useState(false)

  /*
   * The width of the inspector.
   *
   * It is a number rather than a class because it is dragged. The handle
   * writes to it, and it is applied to the shell as a custom property so
   * the grid can use it.
   */
  const [inspectorWidth, setInspectorWidth] = useState(INSPECTOR_DEFAULT)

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

  /*
   * The number of frames the run actually recorded.
   *
   * This is the single source of truth for the tick total. The engine's own
   * counter is one ahead of it on a frozen run, and the viewer is shown
   * the frames that exist.
   */
  const totalTicks = run?.snapshots.length ?? 0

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
     * stream, so parking there after the run has played out would pull the
     * viewer off the last frame they had just watched. That reads as the
     * transport refusing to move.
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

  /*
   * Keep the canvas wide enough to read.
   *
   * The canvas is the subject, so it is not allowed to be squeezed into a
   * column. When the window cannot give it the room it needs, the
   * inspector closes — it is the secondary panel.
   *
   * A viewer who has opened the inspector by hand keeps it: the automatic
   * rule never fights the person using the workbench.
   */
  const [inspectorManual, setInspectorManual] = useState(false)

  useEffect(() => {
    const shell = shellRef.current
    if (!shell) return
    if (inspectorManual) return

    const applyWidth = () => {
      const width = shell.clientWidth
      setInspectorOpen(width - inspectorWidth >= CANVAS_MIN_WIDTH)
    }

    applyWidth()
    const observer = new ResizeObserver(applyWidth)
    observer.observe(shell)
    return () => observer.disconnect()
  }, [inspectorManual, inspectorWidth])

  /*
   * The initial inspector state, from the width of the window.
   *
   * This runs once, before the viewer has touched anything, so the screen
   * opens in a sensible arrangement rather than one the viewer has to fix.
   */
  useEffect(() => {
    const width = window.innerWidth
    setInspectorOpen(width - INSPECTOR_DEFAULT >= CANVAS_MIN_WIDTH)
  }, [])

  const resourceIds = useMemo(
    () => (detail?.resources ?? []).map((resource) => resource.id),
    [detail],
  )
  const resourceNames = useMemo(() => {
    const map: Record<string, string> = {}
    for (const resource of detail?.resources ?? []) map[resource.id] = resource.name
    return map
  }, [detail])

  // Resource kind drives the tier a lock is drawn in.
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
   * The locks each job held at some point in the run.
   *
   * These are the structural edges — the architecture of the cluster — and
   * they are drawn faintly so the wiring is visible from the first frame,
   * before any lock is contested.
   */
  const structuralHolds = useMemo(() => {
    const holds: Record<string, string[]> = {}
    for (const item of run?.snapshots ?? []) {
      for (const job of item.jobs) {
        for (const resourceId of job.holding) {
          const list = holds[job.job_id] ?? []
          if (!list.includes(resourceId)) list.push(resourceId)
          holds[job.job_id] = list
        }
      }
    }
    return holds
  }, [run])

  /*
   * The phase of the run.
   *
   * One derivation, read by the outcome pill, the status line and the
   * inspector, so the three can never tell the viewer three different
   * stories.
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
   * It is derived here rather than inside the map, because the status line
   * and the inspector both need it and they must never disagree about what
   * the tick means.
   */
  const narration = useMemo(
    () =>
      snapshot
        ? narrate(snapshot, resourceNames, jobNames, incidentContext)
        : null,
    [snapshot, resourceNames, jobNames, incidentContext],
  )

  /*
   * The run outcome.
   *
   * A single pill that names the outcome and the tick it happened on, so a
   * bare "DEADLOCK" badge is never sitting next to a tick counter with
   * nothing to say which tick it referred to.
   *
   * It is a button: clicking it seeks to the detection tick and opens the
   * Incident tab, which is where the breakdown of the cycle lives.
   */
  const outcome = useMemo(() => {
    if (!run) return null

    const label = phaseLabel(phase).toUpperCase()
    const tone = phaseTone(phase)

    if (phase.kind === 'deadlocked' || phase.kind === 'recovering') {
      const at =
        phase.detectedTick > 0 ? ` @ ${formatTick(phase.detectedTick)}` : ''
      return {
        text: `Run Outcome: ${label}${at}`,
        tone,
        tick: phase.detectedTick || null,
      }
    }
    if (phase.kind === 'recovered') {
      const at =
        phase.detectedTick > 0 ? ` @ ${formatTick(phase.detectedTick)}` : ''
      return {
        text: `Run Outcome: ${label}${at}`,
        tone,
        tick: phase.detectedTick || null,
      }
    }

    return { text: `Run Outcome: ${label}`, tone, tick: null }
  }, [run, phase])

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
   * Selecting a node opens the Node tab of the inspector.
   *
   * The panel the viewer just asked for should appear, so a selection
   * brings the inspector back even when it had been closed, and switches
   * the sidebar to the tab that answers the question they asked by
   * clicking.
   */
  const handleSelect = useCallback((nodeId: string | null) => {
    setSelectedNode(nodeId)
    if (!nodeId) return
    setInspectorTab('node')
    setInspectorOpen(true)
    setInspectorManual(true)
  }, [])

  /*
   * The outcome pill.
   *
   * Clicking it seeks to the tick the deadlock was detected on and opens
   * the Incident tab, so the viewer lands on the breakdown that explains
   * it rather than having to find it.
   */
  const goToOutcome = useCallback(() => {
    if (!outcome?.tick) return
    seek(outcome.tick)
    setInspectorTab('incident')
    setInspectorOpen(true)
    setInspectorManual(true)
  }, [outcome, seek])

  /*
   * The inspector toggle.
   *
   * A viewer who opens or closes the inspector by hand takes it out of the
   * automatic rule's hands, so the window being resized never undoes the
   * choice.
   */
  const toggleInspector = useCallback(() => {
    setInspectorManual(true)
    setInspectorOpen((value) => !value)
  }, [])

  /*
   * The resize handle.
   *
   * The width is written to a custom property on the shell, so the grid
   * uses the same number the handle is showing. The pointer capture keeps
   * the drag alive when the pointer leaves the handle.
   */
  const startResize = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault()
    const shell = shellRef.current
    if (!shell) return

    const startX = event.clientX
    const startWidth = inspectorWidth
    const target = event.currentTarget
    target.setPointerCapture(event.pointerId)

    const onMove = (move: PointerEvent) => {
      // The inspector is on the right, so dragging left makes it wider.
      const next = startWidth - (move.clientX - startX)
      setInspectorWidth(
        Math.min(INSPECTOR_MAX, Math.max(INSPECTOR_MIN, Math.round(next))),
      )
    }
    const onUp = () => {
      target.releasePointerCapture(event.pointerId)
      target.removeEventListener('pointermove', onMove)
      target.removeEventListener('pointerup', onUp)
    }
    target.addEventListener('pointermove', onMove)
    target.addEventListener('pointerup', onUp)
  }, [inspectorWidth])

  /*
   * The selected node's part of the deadlock cycle.
   */
  const selectedInCycle = Boolean(
    selectedNode && incident?.cycle.includes(selectedNode),
  )

  return (
    <div
      className="console"
      ref={shellRef}
      data-inspector={inspectorOpen ? 'open' : 'closed'}
      style={{
        ['--inspector-w' as string]: `${inspectorOpen ? inspectorWidth : 0}px`,
      }}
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

          {/*
           * The policy.
           *
           * It was a radio list down the left rail. The rail is gone — it
           * was taking a third of the width for two controls — so the
           * policy is a dropdown here. It keeps the `data-policy`
           * attribute so the audits can still find it.
           */}
          <label className="field field-inline">
            <span className="field-label">Policy</span>
            <select
              className="select"
              value={policy}
              onChange={(event) => setPolicy(event.target.value as Policy)}
              disabled={busy}
              aria-label="Lock policy"
              data-policy={policy}
              title={POLICY_HINTS[policy]}
            >
              {POLICIES.map((item) => (
                <option key={item} value={item} data-policy={item}>
                  {policyShortName(item)}
                </option>
              ))}
            </select>
          </label>

          {/*
           * The filters.
           *
           * The two display switches live in a popover rather than in a
           * rail, so the canvas gets the full width of the window.
           */}
          <div className="filters">
            <button
              className={filtersOpen ? 'secondary filters-toggle active' : 'secondary filters-toggle'}
              onClick={() => setFiltersOpen((value) => !value)}
              aria-expanded={filtersOpen}
              aria-controls="filters-popover"
              title="Show the display filters"
            >
              ☰ Filters
            </button>
            {filtersOpen && (
              <div className="filters-popover" id="filters-popover">
                <div className="rail-block">
                  <h2 className="rail-title">Show</h2>
                  <div className="rail-list">
                    <RailSwitch
                      label="Emphasise the conflict"
                      checked={emphasis}
                      onChange={setEmphasis}
                    />
                    <RailSwitch
                      label="Idle locks"
                      checked={showIdle}
                      onChange={setShowIdle}
                    />
                  </div>
                </div>
              </div>
            )}
          </div>

          <button
            className="primary"
            onClick={handleRun}
            disabled={busy || !versionId}
          >
            {busy ? 'Running…' : 'Run simulation'}
          </button>

          {/*
           * The inspector toggle.
           *
           * It is a labelled button rather than a handle in the gutter,
           * because a handle with no label is a control nobody can find.
           */}
          <button
            className={inspectorOpen ? 'secondary inspector-toggle active' : 'secondary inspector-toggle'}
            onClick={toggleInspector}
            aria-expanded={inspectorOpen}
            aria-controls="inspector-panel"
            title={
              inspectorOpen ? 'Hide the inspector' : 'Show the inspector'
            }
          >
            ☰ Inspector
          </button>

          {/*
           * The outcome pill.
           *
           * It names the outcome of the run and the tick it happened on.
           * Clicking it seeks to that tick and opens the Incident tab.
           */}
          {outcome && (
            <button
              className={`outcome-pill outcome-pill-${outcome.tone}${
                outcome.tick ? ' outcome-pill-action' : ''
              }`}
              onClick={goToOutcome}
              disabled={!outcome.tick}
              title={
                outcome.tick
                  ? 'Go to the tick the run ended on'
                  : 'The outcome of the run'
              }
            >
              {outcome.text}
            </button>
          )}
        </div>
      </header>

      {error && (
        <div className="console-error" role="alert">
          {error}
        </div>
      )}

      {/* ---------------------------------------------------------- */}
      {/* The canvas                                                  */}
      {/* ---------------------------------------------------------- */}
      <main className="console-map" aria-label="Visualization workspace">
        {/*
         * The map field.
         *
         * It is a plain flex column and the only child of the canvas
         * column. Nothing floats over it except the zoom pill, which sits
         * in the corner where there is nothing to cover.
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
              incident={incidentContext}
              structuralHolds={structuralHolds}
              onSelect={handleSelect}
            />
          ) : (
            <WaitForGraph
              snapshot={snapshot}
              jobNames={jobNames}
              cycle={visibleCycle}
              emphasis={emphasis}
              hideUnrelated={hideUnrelated}
              selected={selectedNode}
              onSelect={handleSelect}
            />
          )}
        </div>

        {/*
         * The legend lives under the field.
         *
         * It belongs to the drawing rather than to the controls, so it
         * sits with the picture. It is three short clusters — the
         * entities, the states and the edges — rather than a list of
         * sentences.
         */}
        <div className="map-toolbar">
          <div className="map-toolbar-top">
            <span className="map-tick">
              {run
                ? `${totalTicks} ticks · ${run.steps_executed} steps`
                : 'No simulation loaded'}
            </span>
            <div className="map-toolbar-right">
              {run && (
                <span className="badge">{policyShortName(run.policy)}</span>
              )}
            </div>
          </div>
          <div className="map-toolbar-legend">
            <Legend layout="strip" />
          </div>
        </div>
      </main>

      {/* ---------------------------------------------------------- */}
      {/* The inspector                                               */}
      {/* ---------------------------------------------------------- */}
      <aside
        className="console-inspector"
        id="inspector-panel"
        aria-label="Inspector"
      >
        {inspectorOpen && (
          <>
            {/*
             * The resize handle.
             *
             * It is a six-pixel strip on the left edge of the sidebar. It
             * is a control, so it is a button with a name, even though it
             * is drawn as a bare strip.
             */}
            <div
              className="inspector-resize"
              onPointerDown={startResize}
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize the inspector"
              title="Drag to resize the inspector"
            />

            <InspectorSidebar
              tab={inspectorTab}
              onTabChange={setInspectorTab}
              onHide={toggleInspector}
              snapshot={snapshot}
              snapshots={run?.snapshots ?? []}
              currentTick={playback.tick}
              narration={narration}
              run={run}
              jobNames={jobNames}
              resourceNames={resourceNames}
              onSelectTick={seek}
              onHighlight={setHighlightedNodes}
              eventScope={eventScope}
              onEventScopeChange={setEventScope}
              selected={selectedNode}
              onSelect={handleSelect}
              inCycle={selectedInCycle}
              incident={incident}
              actions={actions}
              comparison={comparison}
              onCompare={handleCompare}
              busy={busy}
              compareDisabled={!versionId}
            />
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
          snapshots={run?.snapshots ?? []}
          deadlockTick={incident?.detected_tick ?? null}
        />
      </div>
    </div>
  )
}

/**
 * One of the two display switches.
 *
 * The switch is a button rather than a native checkbox, because the
 * header already uses custom controls and the two ought to look like they
 * belong together. The state is still announced: the button carries
 * `role="switch"` and `aria-checked`, so a screen reader says "on" or
 * "off" the same way it would for the checkbox it replaces.
 */
interface RailSwitchProps {
  label: string
  checked: boolean
  onChange: (checked: boolean) => void
}

function RailSwitch({ label, checked, onChange }: RailSwitchProps) {
  return (
    <div className="rail-check">
      <button
        className={checked ? 'rail-switch rail-switch-on' : 'rail-switch'}
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
      >
        <span className="rail-switch-track" aria-hidden="true">
          <span className="rail-switch-knob" />
        </span>
      </button>
      <span className="rail-check-text">{label}</span>
    </div>
  )
}
