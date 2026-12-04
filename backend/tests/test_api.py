"""API and persistence tests using a temporary database."""

from __future__ import annotations

import json
import sys
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import app.main as main_module  # noqa: E402

VERSION = "v2-cluster"
POLICIES = ("unrestricted", "prevention", "preemption", "detect_recover")


@pytest.fixture()
def client(tmp_path, monkeypatch):
    """A TestClient bound to a throwaway database."""
    db_path = tmp_path / "test.db"
    monkeypatch.setattr(main_module, "DB_PATH", db_path)

    with TestClient(main_module.app) as test_client:
        yield test_client


def test_health(client):
    response = client.get("/api/health")
    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_seed_workload_is_available(client):
    response = client.get("/api/versions")
    assert response.status_code == 200

    versions = response.json()
    assert len(versions) == 1
    assert versions[0]["id"] == VERSION


def test_version_detail_includes_jobs_and_resources(client):
    response = client.get(f"/api/versions/{VERSION}")
    assert response.status_code == 200

    body = response.json()
    assert len(body["jobs"]) == 5
    assert len(body["resources"]) == 5
    assert body["jobs"][0]["steps"]

    # The cluster domain: replicas, segments, disks, replication locks.
    roles = {job["role"] for job in body["jobs"]}
    assert "replica" in roles
    kinds = {resource["kind"] for resource in body["resources"]}
    assert "log_segment" in kinds
    assert "disk" in kinds


def test_run_persists_metrics(client):
    response = client.post(
        "/api/runs", json={"version_id": VERSION, "policy": "unrestricted"}
    )
    assert response.status_code == 201

    body = response.json()
    assert body["frozen"] is True
    assert body["incidents"] == 1
    assert body["snapshots"]

    runs = client.get("/api/runs").json()
    assert len(runs) == 1
    assert runs[0]["policy"] == "unrestricted"
    assert runs[0]["frozen"] == 1


def test_run_detail_contains_the_evidence(client):
    run = client.post(
        "/api/runs", json={"version_id": VERSION, "policy": "detect_recover"}
    ).json()

    detail = client.get(f"/api/runs/{run['run_id']}").json()

    assert detail["metrics"]["victims"] == 1
    assert len(detail["incidents"]) == 1
    assert len(detail["recovery_actions"]) == 1
    assert detail["ownership_changes"]
    assert detail["wait_edges"]
    assert detail["events"]

    # The cycle is a three-replica ring.
    cycle = json.loads(detail["incidents"][0]["cycle"])
    assert len(cycle) == 4  # three jobs, with the first repeated at the end
    assert len(set(cycle)) == 3
    assert cycle[0] == cycle[-1]
    assert set(cycle) == {"replica-eu", "replica-us", "replica-apac"}


def test_preemption_action_is_recorded_with_its_own_kind(client):
    run = client.post(
        "/api/runs", json={"version_id": VERSION, "policy": "preemption"}
    ).json()

    detail = client.get(f"/api/runs/{run['run_id']}").json()

    assert detail["metrics"]["victims"] >= 1
    kinds = {action["kind"] for action in detail["recovery_actions"]}
    assert "preemption" in kinds


def test_snapshots_endpoint_serves_the_stream(client):
    run = client.post(
        "/api/runs", json={"version_id": VERSION, "policy": "unrestricted"}
    ).json()

    response = client.get(f"/api/runs/{run['run_id']}/snapshots")
    assert response.status_code == 200

    body = response.json()
    assert body["run_id"] == run["run_id"]
    assert body["policy"] == "unrestricted"
    assert len(body["snapshots"]) > 0

    first = body["snapshots"][0]
    assert first["tick"] == 1
    assert "jobs" in first
    assert "ownership" in first
    assert "wait_edges" in first


def test_snapshots_endpoint_rejects_an_unknown_run(client):
    assert client.get("/api/runs/nope/snapshots").status_code == 404


def test_comparison_answers_the_evaluation_question(client):
    for policy in POLICIES:
        client.post("/api/runs", json={"version_id": VERSION, "policy": policy})

    response = client.get(f"/api/comparison/{VERSION}")
    assert response.status_code == 200

    body = response.json()
    assert len(body["runs"]) == 4
    assert body["answer"] is not None

    policies = {run["policy"]: run for run in body["runs"]}
    assert policies["unrestricted"]["frozen"] == 1
    assert policies["prevention"]["frozen"] == 0
    assert policies["preemption"]["frozen"] == 0
    assert policies["detect_recover"]["frozen"] == 0


def test_comparison_picks_a_policy_that_did_not_freeze(client):
    for policy in POLICIES:
        client.post("/api/runs", json={"version_id": VERSION, "policy": policy})

    answer = client.get(f"/api/comparison/{VERSION}").json()["answer"]
    assert answer["policy"] in {"prevention", "preemption", "detect_recover"}


def test_comparison_distinguishes_preemption_from_recovery(client):
    for policy in POLICIES:
        client.post("/api/runs", json={"version_id": VERSION, "policy": policy})

    runs = {
        run["policy"]: run
        for run in client.get(f"/api/comparison/{VERSION}").json()["runs"]
    }

    # Preemption sacrifices more work than recovery, which picks the cheapest.
    assert runs["preemption"]["discarded_bytes"] > runs["detect_recover"]["discarded_bytes"]


def test_compare_endpoint_replays_and_answers(client):
    """POST /api/compare runs every policy and returns the answer."""
    response = client.post("/api/compare", json={"version_id": VERSION})
    assert response.status_code == 201

    body = response.json()
    assert len(body["runs"]) == 4
    assert body["answer"] is not None
    assert body["answer"]["policy"] in {
        "prevention",
        "preemption",
        "detect_recover",
    }

    # The replay is persisted, so the read-only endpoint agrees.
    stored = client.get(f"/api/comparison/{VERSION}").json()
    assert len(stored["runs"]) == 4


def test_comparison_shows_each_policy_once(client):
    """Replaying the same policy must not duplicate its row."""
    for _ in range(3):
        for policy in POLICIES:
            client.post("/api/runs", json={"version_id": VERSION, "policy": policy})

    runs = client.get(f"/api/comparison/{VERSION}").json()["runs"]
    policies = [run["policy"] for run in runs]

    assert len(policies) == len(set(policies))
    assert set(policies) == set(POLICIES)


def test_comparison_uses_the_latest_run_per_policy(client):
    """Each policy is represented by its most recent run."""
    for policy in POLICIES:
        client.post("/api/runs", json={"version_id": VERSION, "policy": policy})

    first_ids = {
        run["policy"]: run["run_id"]
        for run in client.get(f"/api/comparison/{VERSION}").json()["runs"]
    }

    # Replay only one policy; the comparison should now point at the new run.
    new_run = client.post(
        "/api/runs", json={"version_id": VERSION, "policy": "unrestricted"}
    ).json()

    runs = client.get(f"/api/comparison/{VERSION}").json()["runs"]
    by_policy = {run["policy"]: run["run_id"] for run in runs}

    assert by_policy["unrestricted"] == new_run["run_id"]
    assert by_policy["prevention"] == first_ids["prevention"]


def test_unknown_version_returns_404(client):
    response = client.post(
        "/api/runs", json={"version_id": "nope", "policy": "unrestricted"}
    )
    assert response.status_code == 404


def test_runs_can_be_filtered_by_version(client):
    client.post("/api/runs", json={"version_id": VERSION, "policy": "unrestricted"})

    assert len(client.get(f"/api/runs?version_id={VERSION}").json()) == 1
    assert client.get("/api/runs?version_id=other").json() == []
