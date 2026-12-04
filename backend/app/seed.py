"""Seed workload: a distributed cluster that deadlocks on log-segment locks.

Three replicas replicate across a cluster and contend for three
single-instance write-ahead-log segments. They acquire the segments in
opposite directions, so the wait-for graph closes into a **three-cycle**:

- ``replica-eu``  holds ``log-1`` and wants ``log-3``
- ``replica-us``  holds ``log-3`` and wants ``log-2``
- ``replica-apac`` holds ``log-2`` and wants ``log-1``

Each replica also touches a disk and a replication lock, so the graph has
more structure than a bare ring. Priorities differ (``replica-eu`` highest,
``replica-apac`` lowest), which is what lets the preemption policy visibly
resolve something that detection and recovery also have to resolve.

``compactor`` and ``monitor`` run alongside the replicas and complete
normally, showing that a blocked replica does not stall the whole cluster.
"""

from __future__ import annotations

from .models import JobRole, ResourceKind

VERSION_ID = "v2-cluster"
VERSION_NAME = "Distributed cluster replication (baseline)"
VERSION_DESCRIPTION = (
    "Three replicas replicate across a cluster and contend for three "
    "write-ahead-log segments in opposite directions, closing the wait-for "
    "graph into a three-cycle. Unrestricted acquisition freezes the cluster, "
    "global ordering prevents the cycle, and preemption resolves it by "
    "sacrificing the lowest-priority replica."
)

RESOURCES: list[dict] = [
    {
        "id": "log-1",
        "name": "WAL segment 1",
        "kind": ResourceKind.LOG_SEGMENT.value,
        "order_key": 1,
    },
    {
        "id": "log-2",
        "name": "WAL segment 2",
        "kind": ResourceKind.LOG_SEGMENT.value,
        "order_key": 2,
    },
    {
        "id": "log-3",
        "name": "WAL segment 3",
        "kind": ResourceKind.LOG_SEGMENT.value,
        "order_key": 3,
    },
    {
        "id": "disk-a",
        "name": "Disk group A",
        "kind": ResourceKind.DISK.value,
        "order_key": 4,
    },
    {
        "id": "repl-lock",
        "name": "Replication lock",
        "kind": ResourceKind.REPLICATION_LOCK.value,
        "order_key": 5,
    },
]

JOBS: list[dict] = [
    {
        "id": "replica-eu",
        "name": "Replica EU",
        "priority": 3,
        "role": JobRole.REPLICA.value,
        "steps": [
            {"index": 0, "kind": "compute", "cost": 2.0, "label": "fetch batch"},
            {"index": 1, "kind": "acquire", "resource_id": "log-1"},
            {"index": 2, "kind": "stage", "cost": 2.0, "bytes": 4096, "label": "stage EU batch"},
            {"index": 3, "kind": "acquire", "resource_id": "log-3"},
            {"index": 4, "kind": "stage", "cost": 3.0, "bytes": 6144, "label": "stage merge"},
            {"index": 5, "kind": "acquire", "resource_id": "repl-lock"},
            {"index": 6, "kind": "release", "resource_id": "repl-lock"},
            {"index": 7, "kind": "release", "resource_id": "log-3"},
            {"index": 8, "kind": "release", "resource_id": "log-1"},
        ],
    },
    {
        "id": "replica-us",
        "name": "Replica US",
        "priority": 2,
        "role": JobRole.REPLICA.value,
        "steps": [
            {"index": 0, "kind": "compute", "cost": 2.5, "label": "fetch batch"},
            {"index": 1, "kind": "acquire", "resource_id": "log-3"},
            {"index": 2, "kind": "stage", "cost": 2.0, "bytes": 4096, "label": "stage US batch"},
            {"index": 3, "kind": "acquire", "resource_id": "log-2"},
            {"index": 4, "kind": "stage", "cost": 2.0, "bytes": 4096, "label": "stage merge"},
            {"index": 5, "kind": "acquire", "resource_id": "repl-lock"},
            {"index": 6, "kind": "release", "resource_id": "repl-lock"},
            {"index": 7, "kind": "release", "resource_id": "log-2"},
            {"index": 8, "kind": "release", "resource_id": "log-3"},
        ],
    },
    {
        "id": "replica-apac",
        "name": "Replica APAC",
        "priority": 1,
        "role": JobRole.REPLICA.value,
        "steps": [
            {"index": 0, "kind": "compute", "cost": 1.5, "label": "fetch batch"},
            {"index": 1, "kind": "acquire", "resource_id": "log-2"},
            {"index": 2, "kind": "stage", "cost": 1.5, "bytes": 3072, "label": "stage APAC batch"},
            {"index": 3, "kind": "acquire", "resource_id": "log-1"},
            {"index": 4, "kind": "stage", "cost": 2.0, "bytes": 4096, "label": "stage merge"},
            {"index": 5, "kind": "acquire", "resource_id": "repl-lock"},
            {"index": 6, "kind": "release", "resource_id": "repl-lock"},
            {"index": 7, "kind": "release", "resource_id": "log-1"},
            {"index": 8, "kind": "release", "resource_id": "log-2"},
        ],
    },
    {
        "id": "compactor",
        "name": "Log compactor",
        "priority": 1,
        "role": JobRole.COMPACTOR.value,
        "steps": [
            {"index": 0, "kind": "compute", "cost": 1.0, "label": "scan segments"},
            {"index": 1, "kind": "acquire", "resource_id": "disk-a"},
            {"index": 2, "kind": "stage", "cost": 1.0, "bytes": 2048, "label": "stage compacted table"},
            {"index": 3, "kind": "release", "resource_id": "disk-a"},
        ],
    },
    {
        "id": "monitor",
        "name": "Cluster monitor",
        "priority": 0,
        "role": JobRole.MONITOR.value,
        "steps": [
            {"index": 0, "kind": "compute", "cost": 0.5, "label": "poll replication lag"},
            {"index": 1, "kind": "acquire", "resource_id": "disk-a"},
            {"index": 2, "kind": "release", "resource_id": "disk-a"},
        ],
    },
]


def seed(connection) -> None:
    """Insert the baseline cluster workload if it is not already present."""
    from .db import save_workload

    existing = connection.execute(
        "SELECT id FROM versions WHERE id = ?", (VERSION_ID,)
    ).fetchone()
    if existing is not None:
        return
    save_workload(
        connection,
        version_id=VERSION_ID,
        name=VERSION_NAME,
        description=VERSION_DESCRIPTION,
        jobs=JOBS,
        resources=RESOURCES,
        source="seed",
    )
