# LockLens

An explainable deadlock investigation and recovery workbench for distributed clusters.

LockLens reproduces replication deadlocks in simulation, explains the exact circular wait,
recovers safely, and proves prevention — all on the same saved workload, with every tick
persisted as queryable evidence in SQLite.

## What it does

A distributed cluster stalls when replicas acquire shared resources in opposite orders.
LockLens models those jobs as processes running `compute`, `acquire`, `stage`, and `release`
instructions over single-instance resources, then compares four policies on one workload:

| Policy | Mechanism | Outcome on the baseline |
| --- | --- | --- |
| **Unrestricted** | No ordering constraint | Reproduces the deadlock — the cluster wedges |
| **Prevention** | Global resource ordering | Refuses the out-of-order acquire, so no cycle forms |
| **Priority preemption** | A higher-priority job takes the resource from a lower-priority holder | Resolves the conflict by sacrificing the lowest-priority replica |
| **Detection + recovery** | DFS cycle detection, then minimum-cost victim | Detects the cycle, cancels the cheapest victim, completes the run |

The evaluation question — *which policy avoided freezes with the least recomputation?* — is
answered by a single SQL query over `run_metrics` and `recovery_actions`.

## Architecture

```mermaid
flowchart TD
  Workload["Workload: jobs + resources<br/>replicas, WAL segments, disks"]
  Engine["Simulation engine<br/>deterministic, one action per tick"]
  Canvas["Live canvas<br/>jobs moving, locks held, graph animating"]
  Transport["Transport controls<br/>play / pause / step / speed / scrub"]
  Inspector["Incident inspector<br/>the cycle, the victim, the cost"]
  Compare["Policy comparison<br/>four policies side by side"]
  DB[("SQLite<br/>11 tables")]

  Workload --> Engine
  Engine --> Canvas
  Canvas --> Transport
  Transport --> Inspector
  Engine --> Compare
  Compare --> Inspector
  Engine --> DB
  DB --> Compare
```

The engine is a batch producer of per-tick snapshots; the browser is the player. That keeps
the simulation deterministic and headlessly testable while the GUI gains motion.

## The baseline workload

Three replicas replicate across a cluster and contend for three write-ahead-log segments.
They acquire the segments in opposite directions, closing the wait-for graph into a
**three-cycle**:

- `replica-eu` holds `log-1` and wants `log-3`
- `replica-us` holds `log-3` and wants `log-2`
- `replica-apac` holds `log-2` and wants `log-1`

A compactor and a monitor also run, contending for a disk group — so the graph has more
structure than a bare ring, and a blocked replica does not stall unrelated work. Priorities
differ (`replica-eu` highest, `replica-apac` lowest), which is what lets the preemption
policy visibly resolve something.

## Project layout

```
backend/
  app/
    engine.py     Deterministic engine: scheduler, mutex ledger, wait-for graph,
                  DFS detection, prevention gate, preemption, cost-based recovery
    models.py     Domain dataclasses (jobs, steps, resources, incidents, metrics)
    db.py         SQLite schema (11 tables), persistence, and migration
    main.py       FastAPI application and REST endpoints
    seed.py       Baseline cluster workload that reproduces the three-cycle
  tests/
    test_engine.py   Engine behaviour: reproduction, prevention, preemption, recovery,
                     determinism
    test_api.py      API contract, persistence, four-policy comparison
frontend/
  src/
    App.tsx                 Workbench shell: setup, run, investigate, compare
    playback.ts             Transport over the snapshot stream (testable headlessly)
    layout.ts               Pure canvas geometry: job/resource placement, edges
    components/             LiveCanvas, Transport, IncidentInspector, PolicyComparison
    api.ts                  Typed API client
    types.ts                Types mirroring the backend models
  scripts/                  Headless browser audits and captures (see Verification)
  public/                   Self-hosted fonts and favicon
docs/
  proposal.md       The written proposal, with the methodology and results
  figure1.mmd       Mermaid source for the proposal's Figure 1
```

## Running it

### Backend

```powershell
cd backend
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe -m uvicorn app.main:app --reload --port 8000
```

The API is at `http://127.0.0.1:8000`, with interactive docs at `/docs`. The SQLite file
(`backend/locklens.db`) is created and seeded on first start; override the path with the
`LOCKLENS_DB` environment variable.

### Frontend

```powershell
cd frontend
npm install
npm run dev
```

The GUI is at `http://localhost:5173`. Vite proxies `/api` to the backend on port 8000.

### Tests

```powershell
cd backend
.\.venv\Scripts\python.exe -m pytest tests -q          # 37 engine + API tests
cd ..\frontend
npm test                                                # 247 transport and layout tests
npm run typecheck
npm run build
```

### Verification

The browser-side checks drive the real app in headless Chrome and write their
output to `frontend/artifacts/` (gitignored, regenerated on every run).

They locate Chrome automatically: the `LOCKLENS_CHROME` environment variable
first, then the standard install location for your platform, then `chrome` or
`chromium` on `PATH`. If Chrome lives somewhere unusual, point the scripts at
it once per shell:

```powershell
$env:LOCKLENS_CHROME = "C:\path\to\chrome.exe"
```

```powershell
cd frontend
npm run audit:layout     # overflow, clipped text, viewport fit at each breakpoint
npm run audit:visual    # topology completeness and rendering per policy
npm run audit:a11y      # WCAG AA contrast, landmarks, heading order
npm run audit:offline   # production build renders with no external requests
npm run journey         # click, drag, wheel, keypress through the service map
npm run shoot           # deterministic screenshots for visual review
```

The probes answer narrower questions, and are the tools to reach for when an
audit fails and the cause is not obvious:

```powershell
npm run probe:app       # the run end to end: transport, playback, graph fit
npm run probe:map       # what the service map actually drew
npm run probe:events    # the event overlay: rows, focus, overflow
npm run probe:mobile    # the map field and the labels at a phone width
```

## API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/versions` | List saved workload versions |
| `GET` | `/api/versions/{id}` | Version with its jobs, steps, and resources |
| `POST` | `/api/versions` | Save a new workload version |
| `POST` | `/api/runs` | Run one version under one policy |
| `GET` | `/api/runs` | Run metrics, optionally filtered by `version_id` |
| `GET` | `/api/runs/{id}` | Full evidence: events, ownership, edges, incidents, actions |
| `GET` | `/api/runs/{id}/snapshots` | The snapshot stream alone, for re-syncing a player |
| `GET` | `/api/comparison/{version_id}` | Cross-policy comparison and the answer |

## How deadlock is detected

Deadlock is characterised by the four necessary conditions (mutual exclusion, hold and
wait, no preemption, circular wait) and *proved* by a cycle in the wait-for graph. The
engine runs DFS over the live graph after every instruction; a cycle is saved as an
incident with the exact job sequence and the resources it contends for.

## How recovery stays safe

Only *staged* write-ahead-log segments are discarded — work a job has staged but not
committed. The victim is the cheapest job in the cycle (least work done, fewest staged
segments), so recovery discards as little as possible. The discarded byte count and the
recomputation cost are recorded and feed the comparison.

Preemption shares the same cancellation path as recovery, so the two policies cannot drift
apart in their discard semantics.

## Determinism

The scheduler is deterministic and the workload is versioned, so identical replays produce
identical results. The test suite asserts this for all four policies. The playback
transport's timing is also frame-rate independent — an accumulator carries fractional
remainders across frames — and is unit-tested headlessly with an injected frame scheduler.
