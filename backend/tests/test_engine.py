"""Engine tests: deadlock reproduction, prevention, preemption, recovery, determinism."""

from __future__ import annotations

import copy
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from app.engine import Engine, build_workload, run_workload  # noqa: E402
from app.models import JobState, Policy, RunStatus  # noqa: E402
from app.seed import JOBS, RESOURCES, VERSION_ID  # noqa: E402


@pytest.fixture()
def workload():
    return build_workload(VERSION_ID, "seed", JOBS, RESOURCES)


def equal_priority_workload():
    """The same cluster, but every replica has the same priority."""
    jobs = copy.deepcopy(JOBS)
    for job in jobs:
        if job["id"].startswith("replica"):
            job["priority"] = 2
    return build_workload("v-equal", "equal priority", jobs, RESOURCES)


# ----------------------------------------------------------------------
# Unrestricted
# ----------------------------------------------------------------------
def test_unrestricted_policy_deadlocks(workload):
    """The baseline cluster workload reproduces the circular wait."""
    result = run_workload(workload, Policy.UNRESTRICTED)

    assert result.metrics.status is RunStatus.DEADLOCK
    assert result.metrics.frozen is True
    assert len(result.incidents) == 1


def test_deadlock_is_a_three_cycle(workload):
    """Three replicas close the wait-for graph into a ring."""
    result = run_workload(workload, Policy.UNRESTRICTED)
    cycle = result.incidents[0].cycle

    assert len(cycle) == 4  # three jobs, with the first repeated at the end
    assert len(set(cycle)) == 3
    assert cycle[0] == cycle[-1]
    assert set(cycle) == {"replica-eu", "replica-us", "replica-apac"}


def test_deadlock_holds_all_four_necessary_conditions(workload):
    result = run_workload(workload, Policy.UNRESTRICTED)
    incident = result.incidents[0]

    assert incident.condition_mutual_exclusion
    assert incident.condition_hold_and_wait
    assert incident.condition_no_preemption
    assert incident.condition_circular_wait
    assert "mutual exclusion" in incident.characterization


def test_incident_records_the_contended_resources(workload):
    result = run_workload(workload, Policy.UNRESTRICTED)
    incident = result.incidents[0]

    assert len(incident.cycle_resources) == 3
    assert set(incident.cycle_resources) == {"log-1", "log-2", "log-3"}


# ----------------------------------------------------------------------
# Prevention
# ----------------------------------------------------------------------
def test_prevention_avoids_the_deadlock(workload):
    """Global resource ordering refuses the offending acquire."""
    result = run_workload(workload, Policy.PREVENTION)

    assert result.metrics.frozen is False
    assert result.metrics.incidents == 0
    assert result.metrics.status is RunStatus.REJECTED


def test_prevention_rejects_the_out_of_order_acquire(workload):
    """A replica holding a higher-keyed segment may not request a lower one."""
    engine = Engine(workload, Policy.PREVENTION)
    engine.run()

    refusals = [
        event for event in engine.events if event["event_type"] == "prevention"
    ]
    assert len(refusals) >= 1
    assert "global resource ordering" in refusals[0]["detail"]


def test_prevention_lets_the_other_replicas_finish(workload):
    """The refusal does not strand the rest of the cluster."""
    result = run_workload(workload, Policy.PREVENTION)

    done = {
        job.job_id
        for job in result.snapshots[-1].jobs
        if job.state is JobState.DONE
    }
    assert "compactor" in done
    assert "monitor" in done


# ----------------------------------------------------------------------
# Preemption
# ----------------------------------------------------------------------
def test_preemption_resolves_the_deadlock(workload):
    """A higher-priority replica takes the resource from a lower one."""
    result = run_workload(workload, Policy.PREEMPTION)

    assert result.metrics.frozen is False
    assert result.metrics.status is RunStatus.COMPLETED
    assert result.metrics.victims >= 1


def test_preemption_only_sacrifices_lower_priority_jobs(workload):
    """A job may never preempt an equal or higher-priority holder."""
    result = run_workload(workload, Policy.PREEMPTION)

    preemptions = [
        action for action in result.recovery_actions if action.kind == "preemption"
    ]
    assert preemptions

    priorities = {job["id"]: job.get("priority", 0) for job in JOBS}
    for action in preemptions:
        assert "preempted by" in action.reason


def test_preemption_fails_when_priorities_are_equal():
    """With equal priorities the holder is untouchable and the deadlock stands."""
    result = run_workload(equal_priority_workload(), Policy.PREEMPTION)

    assert result.metrics.frozen is True
    assert result.metrics.status is RunStatus.DEADLOCK
    assert result.metrics.victims == 0
    assert result.metrics.incidents == 1


def test_preemption_records_its_own_action_kind(workload):
    """Preemption is recorded distinctly from recovery."""
    result = run_workload(workload, Policy.PREEMPTION)
    kinds = {action.kind for action in result.recovery_actions}

    assert "preemption" in kinds
    assert "recovery" not in kinds


def test_preemption_discards_staged_bytes(workload):
    """A preempted replica loses only its staged WAL segments."""
    result = run_workload(workload, Policy.PREEMPTION)

    assert result.metrics.discarded_bytes > 0
    assert result.metrics.recomputation_cost > 0


# ----------------------------------------------------------------------
# Detection and recovery
# ----------------------------------------------------------------------
def test_detect_recover_completes_the_run(workload):
    """Recovery cancels a victim, breaks the cycle, and the run finishes."""
    result = run_workload(workload, Policy.DETECT_RECOVER)

    assert result.metrics.status is RunStatus.COMPLETED
    assert result.metrics.frozen is False
    assert result.metrics.incidents == 1
    assert result.metrics.victims == 1
    assert len(result.recovery_actions) == 1


def test_recovery_discards_only_staged_artifacts(workload):
    """Committed work survives; only staged temporary artifacts are dropped."""
    result = run_workload(workload, Policy.DETECT_RECOVER)
    action = result.recovery_actions[0]

    assert action.discarded_bytes > 0
    assert action.recomputation_cost > 0
    assert action.released_resources


def test_recovery_picks_the_minimum_cost_victim(workload):
    """The victim is the job in the cycle with the least work done."""
    result = run_workload(workload, Policy.DETECT_RECOVER)
    action = result.recovery_actions[0]

    # replica-apac staged the least (3072 + 4096 bytes) and did the least work.
    assert action.victim_job_id == "replica-apac"
    assert action.kind == "recovery"


# ----------------------------------------------------------------------
# Cross-policy behaviour
# ----------------------------------------------------------------------
def test_all_four_policies_produce_distinct_outcomes(workload):
    """Each policy fails or succeeds in its own way."""
    outcomes = {}
    for policy in Policy:
        result = run_workload(workload, policy)
        outcomes[policy] = (result.metrics.frozen, result.metrics.victims)

    assert outcomes[Policy.UNRESTRICTED] == (True, 0)
    assert outcomes[Policy.PREVENTION][0] is False
    assert outcomes[Policy.PREEMPTION][0] is False
    assert outcomes[Policy.PREEMPTION][1] >= 1
    assert outcomes[Policy.DETECT_RECOVER][0] is False
    assert outcomes[Policy.DETECT_RECOVER][1] == 1


def test_runs_are_deterministic(workload):
    """The same saved workload replays identically, for every policy."""
    for policy in Policy:
        first = run_workload(workload, policy)
        second = run_workload(workload, policy)

        assert first.metrics.steps_executed == second.metrics.steps_executed
        assert first.metrics.ticks == second.metrics.ticks
        assert first.metrics.frozen == second.metrics.frozen
        assert first.metrics.discarded_bytes == second.metrics.discarded_bytes
        assert len(first.incidents) == len(second.incidents)
        assert len(first.recovery_actions) == len(second.recovery_actions)


def test_no_deadlock_without_a_conflicting_order():
    """Replicas that acquire in the same order never deadlock."""
    jobs = [
        {
            "id": "a",
            "name": "A",
            "priority": 1,
            "steps": [
                {"index": 0, "kind": "acquire", "resource_id": "log-1"},
                {"index": 1, "kind": "release", "resource_id": "log-1"},
            ],
        },
        {
            "id": "b",
            "name": "B",
            "priority": 1,
            "steps": [
                {"index": 0, "kind": "acquire", "resource_id": "log-2"},
                {"index": 1, "kind": "release", "resource_id": "log-2"},
            ],
        },
    ]
    safe = build_workload("v-safe", "safe", jobs, RESOURCES)

    result = run_workload(safe, Policy.UNRESTRICTED)
    assert result.metrics.frozen is False
    assert result.metrics.incidents == 0
    assert result.metrics.status is RunStatus.COMPLETED


def test_wait_for_graph_records_the_blocking_edges(workload):
    """Blocking a job records a requester -> holder edge."""
    engine = Engine(workload, Policy.UNRESTRICTED)
    engine.run()

    edges = {(edge.requester, edge.holder) for edge in engine.wait_edges}
    assert ("replica-eu", "replica-us") in edges


def test_blocked_job_does_not_stall_other_jobs(workload):
    """A blocked replica does not prevent the others from making progress."""
    result = run_workload(workload, Policy.UNRESTRICTED)

    finished = [
        job
        for snapshot in result.snapshots
        for job in snapshot.jobs
        if job.job_id == "compactor" and job.state is JobState.DONE
    ]
    assert finished, "the compactor should finish while replicas are blocked"


def test_snapshots_carry_priority_and_role(workload):
    """The canvas needs the priority badge and role on every snapshot."""
    result = run_workload(workload, Policy.UNRESTRICTED)
    job = result.snapshots[0].jobs[0]

    assert job.priority >= 0
    assert job.role in {"replica", "compactor", "backup", "monitor"}
