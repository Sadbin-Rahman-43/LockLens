"""SQLite schema and persistence helpers for LockLens.

The schema is intentionally flat and explicit: eleven tables that store the
workload versions, the engine events, the ownership ledger, the wait-for
edges, the incidents, the victim decisions, and the run metrics. Every table
has a foreign key back to ``runs`` or ``versions`` so a run can be replayed
and audited end to end.
"""

from __future__ import annotations

import json
import sqlite3
from pathlib import Path
from typing import Any, Iterable

SCHEMA = """
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS versions (
    id            TEXT PRIMARY KEY,
    name          TEXT NOT NULL,
    description   TEXT NOT NULL DEFAULT '',
    created_at    TEXT NOT NULL,
    source        TEXT NOT NULL DEFAULT 'seed'
);

CREATE TABLE IF NOT EXISTS resources (
    id            TEXT NOT NULL,
    version_id    TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    kind          TEXT NOT NULL,
    order_key     INTEGER NOT NULL,
    PRIMARY KEY (version_id, id)
);

CREATE TABLE IF NOT EXISTS jobs (
    id            TEXT NOT NULL,
    version_id    TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    name          TEXT NOT NULL,
    priority      INTEGER NOT NULL DEFAULT 0,
    role          TEXT NOT NULL DEFAULT 'replica',
    PRIMARY KEY (version_id, id)
);

CREATE TABLE IF NOT EXISTS steps (
    version_id    TEXT NOT NULL,
    job_id        TEXT NOT NULL,
    step_index    INTEGER NOT NULL,
    kind          TEXT NOT NULL,
    resource_id   TEXT,
    duration      INTEGER NOT NULL DEFAULT 1,
    cost          REAL NOT NULL DEFAULT 0,
    bytes         INTEGER NOT NULL DEFAULT 0,
    label         TEXT NOT NULL DEFAULT '',
    PRIMARY KEY (version_id, job_id, step_index),
    FOREIGN KEY (version_id, job_id) REFERENCES jobs(version_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS runs (
    id                TEXT PRIMARY KEY,
    version_id        TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    policy            TEXT NOT NULL,
    status            TEXT NOT NULL,
    started_at        TEXT NOT NULL,
    finished_at       TEXT,
    ticks             INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS run_events (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    tick          INTEGER NOT NULL,
    job_id        TEXT,
    event_type    TEXT NOT NULL,
    detail        TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS ownership_changes (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    tick          INTEGER NOT NULL,
    resource_id   TEXT NOT NULL,
    previous_owner TEXT,
    new_owner     TEXT,
    reason        TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS wait_edges (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    tick          INTEGER NOT NULL,
    requester     TEXT NOT NULL,
    holder        TEXT NOT NULL,
    resource_id   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS incidents (
    id                TEXT PRIMARY KEY,
    run_id            TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    detected_tick     INTEGER NOT NULL,
    cycle             TEXT NOT NULL,
    cycle_resources   TEXT NOT NULL,
    characterization  TEXT NOT NULL DEFAULT '',
    resolved          INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS recovery_actions (
    id                INTEGER PRIMARY KEY AUTOINCREMENT,
    incident_id       TEXT NOT NULL DEFAULT '',
    run_id            TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    tick              INTEGER NOT NULL,
    victim_job_id     TEXT NOT NULL,
    cost              REAL NOT NULL,
    released_resources TEXT NOT NULL,
    discarded_artifacts TEXT NOT NULL,
    discarded_bytes   INTEGER NOT NULL DEFAULT 0,
    recomputation_cost REAL NOT NULL DEFAULT 0,
    kind              TEXT NOT NULL DEFAULT 'recovery',
    reason            TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS run_metrics (
    run_id            TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    version_id        TEXT NOT NULL REFERENCES versions(id) ON DELETE CASCADE,
    policy            TEXT NOT NULL,
    status            TEXT NOT NULL,
    frozen            INTEGER NOT NULL DEFAULT 0,
    steps_executed    INTEGER NOT NULL DEFAULT 0,
    ticks             INTEGER NOT NULL DEFAULT 0,
    total_cost        REAL NOT NULL DEFAULT 0,
    discarded_bytes   INTEGER NOT NULL DEFAULT 0,
    recomputation_cost REAL NOT NULL DEFAULT 0,
    victims           INTEGER NOT NULL DEFAULT 0,
    incidents         INTEGER NOT NULL DEFAULT 0,
    finalized_at_tick INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_runs_version ON runs(version_id);
CREATE INDEX IF NOT EXISTS idx_events_run ON run_events(run_id, tick);
CREATE INDEX IF NOT EXISTS idx_ownership_run ON ownership_changes(run_id, tick);
CREATE INDEX IF NOT EXISTS idx_wait_edges_run ON wait_edges(run_id, tick);
"""

DB_FILENAME = "locklens.db"


def connect(db_path: str | Path) -> sqlite3.Connection:
    """Open a connection with row access by name and foreign keys enforced."""
    connection = sqlite3.connect(str(db_path), check_same_thread=False)
    connection.row_factory = sqlite3.Row
    connection.execute("PRAGMA foreign_keys = ON")
    return connection


def init_db(db_path: str | Path) -> None:
    """Create the schema if it does not exist yet, then migrate it."""
    connection = connect(db_path)
    try:
        connection.executescript(SCHEMA)
        _migrate(connection)
        connection.commit()
    finally:
        connection.close()


def _migrate(connection: sqlite3.Connection) -> None:
    """Bring an existing database up to the current schema.

    The preemption policy records actions that are not tied to a deadlock
    incident, so ``recovery_actions.incident_id`` no longer references the
    incidents table. Rebuild it when an older database still has that
    constraint.
    """
    columns = {
        row["name"]
        for row in connection.execute("PRAGMA table_info(recovery_actions)")
    }
    if "kind" not in columns:
        connection.execute(
            "ALTER TABLE recovery_actions ADD COLUMN kind TEXT NOT NULL DEFAULT 'recovery'"
        )

    foreign_keys = list(connection.execute("PRAGMA foreign_key_list(recovery_actions)"))
    points_at_incidents = any(
        row["table"] == "incidents" for row in foreign_keys
    )
    if not points_at_incidents:
        return

    # Rebuild without the incidents foreign key.
    connection.execute("PRAGMA foreign_keys = OFF")
    connection.execute("ALTER TABLE recovery_actions RENAME TO recovery_actions_old")
    connection.execute(
        """
        CREATE TABLE recovery_actions (
            id                INTEGER PRIMARY KEY AUTOINCREMENT,
            incident_id       TEXT NOT NULL DEFAULT '',
            run_id            TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
            tick              INTEGER NOT NULL,
            victim_job_id     TEXT NOT NULL,
            cost              REAL NOT NULL,
            released_resources TEXT NOT NULL,
            discarded_artifacts TEXT NOT NULL,
            discarded_bytes   INTEGER NOT NULL DEFAULT 0,
            recomputation_cost REAL NOT NULL DEFAULT 0,
            kind              TEXT NOT NULL DEFAULT 'recovery',
            reason            TEXT NOT NULL DEFAULT ''
        )
        """
    )
    connection.execute(
        "INSERT INTO recovery_actions"
        " (id, incident_id, run_id, tick, victim_job_id, cost, released_resources,"
        "  discarded_artifacts, discarded_bytes, recomputation_cost, kind, reason)"
        " SELECT id, incident_id, run_id, tick, victim_job_id, cost, released_resources,"
        "  discarded_artifacts, discarded_bytes, recomputation_cost, 'recovery', reason"
        " FROM recovery_actions_old"
    )
    connection.execute("DROP TABLE recovery_actions_old")
    connection.execute("PRAGMA foreign_keys = ON")


def _json_list(values: Iterable[str]) -> str:
    return json.dumps(list(values))


def save_workload(
    connection: sqlite3.Connection,
    version_id: str,
    name: str,
    description: str,
    jobs: Iterable[dict],
    resources: Iterable[dict],
    source: str = "seed",
    created_at: str = "",
) -> None:
    """Persist an immutable workload version."""
    connection.execute(
        "INSERT OR REPLACE INTO versions (id, name, description, created_at, source)"
        " VALUES (?, ?, ?, ?, ?)",
        (version_id, name, description, created_at, source),
    )
    for resource in resources:
        connection.execute(
            "INSERT OR REPLACE INTO resources (version_id, id, name, kind, order_key)"
            " VALUES (?, ?, ?, ?, ?)",
            (
                version_id,
                resource["id"],
                resource["name"],
                resource["kind"],
                resource["order_key"],
            ),
        )
    for job in jobs:
        connection.execute(
            "INSERT OR REPLACE INTO jobs (version_id, id, name, priority, role)"
            " VALUES (?, ?, ?, ?, ?)",
            (
                version_id,
                job["id"],
                job["name"],
                job.get("priority", 0),
                job.get("role", "replica"),
            ),
        )
        for step in job.get("steps", []):
            connection.execute(
                "INSERT OR REPLACE INTO steps"
                " (version_id, job_id, step_index, kind, resource_id, duration, cost, bytes, label)"
                " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                (
                    version_id,
                    job["id"],
                    step["index"],
                    step["kind"],
                    step.get("resource_id"),
                    step.get("duration", 1),
                    step.get("cost", 0.0),
                    step.get("bytes", 0),
                    step.get("label", ""),
                ),
            )
    connection.commit()


def load_workload_rows(
    connection: sqlite3.Connection, version_id: str
) -> tuple[dict, list[dict], list[dict]]:
    """Read a version back as (version, jobs, resources) dictionaries."""
    version = connection.execute(
        "SELECT * FROM versions WHERE id = ?", (version_id,)
    ).fetchone()
    if version is None:
        raise KeyError(f"unknown version: {version_id}")
    resources = [
        dict(row)
        for row in connection.execute(
            "SELECT * FROM resources WHERE version_id = ? ORDER BY order_key, id",
            (version_id,),
        )
    ]
    jobs = []
    for row in connection.execute(
        "SELECT * FROM jobs WHERE version_id = ? ORDER BY id", (version_id,)
    ):
        job = dict(row)
        job["steps"] = [
            dict(step)
            for step in connection.execute(
                "SELECT * FROM steps WHERE version_id = ? AND job_id = ? ORDER BY step_index",
                (version_id, job["id"]),
            )
        ]
        jobs.append(job)
    return dict(version), jobs, resources


def save_run(
    connection: sqlite3.Connection,
    run_id: str,
    version_id: str,
    policy: str,
    status: str,
    started_at: str,
    finished_at: str | None,
    ticks: int,
    events: list[dict],
    ownership_changes: list[dict],
    wait_edges: list[dict],
    incidents: list[dict],
    recovery_actions: list[dict],
    metrics: dict,
) -> None:
    """Write an entire run and all of its evidence in one transaction."""
    connection.execute(
        "INSERT OR REPLACE INTO runs"
        " (id, version_id, policy, status, started_at, finished_at, ticks)"
        " VALUES (?, ?, ?, ?, ?, ?, ?)",
        (run_id, version_id, policy, status, started_at, finished_at, ticks),
    )
    connection.executemany(
        "INSERT INTO run_events (run_id, tick, job_id, event_type, detail)"
        " VALUES (?, ?, ?, ?, ?)",
        [
            (
                run_id,
                event["tick"],
                event.get("job_id"),
                event["event_type"],
                event.get("detail", ""),
            )
            for event in events
        ],
    )
    connection.executemany(
        "INSERT INTO ownership_changes"
        " (run_id, tick, resource_id, previous_owner, new_owner, reason)"
        " VALUES (?, ?, ?, ?, ?, ?)",
        [
            (
                run_id,
                change["tick"],
                change["resource_id"],
                change.get("previous_owner"),
                change.get("new_owner"),
                change.get("reason", ""),
            )
            for change in ownership_changes
        ],
    )
    connection.executemany(
        "INSERT INTO wait_edges (run_id, tick, requester, holder, resource_id)"
        " VALUES (?, ?, ?, ?, ?)",
        [
            (run_id, edge["tick"], edge["requester"], edge["holder"], edge["resource_id"])
            for edge in wait_edges
        ],
    )
    for incident in incidents:
        connection.execute(
            "INSERT OR REPLACE INTO incidents"
            " (id, run_id, detected_tick, cycle, cycle_resources, characterization, resolved)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            (
                incident["id"],
                run_id,
                incident["detected_tick"],
                _json_list(incident["cycle"]),
                _json_list(incident["cycle_resources"]),
                incident.get("characterization", ""),
                1 if incident.get("resolved") else 0,
            ),
        )
    for action in recovery_actions:
        connection.execute(
            "INSERT INTO recovery_actions"
            " (incident_id, run_id, tick, victim_job_id, cost, released_resources,"
            "  discarded_artifacts, discarded_bytes, recomputation_cost, kind, reason)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                action["incident_id"],
                run_id,
                action["tick"],
                action["victim_job_id"],
                action["cost"],
                _json_list(action["released_resources"]),
                _json_list(action["discarded_artifacts"]),
                action["discarded_bytes"],
                action["recomputation_cost"],
                action.get("kind", "recovery"),
                action.get("reason", ""),
            ),
        )
    connection.execute(
        "INSERT OR REPLACE INTO run_metrics"
        " (run_id, version_id, policy, status, frozen, steps_executed, ticks, total_cost,"
        "  discarded_bytes, recomputation_cost, victims, incidents, finalized_at_tick)"
        " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        (
            run_id,
            version_id,
            metrics["policy"],
            metrics["status"],
            1 if metrics["frozen"] else 0,
            metrics["steps_executed"],
            metrics["ticks"],
            metrics["total_cost"],
            metrics["discarded_bytes"],
            metrics["recomputation_cost"],
            metrics["victims"],
            metrics["incidents"],
            metrics.get("finalized_at_tick", 0),
        ),
    )
    connection.commit()


def rows_to_dicts(rows: Iterable[sqlite3.Row]) -> list[dict[str, Any]]:
    """Convert sqlite rows to plain dictionaries."""
    return [dict(row) for row in rows]
