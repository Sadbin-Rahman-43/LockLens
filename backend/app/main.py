"""FastAPI application exposing the LockLens workbench over REST."""

from __future__ import annotations

import json
import os
import sqlite3
import uuid
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path

from fastapi import FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from .db import connect, init_db, load_workload_rows, save_run, save_workload
from .engine import build_workload, run_workload
from .models import Policy
from .seed import seed as seed_workload

BASE_DIR = Path(__file__).resolve().parent.parent
DB_PATH = Path(os.environ.get("LOCKLENS_DB", BASE_DIR / "locklens.db"))


@asynccontextmanager
async def lifespan(_: FastAPI):
    """Create the schema and seed the baseline workload on startup."""
    init_db(DB_PATH)
    connection = connect(DB_PATH)
    try:
        seed_workload(connection)
    finally:
        connection.close()
    yield


app = FastAPI(title="LockLens", version="1.0.0", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://127.0.0.1:5173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ----------------------------------------------------------------------
# Schemas
# ----------------------------------------------------------------------
class StepIn(BaseModel):
    index: int
    kind: str
    resource_id: str | None = None
    duration: int = 1
    cost: float = 0.0
    bytes: int = 0
    label: str = ""


class JobIn(BaseModel):
    id: str
    name: str
    priority: int = 0
    role: str = "replica"
    steps: list[StepIn] = Field(default_factory=list)


class ResourceIn(BaseModel):
    id: str
    name: str
    kind: str
    order_key: int


class WorkloadIn(BaseModel):
    name: str
    description: str = ""
    jobs: list[JobIn]
    resources: list[ResourceIn]


class RunIn(BaseModel):
    version_id: str
    policy: Policy


# ----------------------------------------------------------------------
# Versions
# ----------------------------------------------------------------------
@app.get("/api/versions")
def list_versions() -> list[dict]:
    connection = connect(DB_PATH)
    try:
        rows = connection.execute(
            "SELECT * FROM versions ORDER BY created_at DESC, id"
        ).fetchall()
        return [dict(row) for row in rows]
    finally:
        connection.close()


@app.get("/api/versions/{version_id}")
def get_version(version_id: str) -> dict:
    connection = connect(DB_PATH)
    try:
        version, jobs, resources = load_workload_rows(connection, version_id)
        return {"version": version, "jobs": jobs, "resources": resources}
    except KeyError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    finally:
        connection.close()


@app.post("/api/versions", status_code=201)
def create_version(payload: WorkloadIn) -> dict:
    version_id = uuid.uuid4().hex[:12]
    connection = connect(DB_PATH)
    try:
        save_workload(
            connection,
            version_id=version_id,
            name=payload.name,
            description=payload.description,
            jobs=[job.model_dump() for job in payload.jobs],
            resources=[resource.model_dump() for resource in payload.resources],
            source="gui",
            created_at=_now(),
        )
    finally:
        connection.close()
    return {"id": version_id, "name": payload.name}


# ----------------------------------------------------------------------
# Runs
# ----------------------------------------------------------------------
def _run_and_persist(version_id: str, policy: Policy) -> dict:
    connection = connect(DB_PATH)
    try:
        version, jobs, resources = load_workload_rows(connection, version_id)
    except KeyError as error:
        raise HTTPException(status_code=404, detail=str(error)) from error
    finally:
        connection.close()

    workload = build_workload(version_id, version["name"], jobs, resources)
    run_id = uuid.uuid4().hex[:12]
    result = run_workload(workload, policy, run_id=run_id)
    metrics = result.metrics

    connection = connect(DB_PATH)
    try:
        save_run(
            connection,
            run_id=run_id,
            version_id=version_id,
            policy=policy.value,
            status=metrics.status.value,
            started_at=_now(),
            finished_at=_now(),
            ticks=metrics.ticks,
            events=result.events,
            ownership_changes=[
                {
                    "tick": change.tick,
                    "resource_id": change.resource_id,
                    "previous_owner": change.previous_owner,
                    "new_owner": change.new_owner,
                    "reason": change.reason,
                }
                for change in result.ownership_changes
            ],
            wait_edges=[
                {
                    "tick": edge.tick,
                    "requester": edge.requester,
                    "holder": edge.holder,
                    "resource_id": edge.resource_id,
                }
                for edge in result.wait_edges
            ],
            incidents=[
                {
                    "id": incident.id,
                    "detected_tick": incident.detected_tick,
                    "cycle": list(incident.cycle),
                    "cycle_resources": list(incident.cycle_resources),
                    "characterization": incident.characterization,
                    "resolved": incident.resolved,
                }
                for incident in result.incidents
            ],
            recovery_actions=[
                {
                    "incident_id": action.incident_id,
                    "tick": action.tick,
                    "victim_job_id": action.victim_job_id,
                    "cost": action.cost,
                    "released_resources": list(action.released_resources),
                    "discarded_artifacts": list(action.discarded_artifacts),
                    "discarded_bytes": action.discarded_bytes,
                    "recomputation_cost": action.recomputation_cost,
                    "kind": action.kind,
                    "reason": action.reason,
                }
                for action in result.recovery_actions
            ],
            metrics={
                "policy": policy.value,
                "status": metrics.status.value,
                "frozen": metrics.frozen,
                "steps_executed": metrics.steps_executed,
                "ticks": metrics.ticks,
                "total_cost": metrics.total_cost,
                "discarded_bytes": metrics.discarded_bytes,
                "recomputation_cost": metrics.recomputation_cost,
                "victims": metrics.victims,
                "incidents": metrics.incidents,
                "finalized_at_tick": metrics.finalized_at_tick,
            },
        )
    finally:
        connection.close()

    return {
        "run_id": run_id,
        "version_id": version_id,
        "policy": policy.value,
        "status": metrics.status.value,
        "frozen": metrics.frozen,
        "steps_executed": metrics.steps_executed,
        "ticks": metrics.ticks,
        "total_cost": metrics.total_cost,
        "discarded_bytes": metrics.discarded_bytes,
        "recomputation_cost": metrics.recomputation_cost,
        "victims": metrics.victims,
        "incidents": metrics.incidents,
        "snapshots": [snapshot.to_dict() for snapshot in result.snapshots],
    }


@app.post("/api/runs", status_code=201)
def create_run(payload: RunIn) -> dict:
    """Run one saved workload under one policy."""
    return _run_and_persist(payload.version_id, payload.policy)


@app.post("/api/compare", status_code=201)
def compare_policies(payload: WorkloadIn | dict) -> dict:
    """Replay a workload under every policy and compare the outcomes.

    The runs are executed first so the comparison reflects the current
    workload, then the same comparison the read-only endpoint returns is
    produced, including the answer to the evaluation question.
    """
    version_id = payload.get("version_id") if isinstance(payload, dict) else None
    if not version_id:
        # No saved version: store the payload first, then compare.
        version_id = uuid.uuid4().hex[:12]
        connection = connect(DB_PATH)
        try:
            save_workload(
                connection,
                version_id=version_id,
                name=payload["name"],
                description=payload.get("description", ""),
                jobs=payload["jobs"],
                resources=payload["resources"],
                source="gui",
                created_at=_now(),
            )
        finally:
            connection.close()

    for policy in Policy:
        _run_and_persist(version_id, policy)

    return comparison(version_id)


@app.get("/api/runs")
def list_runs(version_id: str | None = None) -> list[dict]:
    connection = connect(DB_PATH)
    try:
        if version_id:
            rows = connection.execute(
                "SELECT m.*, r.started_at, r.finished_at FROM run_metrics m"
                " JOIN runs r ON r.id = m.run_id WHERE m.version_id = ?"
                " ORDER BY r.started_at DESC",
                (version_id,),
            ).fetchall()
        else:
            rows = connection.execute(
                "SELECT m.*, r.started_at, r.finished_at FROM run_metrics m"
                " JOIN runs r ON r.id = m.run_id ORDER BY r.started_at DESC"
            ).fetchall()
        return [dict(row) for row in rows]
    finally:
        connection.close()


@app.get("/api/runs/{run_id}")
def get_run(run_id: str) -> dict:
    connection = connect(DB_PATH)
    try:
        run = connection.execute("SELECT * FROM runs WHERE id = ?", (run_id,)).fetchone()
        if run is None:
            raise HTTPException(status_code=404, detail=f"unknown run: {run_id}")
        metrics = connection.execute(
            "SELECT * FROM run_metrics WHERE run_id = ?", (run_id,)
        ).fetchone()
        events = [
            dict(row)
            for row in connection.execute(
                "SELECT * FROM run_events WHERE run_id = ? ORDER BY tick, id", (run_id,)
            )
        ]
        ownership = [
            dict(row)
            for row in connection.execute(
                "SELECT * FROM ownership_changes WHERE run_id = ? ORDER BY tick, id", (run_id,)
            )
        ]
        edges = [
            dict(row)
            for row in connection.execute(
                "SELECT * FROM wait_edges WHERE run_id = ? ORDER BY tick, id", (run_id,)
            )
        ]
        incidents = [
            dict(row)
            for row in connection.execute(
                "SELECT * FROM incidents WHERE run_id = ? ORDER BY detected_tick", (run_id,)
            )
        ]
        actions = [
            dict(row)
            for row in connection.execute(
                "SELECT * FROM recovery_actions WHERE run_id = ? ORDER BY tick, id", (run_id,)
            )
        ]
        return {
            "run": dict(run),
            "metrics": dict(metrics) if metrics else {},
            "events": events,
            "ownership_changes": ownership,
            "wait_edges": edges,
            "incidents": incidents,
            "recovery_actions": actions,
        }
    finally:
        connection.close()


@app.get("/api/runs/{run_id}/snapshots")
def run_snapshots(run_id: str) -> dict:
    """The snapshot stream for a run, so the player can re-sync after a reload.

    The engine is a batch producer: it records one snapshot per tick and the
    browser plays that stream back. This endpoint serves the stream on its own
    so a page reload can resume a run without re-executing it.
    """
    connection = connect(DB_PATH)
    try:
        run = connection.execute(
            "SELECT id, version_id, policy, status, ticks FROM runs WHERE id = ?",
            (run_id,),
        ).fetchone()
        if run is None:
            raise HTTPException(status_code=404, detail=f"unknown run: {run_id}")

        events = [
            dict(row)
            for row in connection.execute(
                "SELECT tick, job_id, event_type, detail FROM run_events"
                " WHERE run_id = ? ORDER BY tick, id",
                (run_id,),
            )
        ]
        by_tick: dict[int, list[str]] = {}
        for event in events:
            by_tick.setdefault(event["tick"], []).append(event["detail"])

        snapshots = []
        for tick in range(1, run["ticks"] + 1):
            jobs = _jobs_at_tick(connection, run_id, tick)
            ownership = _ownership_at_tick(connection, run_id, tick)
            edges = _edges_at_tick(connection, run_id, tick)
            snapshots.append(
                {
                    "tick": tick,
                    "policy": run["policy"],
                    "jobs": jobs,
                    "ownership": ownership,
                    "wait_edges": edges,
                    "events": by_tick.get(tick, []),
                }
            )

        return {
            "run_id": run_id,
            "version_id": run["version_id"],
            "policy": run["policy"],
            "status": run["status"],
            "ticks": run["ticks"],
            "snapshots": snapshots,
        }
    finally:
        connection.close()


def _jobs_at_tick(
    connection: sqlite3.Connection, run_id: str, tick: int
) -> list[dict]:
    """Replay job state at a tick from the recorded events."""
    rows = connection.execute(
        "SELECT job_id, event_type, detail FROM run_events"
        " WHERE run_id = ? AND job_id IS NOT NULL AND tick <= ?"
        " ORDER BY tick, id",
        (run_id, tick),
    ).fetchall()

    state: dict[str, dict] = {}
    for row in rows:
        job_id = row["job_id"]
        entry = state.setdefault(
            job_id,
            {
                "job_id": job_id,
                "name": job_id,
                "state": "READY",
                "step_index": 0,
                "holding": [],
                "waiting_for": None,
                "priority": 0,
                "role": "replica",
            },
        )
        detail = row["detail"] or ""
        kind = row["event_type"]
        if kind == "acquire":
            resource = detail.split()[-1]
            if resource not in entry["holding"]:
                entry["holding"].append(resource)
        elif kind == "release":
            resource = detail.split()[-1]
            entry["holding"] = [r for r in entry["holding"] if r != resource]
        elif kind == "block":
            entry["state"] = "BLOCKED"
            parts = detail.split()
            if len(parts) >= 6:
                entry["waiting_for"] = parts[-1]
        elif kind in {"preemption", "recovery"}:
            entry["state"] = "READY"
            entry["holding"] = []
            entry["waiting_for"] = None
        elif kind == "job_done":
            entry["state"] = "DONE"

    return list(state.values())


def _ownership_at_tick(
    connection: sqlite3.Connection, run_id: str, tick: int
) -> dict[str, str | None]:
    """The mutex ledger as of a tick, from the ownership change history."""
    rows = connection.execute(
        "SELECT resource_id, new_owner FROM ownership_changes"
        " WHERE run_id = ? AND tick <= ? ORDER BY tick, id",
        (run_id, tick),
    ).fetchall()
    ownership: dict[str, str | None] = {}
    for row in rows:
        ownership[row["resource_id"]] = row["new_owner"]
    return ownership


def _edges_at_tick(
    connection: sqlite3.Connection, run_id: str, tick: int
) -> list[dict]:
    """The wait edges as of a tick, from the recorded edge history."""
    rows = connection.execute(
        "SELECT requester, holder, resource_id, tick FROM wait_edges"
        " WHERE run_id = ? AND tick <= ? ORDER BY tick, id",
        (run_id, tick),
    ).fetchall()
    edges: dict[tuple[str, str], dict] = {}
    for row in rows:
        edges[(row["requester"], row["holder"])] = {
            "requester": row["requester"],
            "holder": row["holder"],
            "resource_id": row["resource_id"],
            "tick": row["tick"],
        }
    return list(edges.values())


@app.get("/api/comparison/{version_id}")
def comparison(version_id: str) -> dict:
    """Cross-policy comparison computed from persisted metrics.

    Each policy is represented once, by its most recent run. Replaying the
    same workload many times accumulates rows, and showing every historical
    run would duplicate a policy in the comparison table.
    """
    connection = connect(DB_PATH)
    try:
        rows = connection.execute(
            "SELECT m.*, r.started_at FROM run_metrics m"
            " JOIN runs r ON r.id = m.run_id"
            " WHERE m.version_id = ?"
            " ORDER BY r.started_at ASC, m.run_id ASC",
            (version_id,),
        ).fetchall()
        if not rows:
            raise HTTPException(
                status_code=404, detail=f"no runs recorded for version {version_id}"
            )

        latest: dict[str, dict] = {}
        for row in rows:
            run = dict(row)
            latest[run["policy"]] = run

        runs = list(latest.values())
        best = min(
            (run for run in runs if not run["frozen"]),
            key=lambda run: (run["recomputation_cost"], run["discarded_bytes"]),
            default=None,
        )
        return {
            "version_id": version_id,
            "runs": runs,
            "answer": (
                {
                    "policy": best["policy"],
                    "recomputation_cost": best["recomputation_cost"],
                    "discarded_bytes": best["discarded_bytes"],
                    "steps_executed": best["steps_executed"],
                }
                if best
                else None
            ),
        }
    finally:
        connection.close()


@app.get("/api/health")
def health() -> dict:
    return {"status": "ok", "db": str(DB_PATH)}
