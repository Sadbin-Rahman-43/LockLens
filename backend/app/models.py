"""Domain models for LockLens.

The domain is a distributed data-center cluster. Jobs are cluster processes
(replicas, compactors, backups, monitors) that contend for single-instance
resources (disks, write-ahead-log segments, replication locks).

All models are plain dataclasses so the engine stays deterministic and free of
hidden framework state. The GUI and the persistence layer both read these
objects; nothing here imports FastAPI or SQLAlchemy.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from enum import Enum
from typing import Literal


class Policy(str, Enum):
    """The four acquisition policies compared by LockLens."""

    UNRESTRICTED = "unrestricted"
    PREVENTION = "prevention"
    DETECT_RECOVER = "detect_recover"
    PREEMPTION = "preemption"


class JobState(str, Enum):
    """State of a publishing job in the monitor-like serialized loop."""

    READY = "READY"
    RUNNING = "RUNNING"
    BLOCKED = "BLOCKED"
    DONE = "DONE"
    CANCELLED = "CANCELLED"


class ResourceKind(str, Enum):
    """The single-instance resources a cluster contends for."""

    DISK = "disk"
    LOG_SEGMENT = "log_segment"
    REPLICATION_LOCK = "replication_lock"


class JobRole(str, Enum):
    """The kind of cluster process a job represents."""

    REPLICA = "replica"
    COMPACTOR = "compactor"
    BACKUP = "backup"
    MONITOR = "monitor"


class InstructionKind(str, Enum):
    """The four instruction types a job step can carry."""

    COMPUTE = "compute"
    ACQUIRE = "acquire"
    STAGE = "stage"
    RELEASE = "release"


class RunStatus(str, Enum):
    """Terminal status of an engine run."""

    COMPLETED = "completed"
    DEADLOCK = "deadlock"
    REJECTED = "rejected"


InstructionKindLiteral = Literal["compute", "acquire", "stage", "release"]


@dataclass(frozen=True)
class Resource:
    """A single-instance mutex.

    ``order_key`` is the position of the resource in the global resource
    ordering used by the prevention policy. Two resources with the same key
    cannot be distinguished by ordering, so each resource gets a unique
    integer to keep the ordering a strict total order.
    """

    id: str
    name: str
    kind: ResourceKind
    order_key: int


@dataclass(frozen=True)
class Step:
    """One instruction of a job."""

    index: int
    kind: InstructionKind
    resource_id: str | None = None
    duration: int = 1
    cost: float = 0.0
    bytes: int = 0
    label: str = ""


@dataclass(frozen=True)
class Job:
    """A cluster job: a sequence of steps executed as a process.

    ``priority`` drives the preemption policy: a job may only preempt a
    strictly lower-priority holder.
    """

    id: str
    name: str
    steps: tuple[Step, ...]
    priority: int = 0
    role: JobRole = JobRole.REPLICA


@dataclass(frozen=True)
class Workload:
    """An immutable, versioned collection of jobs and resources."""

    version_id: str
    name: str
    jobs: tuple[Job, ...]
    resources: tuple[Resource, ...]

    def job(self, job_id: str) -> Job:
        for job in self.jobs:
            if job.id == job_id:
                return job
        raise KeyError(f"unknown job: {job_id}")

    def resource(self, resource_id: str) -> Resource:
        for resource in self.resources:
            if resource.id == resource_id:
                return resource
        raise KeyError(f"unknown resource: {resource_id}")


@dataclass
class OwnershipChange:
    """One recorded transition of a mutex."""

    resource_id: str
    previous_owner: str | None
    new_owner: str | None
    tick: int
    reason: str


@dataclass
class WaitEdge:
    """A directed edge requester -> holder in the wait-for graph."""

    requester: str
    holder: str
    resource_id: str
    tick: int


@dataclass
class RecoveryAction:
    """A job cancellation: either a recovery victim or a preempted job."""

    incident_id: str
    victim_job_id: str
    cost: float
    released_resources: tuple[str, ...]
    discarded_artifacts: tuple[str, ...]
    discarded_bytes: int
    recomputation_cost: float
    tick: int
    reason: str
    kind: str = "recovery"


@dataclass
class Incident:
    """A detected deadlock, with the exact cycle that proves it."""

    id: str
    run_id: str
    detected_tick: int
    cycle: tuple[str, ...]
    cycle_resources: tuple[str, ...]
    condition_mutual_exclusion: bool = True
    condition_hold_and_wait: bool = True
    condition_no_preemption: bool = True
    condition_circular_wait: bool = True
    characterization: str = ""
    resolved: bool = False


@dataclass
class RunMetrics:
    """Aggregate outcome of a run, the basis for the cross-policy comparison."""

    run_id: str
    version_id: str
    policy: Policy
    status: RunStatus
    frozen: bool
    steps_executed: int
    ticks: int
    total_cost: float
    discarded_bytes: int
    recomputation_cost: float
    victims: int
    incidents: int
    finalized_at_tick: int = 0


@dataclass
class JobSnapshot:
    """Point-in-time view of a single job, used by the ownership board."""

    job_id: str
    name: str
    state: JobState
    step_index: int
    holding: tuple[str, ...] = ()
    waiting_for: str | None = None
    priority: int = 0
    role: str = JobRole.REPLICA.value

    def to_dict(self) -> dict:
        return {
            "job_id": self.job_id,
            "name": self.name,
            "state": self.state.value,
            "step_index": self.step_index,
            "holding": list(self.holding),
            "waiting_for": self.waiting_for,
            "priority": self.priority,
            "role": self.role,
        }


@dataclass
class TickSnapshot:
    """Everything the GUI needs to render one engine tick."""

    tick: int
    policy: Policy
    jobs: list[JobSnapshot] = field(default_factory=list)
    ownership: dict[str, str | None] = field(default_factory=dict)
    wait_edges: list[WaitEdge] = field(default_factory=list)
    events: list[str] = field(default_factory=list)

    def to_dict(self) -> dict:
        return {
            "tick": self.tick,
            "policy": self.policy.value,
            "jobs": [job.to_dict() for job in self.jobs],
            "ownership": dict(self.ownership),
            "wait_edges": [
                {
                    "requester": edge.requester,
                    "holder": edge.holder,
                    "resource_id": edge.resource_id,
                    "tick": edge.tick,
                }
                for edge in self.wait_edges
            ],
            "events": list(self.events),
        }


@dataclass
class RunResult:
    """Full result of a run: metrics, evidence, and the tick timeline."""

    run_id: str
    metrics: RunMetrics
    incidents: list[Incident]
    recovery_actions: list[RecoveryAction]
    snapshots: list[TickSnapshot]
    ownership_changes: list[OwnershipChange]
    wait_edges: list[WaitEdge]
    events: list[dict] = field(default_factory=list)
