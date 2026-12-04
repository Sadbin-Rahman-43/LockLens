
Project Title:

LockLens: An Explainable Deadlock Investigation and Recovery Workbench for Distributed Clusters

## LockLens: An Explainable Deadlock Investigation and Recovery Workbench for Distributed Clusters

- 1. Objective

- Reproduce distributed-cluster deadlocks using mutex ownership, blocking, and wait-for-graph cycle detection.

- Compare unrestricted acquisition, prevention by global resource ordering, priority preemption, and detection with cost-based victim recovery on the same saved workload.

- Persist every run in SQLite and answer through the web GUI: which policy avoided freezes with the least recomputation?

- 2. Introduction

Distributed clusters stall when replication processes acquire shared resources in opposite orders. LockLens is a web test bench that reproduces such deadlocks in simulation before replication topologies are adopted. Cluster jobs — replicas, compactors, backups, monitors — are modeled as processes executing compute, acquire, stage, and release instructions over single-instance resources such as write-ahead-log segments, disks, and replication locks. The engine solves the critical section problem with mutex locks and a monitor-like serialized state loop. Deadlock Characterization follows the four necessary conditions, and a wait-for-graph cycle proves deadlock. Deadlock Detection uses DFS cycle detection on the wait-for graph. Deadlock Prevention uses global resource ordering to eliminate circular wait. Priority Preemption resolves a conflict before it closes by letting a higher-priority job take the resource from a lower-priority holder, changing who wins rather than whether the deadlock occurs. Recovery from Deadlock cancels a minimum-cost victim and discards only its staged write-ahead-log segments. A React + TypeScript GUI replays the run as a live topology, with a transport for stepping through ticks, an ownership ledger, a wait-for graph, an incident inspector, and policy comparisons, while FastAPI and SQLite persist every run as queryable evidence. Student systems teams and OS learners can replay saved workloads and see which policy avoided freezes with the least

recomputation.

## 3. Methodology

LockLens is organised as a single read–evaluate–write cycle: a workload is authored and versioned in the browser, replayed by a deterministic single-step engine, and every state transition is written to SQLite as evidence. The same saved workload is then replayed under each policy, so the comparison is an apples-to-apples measurement rather than a narrative claim.

### 3.1 Setup (GUI to SQLite)

The pipeline editor defines cluster jobs, their instructions (compute, acquire, stage, release), and the single-instance resources they contend for — write-ahead-log segments, disk groups, and replication locks. Saving creates an immutable version: versions, jobs, steps, resources, and run history rows are written through the REST API. The operator then selects one of four policies — unrestricted acquisition, global resource ordering (prevention), priority preemption, or detect-and-recover — and starts the engine, which loads the version, builds the mutex ledger, and opens a run log.

### 3.2 The engine loop (one instruction per tick)

The scheduler is round-robin and advances exactly one instruction per tick, which is what makes runs replayable. For each tick:

- **Grant or block.** An acquire on a free mutex grants ownership and records an ownership change. An acquire on a held mutex makes the job BLOCKED, preserving hold-and-wait and adding a wait edge from the requester to the owner.
- **Prevention gate.** Under the ordering policy, an acquire that would violate the global resource order is rejected at validation time, so the circular-wait condition never arises rather than being detected after the fact.
- **Preemption gate.** Under the preemption policy, a job that outranks the holder takes the mutex directly: the lower-priority holder is cancelled, its mutexes are released, and only its staged segments are discarded. When priorities are equal the holder is untouchable, so the deadlock still forms — preemption changes who wins, not whether a cycle occurs.
- **Detection.** DFS over the wait-for graph looks for a cycle. No cycle means ordinary blocking and the other READY jobs proceed. A cycle is the deadlock characterisation: all four necessary conditions hold, and the exact cycle is saved as an incident.
- **Policy-dependent outcome.** Under detect-and-recover, the engine picks a minimum-cost victim, cancels it, releases its mutexes, discards only its staged temporary segments, records a recovery action, and requeues the job. Under detect-only, the jobs caught in the cycle are frozen while work outside the cycle continues, so the evidence shows exactly what was stuck and what was not.
- **Evidence.** Each tick appends job state, ownership changes, and wait edges to SQLite and records a snapshot, so the topology view, wait-for graph, timeline, and incident inspector are all views over the same persisted run rather than separate visualisations.

### 3.3 Evidence and cross-policy comparison

When a run ends, `run_metrics` records whether the run froze, the number of steps executed, the recomputation cost, and the discarded work in bytes; incidents and recovery actions are already stored by the engine. The same version is then replayed under each remaining policy, and a single SQL query over `run_metrics` and `recovery_actions` renders the side-by-side comparison — freezes, recomputation, and discarded work — that answers which policy avoided freezes with the least recomputation.

### 3.4 Live replay

The engine is a batch producer of per-tick snapshots; the browser is the player. A transport over the snapshot stream supports play, pause, single-step in either direction, a speed selector, and a scrubber, and the topology view renders jobs, contended resources, and wait edges as an animatable graph with pan and zoom. The transport's timing is decoupled from frame rate by an accumulator, so playback speed is independent of rendering performance, and the transport logic is unit-tested headlessly.

![Figure 1: End-to-end workflow of LockLens](figure1.mmd)

*Figure 1. End-to-end workflow of LockLens: GUI setup, the deterministic engine loop (mutex ownership, blocking, DFS detection, prevention, priority preemption, cost-based recovery), SQLite evidence, cross-policy comparison, and live replay. Steps 1–4 correspond to §3.1, the engine loop to §3.2, the evidence and comparison phase to §3.3, and the replay transport to §3.4.*

## 4. Existing Work vs. Our Work

| Existing Work | Our Work |
| --- | --- |
| **OS topic depth.** Existing tools such as github.com/diaabadaha/DeadlockDetectorSim detect deadlocks from allocation matrices and stop there. | **Full lifecycle on one saved workload:** characterization, prevention (global ordering), preemption (priority), detection (DFS), and recovery (cost-based victim cancellation), each explained with evidence. |
| **Real-world problem.** Abstract processes and resources loaded from CSV matrices; no domain context. | **A distributed cluster.** Replicas, compactors, backups, and monitors contend for WAL segments, disk groups, and replication locks; a wedged replication cycle is caught before the topology is adopted. |
| **Recovery and rollback.** No recovery, or an undefined “reset”; rollback semantics are not modelled. | **Safe, honest recovery:** staged WAL segments are held until commit; only staged work is discarded, and the discarded amount is measured and compared. |
| **Database and persistence.** CSV inputs and console output; no saved runs or history. | **11-table SQLite schema** stores versions, events, ownership changes, wait edges, incidents, victim reasons, and metrics; runs are replayable and queryable. |
| **GUI and explainability.** Console output, or desktop-only Qt GUIs (e.g. github.com/breathTake/Deadlocks-Algorithm-Simulation). | **Browser control room:** live topology canvas with playback transport, ownership ledger, wait-for graph, timeline, incident inspector with the exact cycle, and side-by-side policy comparison. |
| **Evaluation.** One-shot deadlocked-process list or safe sequence; no cross-run metrics. | **A saved SQL comparison** answers “Which policy avoided freezes with the least recomputation?” from `run_metrics` and `recovery_actions`. |
| **Determinism and replay.** Batch analysis of a static snapshot; no interactive stepping. | **Deterministic single-step scheduler; identical saved replays;** a tested playback transport steps through the run tick by tick. |
| **Feasibility and security.** Desktop C++/Qt builds; local installation required. | **Pure web simulation:** no real threads, integrations, or privileged operations; 45–65 person-hours with a 7-minute demo path. |

## 5. Conclusion

LockLens reproduces a real distributed-cluster deadlock, explains the exact circular wait, recovers safely, and proves prevention on the same saved workload. Its persisted evidence — ownership changes, wait edges, victim reasons, and discarded work — makes it an explainable incident investigator, not another graph-drawing exercise. Single-instance resources, staged segments, and a deterministic engine keep it buildable in 45–65 person-hours while covering the full synchronization-and-deadlock syllabus, making it a strong, demo-ready OS course project.
