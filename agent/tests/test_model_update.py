"""The in-app model update copies the served version's settings and changes only the code."""

from __future__ import annotations

import json
import os

import pytest

import model_update
from config import ENV_VARS
from model_update import (
    RESULT_PREFIX,
    UpdateFailed,
    logged_version,
    probe_identity,
    release_environment,
    served_target,
    wait_for_traffic,
    wait_until_settled,
)

BAKED = {
    "catalog": "main",
    "schema": "insights",
    "warehouse_id": "abc123",
    "data_genie_space_id": "space-data",
    "dictionary_genie_space_id": "space-dict",
    "data_genie_space_title": "Old title",
    "llm_endpoint": "databricks-claude-sonnet-4-6",
    "llm_gateway": "mlflow",
    "llm_gateway_endpoint": "main.gw.route",
    "catalog_allowlist": ["main", "other"],
    "catalog_denylist": [],
    "tables": ["main.insights.players"],
    "declared_manifest": ["main.insights.players"],
    "cross_label_keys": ["player_key"],
    "max_output_tokens": 14000,
    "build_sha": "old-sha",
    "user_authorization": True,
    "semantic_index": "",
    "allow_unattributed_figures": False,
}


def endpoint(version: str = "60", update: str = "NOT_UPDATING") -> dict:
    return {
        "state": {"config_update": update},
        "tags": [{"key": "environment", "value": "prod"}],
        "config": {
            "served_entities": [
                {
                    "name": "model_60",
                    "entity_name": "main.insights.agent",
                    "entity_version": "60",
                    "scale_to_zero_enabled": True,
                },
                {"name": "model_61", "entity_name": "main.insights.agent", "entity_version": "61"},
            ],
            "traffic_config": {
                "routes": [
                    {"served_entity_name": f"model_{version}", "traffic_percentage": 100},
                    {
                        "served_entity_name": "model_61" if version == "60" else "model_60",
                        "traffic_percentage": 0,
                    },
                ]
            },
        },
    }


def test_copies_every_workspace_value_and_regenerates_the_rest():
    environment = release_environment(
        BAKED,
        model_name="main.insights.agent",
        experiment="/Shared/pia",
        build_sha="new-sha",
        base={ENV_VARS["data_genie_space_title"]: "stale", "UNRELATED": "kept"},
    )
    assert environment[ENV_VARS["catalog"]] == "main"
    assert environment[ENV_VARS["catalog_allowlist"]] == "main,other"
    assert environment[ENV_VARS["llm_gateway_endpoint"]] == "main.gw.route"
    assert environment[ENV_VARS["cross_label_keys"]] == "player_key"
    assert environment[ENV_VARS["max_output_tokens"]] == "14000"
    assert environment["PLAYER_INSIGHTS_USER_AUTHORIZATION"] == "true"
    assert environment["PLAYER_INSIGHTS_ALLOW_UNATTRIBUTED_FIGURES"] == ""
    assert environment["PLAYER_INSIGHTS_BUILD_SHA"] == "new-sha"
    assert environment["PLAYER_INSIGHTS_MODEL_NAME"] == "main.insights.agent"
    assert environment["PLAYER_INSIGHTS_EXPERIMENT"] == "/Shared/pia"
    for regenerated in ("data_genie_space_title", "declared_manifest", "franchise_tags", "tables"):
        assert ENV_VARS[regenerated] not in environment
    assert environment["UNRELATED"] == "kept"


def test_a_relaxed_evidence_gateway_survives_the_copy():
    environment = release_environment(
        {**BAKED, "allow_unattributed_figures": True},
        model_name="m",
        experiment="e",
        build_sha="s",
        base={},
    )
    assert environment["PLAYER_INSIGHTS_ALLOW_UNATTRIBUTED_FIGURES"] == "true"


def test_flags_are_read_the_way_the_served_model_reads_them():
    environment = release_environment(
        {**BAKED, "user_authorization": "true", "allow_unattributed_figures": "true"},
        model_name="m",
        experiment="e",
        build_sha="s",
        base={},
    )
    assert environment["PLAYER_INSIGHTS_ALLOW_UNATTRIBUTED_FIGURES"] == "true"
    for passthrough in (False, "false", None):
        with pytest.raises(UpdateFailed, match="full model release"):
            release_environment(
                {**BAKED, "user_authorization": passthrough},
                model_name="m",
                experiment="e",
                build_sha="s",
                base={},
            )


def test_rollback_waits_for_an_in_flight_change_to_settle():
    reads = iter([endpoint("60", "IN_PROGRESS"), endpoint("61")])
    assert (
        served_target(wait_until_settled(lambda: next(reads), pause=lambda: None))["version"]
        == "61"
    )
    clock = iter([0, 10_000])
    with pytest.raises(UpdateFailed, match="still changing"):
        wait_until_settled(
            lambda: endpoint("60", "IN_PROGRESS"),
            timeout_s=60,
            pause=lambda: None,
            clock=lambda: next(clock),
        )


def test_release_scripts_run_in_this_process_and_their_refusals_are_read(tmp_path, monkeypatch):
    script = tmp_path / "fake_release.py"
    script.write_text(
        "import os, sys\n"
        'print(\'{"model_version": "7"}\')\n'
        "if os.environ.get('REFUSE'): raise SystemExit('Refusing the update: wider reach.')\n"
    )
    monkeypatch.setattr(model_update, "ROOT", tmp_path)
    before = dict(os.environ)
    assert logged_version(model_update._run(["fake_release.py"], {**before, "X": "1"})) == "7"
    with pytest.raises(UpdateFailed, match="wider reach"):
        model_update._run(["fake_release.py"], {**before, "REFUSE": "1"})
    assert dict(os.environ) == before


def test_refuses_to_guess_missing_workspace_values():
    with pytest.raises(UpdateFailed, match="warehouse_id"):
        release_environment(
            {**BAKED, "warehouse_id": ""}, model_name="m", experiment="e", build_sha="", base={}
        )


def test_updates_from_the_version_taking_all_traffic():
    assert served_target(endpoint()) == {
        "model_name": "main.insights.agent",
        "version": "60",
        "scale_to_zero": True,
        "entity_name": "model_60",
        "environment": "prod",
    }
    split = endpoint()
    split["config"]["traffic_config"]["routes"][0]["traffic_percentage"] = 50
    with pytest.raises(UpdateFailed, match="not sending all traffic"):
        served_target(split)


def test_reads_the_registered_version_from_the_last_summary_line():
    stdout = '{"declared_tables": 3}\nnoise\n{"model_name": "m", "model_version": "62"}\n'
    assert logged_version(stdout) == "62"
    with pytest.raises(UpdateFailed):
        logged_version("Refusing to log")


def test_waits_for_the_new_version_to_take_traffic():
    reads = iter([endpoint("60", "IN_PROGRESS"), endpoint("60"), endpoint("61")])
    wait_for_traffic(lambda: next(reads), "main.insights.agent", "61", pause=lambda: None)

    clock = iter([0, 10, 10_000])
    with pytest.raises(UpdateFailed, match="did not take all traffic"):
        wait_for_traffic(
            lambda: endpoint("60", "IN_PROGRESS"),
            "main.insights.agent",
            "61",
            timeout_s=60,
            pause=lambda: None,
            clock=lambda: next(clock),
        )
    with pytest.raises(UpdateFailed, match="rejected"):
        wait_for_traffic(lambda: endpoint("60", "UPDATE_FAILED"), "m", "61", pause=lambda: None)


def test_the_identity_check_retries_a_cold_version_and_stops_on_a_clear_answer():
    probe = model_update._probe_module()
    replies = iter(
        [
            RuntimeError("upstream request timeout"),
            {"custom_outputs": {"type": "unavailable", "code": "IDENTITY_MISMATCH"}},
        ]
    )

    def invoke(body, headers):
        assert headers == {"x-forwarded-access-token": probe.SYNTHETIC_USER_TOKEN}
        reply = next(replies)
        if isinstance(reply, Exception):
            raise reply
        return reply

    assert probe_identity(invoke, pause=lambda: None, probe=probe) == "ok"

    service_principal = {
        "custom_outputs": {"execution_identity": {"mode": "service_principal"}},
    }
    assert probe_identity(lambda b, h: service_principal, pause=lambda: None) == "obo_not_wired"
    assert probe_identity(lambda b, h: {}, attempts=2, pause=lambda: None) == "unverified"


def test_the_result_line_is_machine_readable(capsys):
    model_update.emit("failed", from_version="60", to_version=None, detail="x")
    line = capsys.readouterr().out.strip()
    assert line.startswith(RESULT_PREFIX)
    assert json.loads(line[len(RESULT_PREFIX) :]) == {
        "status": "failed",
        "from_version": "60",
        "to_version": None,
        "detail": "x",
    }
