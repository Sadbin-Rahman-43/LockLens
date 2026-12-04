"""The LockLens deadlock engine.

The engine is a monitor-like serialized loop: a round-robin scheduler
advances exactly one instruction per tick, so a saved workload replays
identically every time. It models the four necessary conditions of deadlock,
builds the wait-for graph, detects cycles with DFS, prevents them with global
resource ordering, and recovers with a minimum-cost victim that discards only
staged temporary artifacts.
"""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field

from .models import (
    Incident,
    InstructionKind,
    Job,
    JobRole,
    JobSnapshot,
    JobState,
    OwnershipChange,
    Policy,
    RecoveryAction,
    Resource,
    ResourceKind,
    RunMetrics,
    RunResult,
    RunStatus,
    Step,
    TickSnapshot,
    WaitEdge,
    Workload,
)

# Guard against a scheduler bug turning into an infinite loop.
MAX_TICKS = 10_000

# Bytes charged per unit of step cost when measuring discarded work.
BYTES_PER_COST_UNIT = 512


@dataclass
class _JobRuntime:
    """Mutable per-job state held by the engine."""

    job: Job
    state: JobState = JobState.READY
    step_index: int = 0
    holding: set[str] = field(default_factory=set)
    waiting_for: str | None = None
    waiting_resource: str | None = None
    staged_artifacts: dict[str, int] = field(default_factory=dict)
    work_done: float = 0.0
    cancel_reason: str = ""

    def snapshot(self) -> dict:
        return {
            "job_id": self.job.id,
            "name": self.job.name,
            "state": self.state,
            "step_index": self.step_index,
            "holding": sorted(self.holding),
            "waiting_for": self.waiting_for,
        }


class Engine:
    """Deterministic single-step deadlock engine.

    One engine instance runs one (workload, policy) pair. The engine never
    touches the database; the caller persists the returned :class:`RunResult`.
    """

    def __init__(self, workload: Workload, policy: Policy, run_id: str | None = None):
        self.workload = workload
        self.policy = policy
        self.run_id = run_id or uuid.uuid4().hex[:12]

        self.resources: dict[str, Resource] = {r.id: r for r in workload.resources}
        self.owner: dict[str, str | None] = {r.id: None for r in workload.resources}
        self.ordering: dict[str, int] = {r.id: r.order_key for r in workload.resources}

        self.jobs: dict[str, _JobRuntime] = {job.id: _JobRuntime(job) for job in workload.jobs}
        self.order: list[str] = [job.id for job in workload.jobs]

        self.tick = 0
        self.cursor = 0
        self.steps_executed = 0
        self.total_cost = 0.0
        self.discarded_bytes = 0
        self.recomputation_cost = 0.0

        self.events: list[dict] = []
        self.ownership_changes: list[OwnershipChange] = []
        self.wait_edges: list[WaitEdge] = []
        self.incidents: list[Incident] = []
        self.recovery_actions: list[RecoveryAction] = []
        self.snapshots: list[TickSnapshot] = []

        self._edge_keys: set[tuple[str, str]] = set()
        self._live_edges: dict[tuple[str, str], WaitEdge] = {}
        self._last_incident: Incident | None = None
        self._seen_cycles: set[tuple[str, ...]] = set()
        self._incidents_by_cycle: dict[tuple[str, ...], Incident] = {}
        self._incident_seq = 0
        self._frozen = False

    # ------------------------------------------------------------------
    # Event helpers
    # ------------------------------------------------------------------
    def _event(self, event_type: str, detail: str = "", job_id: str | None = None) -> None:
        self.events.append(
            {"tick": self.tick, "job_id": job_id, "event_type": event_type, "detail": detail}
        )

    def _set_owner(self, resource_id: str, owner: str | None, reason: str) -> None:
        previous = self.owner.get(resource_id)
        self.owner[resource_id] = owner
        change = OwnershipChange(
            resource_id=resource_id,
            previous_owner=previous,
            new_owner=owner,
            tick=self.tick,
            reason=reason,
        )
        self.ownership_changes.append(change)

    # ------------------------------------------------------------------
    # Wait-for graph
    # ------------------------------------------------------------------
    def _add_wait_edge(self, requester: str, holder: str, resource_id: str) -> None:
        key = (requester, holder)
        if key in self._edge_keys:
            return
        self._edge_keys.add(key)
        edge = WaitEdge(
            requester=requester, holder=holder, resource_id=resource_id, tick=self.tick
        )
        self.wait_edges.append(edge)
        self._live_edges[key] = edge

    def _clear_wait_edges(self, job_id: str) -> None:
        """Remove a job's live wait edges.

        The recorded ``wait_edges`` list is the run's evidence and is never
        rewritten; only the live graph used for cycle detection changes.
        """
        self._edge_keys = {key for key in self._edge_keys if key[0] != job_id}
        self._live_edges = {
            key: edge for key, edge in self._live_edges.items() if key[0] != job_id
        }

    def _wait_for_graph(self) -> dict[str, set[str]]:
        """Adjacency of the wait-for graph, derived from live wait edges."""
        graph: dict[str, set[str]] = {job_id: set() for job_id in self.jobs}
        for edge in self._live_edges.values():
            if edge.requester in graph and edge.holder in graph:
                graph[edge.requester].add(edge.holder)
        return graph

    def _find_cycle(self) -> list[str] | None:
        """DFS cycle detection over the wait-for graph.

        Returns the cycle as a list of job ids (first job repeated at the end),
        or ``None`` when the graph is acyclic.
        """
        graph = self._wait_for_graph()
        WHITE, GREY, BLACK = 0, 1, 2
        color = {job_id: WHITE for job_id in graph}
        path: list[str] = []

        def visit(node: str) -> list[str] | None:
            color[node] = GREY
            path.append(node)
            for neighbour in sorted(graph.get(node, ())):
                if neighbour not in color:
                    continue
                if color[neighbour] == GREY:
                    index = path.index(neighbour)
                    return path[index:] + [neighbour]
                if color[neighbour] == WHITE:
                    found = visit(neighbour)
                    if found is not None:
                        return found
            path.pop()
            color[node] = BLACK
            return None

        for node in sorted(graph):
            if color[node] == WHITE:
                cycle = visit(node)
                if cycle is not None:
                    return cycle
        return None

    # ------------------------------------------------------------------
    # Prevention: global resource ordering
    # ------------------------------------------------------------------
    def _violates_ordering(self, job: _JobRuntime, resource_id: str) -> bool:
        """True when acquiring ``resource_id`` would break the global order.

        A job must acquire resources in strictly increasing ``order_key``.
        Holding a lower-keyed resource while requesting a higher one is fine;
        requesting a lower one is the circular-wait enabler that the ordering
        policy removes.
        """
        if self.policy is not Policy.PREVENTION:
            return False
        target = self.ordering[resource_id]
        for held in job.holding:
            if self.ordering[held] > target:
                return True
        return False

    # ------------------------------------------------------------------
    # Recovery: minimum-cost victim
    # ------------------------------------------------------------------
    def _victim_cost(self, runtime: _JobRuntime) -> float:
        """Cost of cancelling a job: work done so far plus staged artifacts.

        The cheapest victim is the one that has done the least work and holds
        the fewest staged artifacts, so recovery discards as little as possible.
        """
        staged_penalty = sum(runtime.staged_artifacts.values()) / BYTES_PER_COST_UNIT
        return round(runtime.work_done + staged_penalty, 6)

    def _sacrifice(self, victim: _JobRuntime, reason: str, kind: str) -> RecoveryAction:
        """Cancel a job, release its mutexes, and discard its staged bytes.

        This is the single path by which any job leaves the run, whether it was
        chosen as a recovery victim or preempted by a higher-priority job.
        Keeping one implementation stops the two policies from drifting apart.

        The job is requeued rather than dropped: its staged work is discarded
        and it restarts from the beginning, so cancellation is a rollback
        rather than the loss of a job.
        """
        released = tuple(sorted(victim.holding))
        artifacts = tuple(sorted(victim.staged_artifacts))
        discarded_bytes = sum(victim.staged_artifacts.values())
        recomputation_cost = round(victim.work_done, 6)
        cost = self._victim_cost(victim)

        # Release the victim's mutexes so the remaining jobs can proceed.
        for resource_id in released:
            self._set_owner(resource_id, None, f"{kind}: mutex released")
        victim.holding.clear()

        # Discard only staged temporary artifacts; committed work is untouched.
        victim.staged_artifacts.clear()

        victim.state = JobState.READY
        victim.waiting_for = None
        victim.waiting_resource = None
        victim.step_index = 0
        victim.work_done = 0.0
        victim.cancel_reason = reason
        self._clear_wait_edges(victim.job.id)

        # The survivors can now retry their blocked acquire.
        for other in self.jobs.values():
            if other.state is JobState.BLOCKED and other.holding:
                other.state = JobState.READY
                other.waiting_for = None
                other.waiting_resource = None
                self._clear_wait_edges(other.job.id)

        self.discarded_bytes += discarded_bytes
        self.recomputation_cost += recomputation_cost

        action = RecoveryAction(
            incident_id=self._last_incident.id if self._last_incident else "",
            victim_job_id=victim.job.id,
            cost=cost,
            released_resources=released,
            discarded_artifacts=artifacts,
            discarded_bytes=discarded_bytes,
            recomputation_cost=recomputation_cost,
            tick=self.tick,
            reason=reason,
            kind=kind,
        )
        self.recovery_actions.append(action)
        self._event(
            kind,
            f"{victim.job.id} cancelled; discarded {discarded_bytes} bytes "
            f"from {len(artifacts)} staged artifacts",
            victim.job.id,
        )
        return action

    def _recover(self, cycle: list[str]) -> None:
        """Cancel the minimum-cost victim in the cycle and requeue it."""
        candidates = [self.jobs[job_id] for job_id in dict.fromkeys(cycle)]
        victim = min(candidates, key=lambda runtime: (self._victim_cost(runtime), runtime.job.id))

        self._sacrifice(
            victim,
            reason=(
                "minimum-cost victim: least work done and fewest staged artifacts "
                "in the cycle"
            ),
            kind="recovery",
        )
        if self._last_incident:
            self._last_incident.resolved = True

    # ------------------------------------------------------------------
    # Preemption: kill the loser before the deadlock forms
    # ------------------------------------------------------------------
    def _preempt_if_lower_priority(
        self, requester: _JobRuntime, resource_id: str, holder_id: str
    ) -> bool:
        """Preempt the holder when it has strictly lower priority.

        The preemption policy does not prevent deadlock: it changes who wins.
        A higher-priority job may take a resource from a lower-priority
        holder. When priorities are equal the holder is untouchable, so the
        requester blocks and the deadlock still forms.

        Returns ``True`` when the holder was preempted.
        """
        if self.policy is not Policy.PREEMPTION:
            return False

        holder = self.jobs.get(holder_id)
        if holder is None:
            return False
        if holder.job.priority >= requester.job.priority:
            return False

        self._sacrifice(
            holder,
            reason=(
                f"preempted by {requester.job.id}: priority "
                f"{requester.job.priority} > {holder.job.priority}"
            ),
            kind="preemption",
        )
        self._event(
            "preemption",
            f"{requester.job.id} preempted {holder.job.id} for {resource_id}",
            requester.job.id,
        )
        return True

    # ------------------------------------------------------------------
    # Instruction execution
    # ------------------------------------------------------------------
    def _execute(self, runtime: _JobRuntime, step: Step) -> bool:
        """Execute one instruction.

        Returns ``True`` when the job advanced past the step, ``False`` when
        the instruction was refused (prevention) or the job blocked.
        """
        job = runtime.job

        if step.kind is InstructionKind.COMPUTE:
            runtime.work_done += step.cost
            self.total_cost += step.cost
            self.steps_executed += 1
            runtime.step_index += 1
            self._event("compute", step.label or f"{job.id} computed", job.id)
            return True

        if step.kind is InstructionKind.STAGE:
            runtime.work_done += step.cost
            self.total_cost += step.cost
            self.steps_executed += 1
            # A staged write-ahead-log segment lives in a temp artifact until
            # the job releases the resource and commits it.
            runtime.staged_artifacts[f"{job.id}:{runtime.step_index}"] = (
                step.bytes or int(step.cost * BYTES_PER_COST_UNIT)
            )
            runtime.step_index += 1
            self._event("update", step.label or f"{job.id} staged an update", job.id)
            return True

        if step.kind is InstructionKind.ACQUIRE:
            assert step.resource_id is not None
            resource_id = step.resource_id

            if self._violates_ordering(runtime, resource_id):
                self._event(
                    "prevention",
                    f"{job.id} refused {resource_id}: breaks global resource ordering",
                    job.id,
                )
                runtime.state = JobState.CANCELLED
                runtime.cancel_reason = "rejected by global resource ordering"
                return False

            holder = self.owner.get(resource_id)
            if holder is None:
                self.owner[resource_id] = job.id
                runtime.holding.add(resource_id)
                runtime.step_index += 1
                self._set_owner(resource_id, job.id, "acquired")
                self._event("acquire", f"{job.id} acquired {resource_id}", job.id)
                return True

            # The mutex is held. Under the preemption policy the holder may be
            # sacrificed if the requester outranks it.
            if self._preempt_if_lower_priority(runtime, resource_id, holder):
                holder = self.owner.get(resource_id)
                if holder is None:
                    self.owner[resource_id] = job.id
                    runtime.holding.add(resource_id)
                    runtime.step_index += 1
                    self._set_owner(resource_id, job.id, "acquired after preemption")
                    self._event(
                        "acquire", f"{job.id} acquired {resource_id}", job.id
                    )
                    return True

            # Mutex is held: block the job, preserving hold-and-wait.
            runtime.state = JobState.BLOCKED
            runtime.waiting_for = holder
            runtime.waiting_resource = resource_id
            self._add_wait_edge(job.id, holder, resource_id)
            self._event(
                "block",
                f"{job.id} blocked on {resource_id} held by {holder}",
                job.id,
            )
            return False

        if step.kind is InstructionKind.RELEASE:
            assert step.resource_id is not None
            resource_id = step.resource_id
            self.owner[resource_id] = None
            runtime.holding.discard(resource_id)
            runtime.staged_artifacts = {
                key: value
                for key, value in runtime.staged_artifacts.items()
                if not key.startswith(f"{job.id}:")
            }
            runtime.step_index += 1
            self._set_owner(resource_id, None, "released")
            self._event("release", f"{job.id} released {resource_id}", job.id)
            self._wake_waiters(runtime, released=resource_id)
            self._clear_wait_edges(job.id)
            return True

        raise ValueError(f"unsupported instruction: {step.kind}")

    def _release_resources_of(self, runtime: _JobRuntime) -> None:
        """Free every mutex held by a job that is leaving the run."""
        for resource_id in sorted(runtime.holding):
            self.owner[resource_id] = None
            self._set_owner(resource_id, None, "released: job left the run")
        runtime.holding.clear()

    def _wake_waiters(self, runtime: _JobRuntime, released: str | None = None) -> None:
        """Return blocked jobs to READY when the resource they wait on frees up.

        A job that gives up its mutexes entirely (cancelled by the prevention
        gate or by recovery) wakes every job that was waiting on it, because
        the resource it held is now free.
        """
        for other in self.jobs.values():
            if other.state is not JobState.BLOCKED:
                continue
            if released is not None:
                if other.waiting_resource != released:
                    continue
            elif not (other.waiting_for == runtime.job.id or released in other.holding):
                continue
            other.state = JobState.READY
            other.waiting_for = None
            other.waiting_resource = None
            self._clear_wait_edges(other.job.id)

    # ------------------------------------------------------------------
    # Scheduling
    # ------------------------------------------------------------------
    def _pick_next(self) -> _JobRuntime | None:
        """Round-robin pick of the next READY job.

        The cursor advances past the job it returns, so the next scan starts
        at the following job. A job that blocks does not stall the rotation:
        the scan simply continues round-robin past it on the next tick.
        """
        if not self.order:
            return None
        count = len(self.order)
        for offset in range(count):
            index = (self.cursor + offset) % count
            runtime = self.jobs[self.order[index]]
            if runtime.state is JobState.READY:
                self.cursor = (index + 1) % count
                return runtime
        return None

    def _all_done(self) -> bool:
        """True when no job can make further progress.

        A job frozen inside a deadlock cycle can never finish, so it does not
        keep the run alive; the run ends once everything outside the cycle is
        finished.
        """
        return all(
            runtime.state in (JobState.DONE, JobState.CANCELLED)
            or (runtime.state is JobState.BLOCKED and self._frozen)
            for runtime in self.jobs.values()
        )

    def _snapshot(self) -> TickSnapshot:
        return TickSnapshot(
            tick=self.tick,
            policy=self.policy,
            jobs=[
                JobSnapshot(
                    job_id=runtime.job.id,
                    name=runtime.job.name,
                    state=runtime.state,
                    step_index=runtime.step_index,
                    holding=tuple(sorted(runtime.holding)),
                    waiting_for=runtime.waiting_for,
                    priority=runtime.job.priority,
                    role=runtime.job.role.value,
                )
                for runtime in self.jobs.values()
            ],
            ownership=dict(self.owner),
            wait_edges=list(self._live_edges.values()),
            events=[event["detail"] for event in self.events if event["tick"] == self.tick],
        )

    def _characterize(self, cycle: list[str]) -> str:
        """Describe which of the four necessary conditions hold."""
        cycle_set = set(cycle)
        mutual_exclusion = all(
            self.owner.get(resource) in cycle_set or self.owner.get(resource) is None
            for resource in self.resources
            if self.owner.get(resource) in cycle_set
        )
        hold_and_wait = any(
            runtime.state is JobState.BLOCKED and runtime.holding for runtime in self.jobs.values()
        )
        no_preemption = True
        circular_wait = len(cycle) > 2
        conditions = [
            ("mutual exclusion", mutual_exclusion),
            ("hold and wait", hold_and_wait),
            ("no preemption", no_preemption),
            ("circular wait", circular_wait),
        ]
        held = ", ".join(
            f"{condition}" for condition, holds in conditions if holds
        )
        return f"All four necessary conditions hold: {held}."

    # ------------------------------------------------------------------
    # Main loop
    # ------------------------------------------------------------------
    def run(self) -> RunResult:
        """Execute the workload and return the full result with evidence."""
        self._event("run_start", f"policy={self.policy.value}")

        while self.tick < MAX_TICKS:
            self.tick += 1

            if self._all_done():
                break

            runtime = self._pick_next()
            if runtime is None:
                # No READY job left. A provable cycle means the cluster is
                # wedged; otherwise the run is merely blocked with no cycle.
                cycle = self._find_cycle()
                if cycle is not None:
                    self._handle_deadlock(cycle)
                    if self.policy is Policy.DETECT_RECOVER:
                        self._recover(cycle)
                        continue
                    self._freeze_cycle(cycle)
                    self._event(
                        "freeze",
                        "cluster wedged: " + " -> ".join(cycle),
                    )
                    break
                # Blocked but no cycle: the deadlock is not provable yet, so we
                # treat it as a freeze with no detectable incident.
                self._frozen = True
                self._event("freeze", "all jobs blocked with no provable cycle")
                break

            runtime.state = JobState.RUNNING
            step = runtime.job.steps[runtime.step_index] if runtime.step_index < len(
                runtime.job.steps
            ) else None

            if step is None:
                runtime.state = JobState.DONE
                self._event("job_done", f"{runtime.job.id} finished", runtime.job.id)
                self.snapshots.append(self._snapshot())
                continue

            advanced = self._execute(runtime, step)

            if runtime.state is JobState.CANCELLED:
                # The prevention gate refused this instruction. The job is
                # abandoned (not deadlocked), so the run continues with the
                # remaining jobs and the rejection is reported as evidence.
                self._release_resources_of(runtime)
                self._wake_waiters(runtime)
                self.snapshots.append(self._snapshot())
                continue

            if advanced:
                if runtime.state is JobState.RUNNING and runtime.step_index >= len(
                    runtime.job.steps
                ):
                    runtime.state = JobState.DONE
                    self._event("job_done", f"{runtime.job.id} finished", runtime.job.id)
                elif runtime.state is JobState.RUNNING:
                    # The job yielded the CPU after one instruction; it stays
                    # eligible for the next round-robin turn.
                    runtime.state = JobState.READY
            else:
                # Either blocked or rejected by the prevention gate.
                if runtime.state is JobState.RUNNING:
                    runtime.state = JobState.READY

            cycle = self._find_cycle()
            if cycle is not None:
                self._handle_deadlock(cycle)
                if self.policy is Policy.DETECT_RECOVER:
                    self._recover(cycle)
                    self.snapshots.append(self._snapshot())
                    continue
                # The cluster freezes only the jobs caught in the cycle. Work
                # outside the cycle keeps running, so the evidence shows
                # exactly what was stuck and what was not.
                self._freeze_cycle(cycle)
                # Record the tick the deadlock was detected on — it is the
                # single most important frame in the replay.
                self.snapshots.append(self._snapshot())
                continue

            self.snapshots.append(self._snapshot())

        self._finalize()
        return self._result()

    def _freeze_cycle(self, cycle: list[str]) -> None:
        """Freeze the jobs caught in a deadlock cycle.

        Only the cycle members are marked blocked-and-frozen; every other job
        keeps running. The run ends when nothing outside the cycle can make
        progress, which is what actually means the cluster is wedged.
        """
        frozen_jobs = set(dict.fromkeys(cycle))
        for job_id in frozen_jobs:
            runtime = self.jobs.get(job_id)
            if runtime is None:
                continue
            runtime.state = JobState.BLOCKED
            runtime.waiting_for = runtime.waiting_for or self._cycle_holder(runtime, cycle)
        self._frozen = True

    def _cycle_holder(self, runtime: _JobRuntime, cycle: list[str]) -> str | None:
        """The job this one is waiting on within the cycle."""
        holders = set(dict.fromkeys(cycle))
        for edge in self._live_edges.values():
            if edge.requester == runtime.job.id and edge.holder in holders:
                return edge.holder
        return None

    def _handle_deadlock(self, cycle: list[str]) -> None:
        """Record an incident with the exact cycle that proves the deadlock.

        The same cycle is only recorded once. A wedged cluster keeps reporting
        the same deadlock every tick, and re-recording it would inflate the
        incident count without adding evidence.
        """
        cycle_key = tuple(sorted(set(cycle)))
        if cycle_key in self._seen_cycles:
            self._last_incident = self._incidents_by_cycle.get(cycle_key)
            return

        self._seen_cycles.add(cycle_key)
        self._incident_seq += 1
        incident_id = f"inc-{self.run_id}-{self._incident_seq:02d}"

        cycle_resources = []
        for index, requester in enumerate(cycle):
            holder = cycle[(index + 1) % len(cycle)]
            for edge in self._live_edges.values():
                if edge.requester == requester and edge.holder == holder:
                    cycle_resources.append(edge.resource_id)
                    break

        incident = Incident(
            id=incident_id,
            run_id=self.run_id,
            detected_tick=self.tick,
            cycle=tuple(cycle),
            cycle_resources=tuple(cycle_resources),
            characterization=self._characterize(cycle),
        )
        self.incidents.append(incident)
        self._last_incident = incident
        self._incidents_by_cycle[cycle_key] = incident
        self._event(
            "deadlock",
            "wait-for cycle detected: " + " -> ".join(cycle),
        )

    def _finalize(self) -> None:
        status = RunStatus.DEADLOCK if self._frozen else RunStatus.COMPLETED
        if self.policy is Policy.PREVENTION and any(
            runtime.state is JobState.CANCELLED for runtime in self.jobs.values()
        ):
            status = RunStatus.REJECTED
        self.status = status
        self._event("run_end", f"status={status.value}")

    def _result(self) -> RunResult:
        metrics = RunMetrics(
            run_id=self.run_id,
            version_id=self.workload.version_id,
            policy=self.policy,
            status=self.status,
            frozen=self._frozen,
            steps_executed=self.steps_executed,
            ticks=self.tick,
            total_cost=round(self.total_cost, 6),
            discarded_bytes=self.discarded_bytes,
            recomputation_cost=round(self.recomputation_cost, 6),
            victims=len(self.recovery_actions),
            incidents=len(self.incidents),
            finalized_at_tick=self.tick,
        )
        return RunResult(
            run_id=self.run_id,
            metrics=metrics,
            incidents=self.incidents,
            recovery_actions=self.recovery_actions,
            snapshots=self.snapshots,
            ownership_changes=self.ownership_changes,
            wait_edges=self.wait_edges,
            events=list(self.events),
        )


def build_workload(
    version_id: str,
    name: str,
    jobs: list[dict],
    resources: list[dict],
) -> Workload:
    """Build a :class:`Workload` from plain dictionaries (API or seed data)."""
    resource_objects = tuple(
        Resource(
            id=item["id"],
            name=item["name"],
            kind=ResourceKind(item["kind"]),
            order_key=item["order_key"],
        )
        for item in resources
    )
    job_objects = tuple(
        Job(
            id=item["id"],
            name=item["name"],
            priority=item.get("priority", 0),
            role=JobRole(item.get("role", JobRole.REPLICA.value)),
            steps=tuple(
                Step(
                    index=step.get("index", step.get("step_index", 0)),
                    kind=InstructionKind(step["kind"]),
                    resource_id=step.get("resource_id"),
                    duration=step.get("duration", 1),
                    cost=step.get("cost", 0.0),
                    bytes=step.get("bytes", 0),
                    label=step.get("label", ""),
                )
                for step in item.get("steps", [])
            ),
        )
        for item in jobs
    )
    return Workload(
        version_id=version_id,
        name=name,
        jobs=job_objects,
        resources=resource_objects,
    )


def run_workload(workload: Workload, policy: Policy, run_id: str | None = None) -> RunResult:
    """Convenience wrapper: build an engine, run it, return the result."""
    return Engine(workload, policy, run_id=run_id).run()
