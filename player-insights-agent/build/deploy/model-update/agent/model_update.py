"""An unattended model update, started when an admin turns on Agent Memory or Agent Search.

Runs as a one-time serverless job run, as the app's own service principal, from
the agent sources that shipped inside the app's deploy artifact. It changes the
agent's CODE to the app's version and nothing else:

* every workspace value (catalog, warehouse, Genie spaces, gateway, scopes,
  protected columns) is copied from the version serving now, so the update
  cannot point the agent at different data;
* the table manifest is regenerated and compared by log_model.py as usual, and
  a release that would declare MORE tables than the served version is refused,
  because no human is present to approve a wider reach;
* after the traffic switch, the endpoint must prove it still runs each question
  as the person asking. If it cannot, traffic goes back to the previous version.

The last stdout line is ``PIA_MODEL_UPDATE {json}``; the app reads it from the
run's output.
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import io
import json
import os
import runpy
import sys
import time
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

# A spark_python_task does not promise the script's folder on sys.path.
sys.path.insert(0, str(Path(__file__).resolve().parent))

from config import ENV_VARS  # noqa: E402
from preflight import BUILD_SHA_VAR  # noqa: E402
from reference_context import CONTEXT_INPUTS, CONTEXT_INPUTS_KEY  # noqa: E402
from semantic_retrieval import MODEL_CONFIG_KEY as SEMANTIC_INDEX_KEY  # noqa: E402
from semantic_retrieval import SEMANTIC_INDEX_ENV  # noqa: E402
from space_fingerprint import SPACE_FINGERPRINTS_KEY  # noqa: E402
from unattributed_figures import ALLOW_UNATTRIBUTED_FIGURES_ENV  # noqa: E402
from unattributed_figures import from_artifact as unattributed_from_artifact  # noqa: E402
from user_authorization import USER_AUTHORIZATION_ENV  # noqa: E402
from user_authorization import from_artifact as user_auth_from_artifact  # noqa: E402

ROOT = Path(__file__).resolve().parent
RESULT_PREFIX = "PIA_MODEL_UPDATE "

#: Not copied from the served version: log_model.py regenerates them, or, for the
#: data contract, the code's own list wins exactly as in a normal release.
REGENERATED_KEYS = frozenset(
    {
        "data_genie_space_title",
        "dictionary_genie_space_title",
        "declared_manifest",
        "franchise_tags",
        "build_sha",
        "tables",
    }
)

TRAFFIC_TIMEOUT_S = 45 * 60
SETTLE_TIMEOUT_S = 30 * 60
TRAFFIC_POLL_S = 20
PROBE_ATTEMPTS = 6
PROBE_PAUSE_S = 30


class UpdateFailed(Exception):
    """A step failed in a way the admin can read."""


def emit(status: str, **fields: Any) -> None:
    print(RESULT_PREFIX + json.dumps({"status": status, **fields}), flush=True)


def _as_env(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, list | tuple):
        return ",".join(str(item) for item in value)
    return str(value)


def served_target(endpoint: Mapping[str, Any]) -> dict[str, Any]:
    """The model name, version and scale-to-zero of the entity taking all traffic."""

    config = endpoint.get("config") or {}
    entities = list(config.get("served_entities") or [])
    routes = list((config.get("traffic_config") or {}).get("routes") or [])
    live = [route for route in routes if int(route.get("traffic_percentage") or 0) == 100]
    if len(live) != 1:
        raise UpdateFailed(
            "The serving endpoint is not sending all traffic to one model version, so there "
            "is no single version to update from. Finish or roll back the current change first."
        )
    name = live[0].get("served_entity_name") or live[0].get("served_model_name")
    entity = next((item for item in entities if item.get("name") == name), None)
    if not entity or not entity.get("entity_name") or not entity.get("entity_version"):
        raise UpdateFailed(f"The serving endpoint's live entity {name!r} names no model version.")
    return {
        "model_name": str(entity["entity_name"]),
        "version": str(entity["entity_version"]),
        "scale_to_zero": bool(entity.get("scale_to_zero_enabled")),
        "entity_name": str(name),
        "environment": next(
            (
                str(tag.get("value"))
                for tag in endpoint.get("tags") or []
                if tag.get("key") == "environment" and tag.get("value")
            ),
            "unspecified",
        ),
    }


def release_environment(
    baked: Mapping[str, Any],
    *,
    model_name: str,
    experiment: str,
    build_sha: str,
    base: Mapping[str, str] | None = None,
) -> dict[str, str]:
    """The environment log_model.py reads, reproducing the served version's settings."""

    environment = dict(os.environ if base is None else base)
    for key, variable in ENV_VARS.items():
        if key in REGENERATED_KEYS:
            environment.pop(variable, None)
            continue
        environment[variable] = _as_env(baked.get(key))
    if not user_auth_from_artifact(baked).enabled:
        raise UpdateFailed(
            "The serving agent does not run questions with each person's own access, so an "
            "update cannot be checked unattended. Run a full model release instead."
        )
    environment[USER_AUTHORIZATION_ENV] = "true"
    environment[SEMANTIC_INDEX_ENV] = _as_env(baked.get(SEMANTIC_INDEX_KEY))
    environment[ALLOW_UNATTRIBUTED_FIGURES_ENV] = (
        "true" if unattributed_from_artifact(baked).enabled else ""
    )
    environment["PLAYER_INSIGHTS_BASE_SPACE_FINGERPRINTS"] = _as_env(
        baked.get(SPACE_FINGERPRINTS_KEY)
    )
    environment["PLAYER_INSIGHTS_MODEL_NAME"] = model_name
    environment["PLAYER_INSIGHTS_EXPERIMENT"] = experiment
    environment[BUILD_SHA_VAR] = build_sha
    missing = [key for key in ("catalog", "schema", "warehouse_id") if not baked.get(key)]
    if missing:
        raise UpdateFailed(
            "The served model version does not record "
            + ", ".join(missing)
            + ", so its settings cannot be copied. Run a full model release instead."
        )
    return environment


def logged_version(stdout: str) -> str:
    """The model version log_model.py registered, from its last JSON line."""

    for line in reversed(stdout.splitlines()):
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            summary = json.loads(line)
        except json.JSONDecodeError:
            continue
        if isinstance(summary, dict) and summary.get("model_version"):
            return str(summary["model_version"])
    raise UpdateFailed("Logging the new model finished without naming the version it registered.")


def failure_reason(stdout: str, limit: int = 600) -> str:
    """The last lines of a failed step, for the admin."""

    lines = [line.strip() for line in stdout.splitlines() if line.strip()]
    return " ".join(lines[-6:])[-limit:]


class _Tee(io.TextIOBase):
    def __init__(self, *streams: Any) -> None:
        self.streams = streams

    def write(self, text: str) -> int:
        for stream in self.streams:
            stream.write(text)
        return len(text)

    def flush(self) -> None:
        for stream in self.streams:
            stream.flush()


def _run(argv: list[str], environment: Mapping[str, str]) -> str:
    """Run one release script IN THIS PROCESS, so it uses this run's own sign-in."""

    script = str(ROOT / argv[0])
    saved_environment, saved_argv = dict(os.environ), list(sys.argv)
    captured = io.StringIO()
    os.environ.clear()
    os.environ.update(environment)
    sys.argv = [script, *argv[1:]]
    try:
        with contextlib.redirect_stdout(_Tee(sys.stdout, captured)):
            runpy.run_path(script, run_name="__main__")
    except SystemExit as stop:
        if stop.code not in (None, 0):
            reason = (
                stop.code if isinstance(stop.code, str) else failure_reason(captured.getvalue())
            )
            raise UpdateFailed(f"{argv[0]} stopped: {reason}") from None
    except UpdateFailed:
        raise
    except Exception as error:  # noqa: BLE001 - reported to the admin in words
        raise UpdateFailed(f"{argv[0]} failed: {type(error).__name__}: {error}") from error
    finally:
        os.environ.clear()
        os.environ.update(saved_environment)
        sys.argv = saved_argv
    return captured.getvalue()


def _probe_module() -> Any:
    path = ROOT.parent / "bundle" / "model-user-auth-check.py"
    spec = importlib.util.spec_from_file_location("model_user_auth_check", path)
    if spec is None or spec.loader is None:
        raise UpdateFailed("The identity check did not ship with this update.")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def probe_identity(
    invoke: Callable[[dict[str, Any], dict[str, str]], dict[str, Any]],
    *,
    attempts: int = PROBE_ATTEMPTS,
    pause: Callable[[], None] = lambda: time.sleep(PROBE_PAUSE_S),
    probe: Any = None,
) -> str:
    """``ok``, ``obo_not_wired`` or ``unverified``, retrying while a fresh version warms up."""

    checker = probe or _probe_module()
    verdict = "unverified"
    for attempt in range(attempts):
        try:
            outcome = {
                "result": invoke(
                    checker.identity_probe_payload(),
                    {"x-forwarded-access-token": checker.SYNTHETIC_USER_TOKEN},
                )
            }
        except Exception as error:  # noqa: BLE001 - a cold endpoint answers with errors
            outcome = {"error": str(error)}
        observed = checker.observe_runtime_identity(
            result=outcome.get("result"), error=outcome.get("error")
        )
        verdict = checker.compare_serving_identity(observed, user_auth=True)
        if verdict in {"ok", "obo_not_wired"}:
            return verdict
        if attempt < attempts - 1:
            pause()
    return verdict


def wait_for_traffic(
    read_endpoint: Callable[[], Mapping[str, Any]],
    model_name: str,
    version: str,
    *,
    timeout_s: float = TRAFFIC_TIMEOUT_S,
    pause: Callable[[], None] = lambda: time.sleep(TRAFFIC_POLL_S),
    clock: Callable[[], float] = time.monotonic,
) -> None:
    started = clock()
    while True:
        endpoint = read_endpoint()
        state = endpoint.get("state") or {}
        if state.get("config_update") in {"UPDATE_FAILED", "UPDATE_CANCELED"}:
            raise UpdateFailed(
                "The serving endpoint rejected or cancelled the new version's update."
            )
        if state.get("config_update") == "NOT_UPDATING":
            try:
                live = served_target(endpoint)
            except UpdateFailed:
                live = None
            if live and live["model_name"] == model_name and live["version"] == str(version):
                return
        if clock() - started > timeout_s:
            raise UpdateFailed(
                f"Version {version} did not take all traffic within {int(timeout_s // 60)} minutes."
            )
        pause()


def wait_until_settled(
    read_endpoint: Callable[[], Mapping[str, Any]],
    *,
    timeout_s: float = SETTLE_TIMEOUT_S,
    pause: Callable[[], None] = lambda: time.sleep(TRAFFIC_POLL_S),
    clock: Callable[[], float] = time.monotonic,
) -> Mapping[str, Any]:
    """The endpoint once no change is in flight, so what serves is what will keep serving."""

    started = clock()
    while True:
        endpoint = read_endpoint()
        if (endpoint.get("state") or {}).get("config_update") != "IN_PROGRESS":
            return endpoint
        if clock() - started > timeout_s:
            raise UpdateFailed(
                "The serving endpoint is still changing, so nothing was rolled back."
            )
        pause()


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--endpoint", required=True)
    parser.add_argument("--build-sha", default="")
    args = parser.parse_args(argv)

    import mlflow
    from databricks.sdk import WorkspaceClient
    from mlflow.tracking import MlflowClient

    workspace = WorkspaceClient()
    mlflow.set_tracking_uri("databricks")
    mlflow.set_registry_uri("databricks-uc")

    def read_endpoint() -> dict[str, Any]:
        return workspace.api_client.do("GET", f"/api/2.0/serving-endpoints/{args.endpoint}")

    def invoke(body: dict[str, Any], headers: dict[str, str]) -> dict[str, Any]:
        return workspace.api_client.do(
            "POST", f"/serving-endpoints/{args.endpoint}/invocations", body=body, headers=headers
        )

    previous: dict[str, Any] | None = None
    new_version = ""
    environment: dict[str, str] = dict(os.environ)
    try:
        current = read_endpoint()
        if (current.get("state") or {}).get("config_update") == "IN_PROGRESS":
            raise UpdateFailed(
                "The serving endpoint is already changing. Try again once it settles."
            )
        probe = _probe_module()
        previous = served_target(current)
        uri = f"models:/{previous['model_name']}/{previous['version']}"
        info = mlflow.models.get_model_info(uri)
        baked = dict((info.flavors.get("python_function") or {}).get("config") or {})
        if set(CONTEXT_INPUTS) <= set(baked.get(CONTEXT_INPUTS_KEY) or ()):
            emit(
                "succeeded",
                from_version=previous["version"],
                to_version=previous["version"],
                detail="The serving version already reads this context.",
            )
            return 0
        source = MlflowClient(registry_uri="databricks-uc").get_model_version(
            previous["model_name"], previous["version"]
        )
        run = mlflow.get_run(source.run_id)
        experiment = mlflow.get_experiment(run.info.experiment_id).name
        environment = release_environment(
            baked,
            model_name=previous["model_name"],
            experiment=experiment,
            build_sha=args.build_sha,
        )
        environment["PLAYER_INSIGHTS_ENDPOINT"] = args.endpoint
        environment["PLAYER_INSIGHTS_UNATTENDED_FROM_VERSION"] = previous["version"]
        environment["PLAYER_INSIGHTS_SCALE_TO_ZERO"] = _as_env(previous["scale_to_zero"])
        print(f"Updating {uri} on {args.endpoint}; settings copied from the serving version.")
        new_version = logged_version(_run(["log_model.py"], environment))
        print(f"Registered version {new_version}. Deploying.")
        _run(
            [
                "deploy_agent.py",
                "--model-name",
                previous["model_name"],
                "--model-version",
                new_version,
                "--endpoint-name",
                args.endpoint,
                "--environment",
                previous["environment"],
            ],
            environment,
        )
        wait_for_traffic(read_endpoint, previous["model_name"], new_version)
        verdict = probe_identity(invoke, probe=probe)
        if verdict != "ok":
            raise UpdateFailed(
                "The new version could not prove it runs each question as the person asking"
                + (" (it ran as the service principal)." if verdict == "obo_not_wired" else ".")
            )
    except UpdateFailed as error:
        rolled_back = _roll_back(previous, new_version, args.endpoint, read_endpoint, environment)
        emit(
            "rolled_back" if rolled_back else "failed",
            from_version=(previous or {}).get("version"),
            to_version=new_version or None,
            detail=str(error),
        )
        return 1
    except Exception as error:  # noqa: BLE001 - reported, never swallowed
        rolled_back = _roll_back(previous, new_version, args.endpoint, read_endpoint, environment)
        emit(
            "rolled_back" if rolled_back else "failed",
            from_version=(previous or {}).get("version"),
            to_version=new_version or None,
            detail=f"{type(error).__name__}: {error}"[:600],
        )
        return 1
    emit("succeeded", from_version=previous["version"], to_version=new_version, detail="")
    return 0


def _roll_back(
    previous: Mapping[str, Any] | None,
    new_version: str,
    endpoint: str,
    read_endpoint: Callable[[], Mapping[str, Any]],
    environment: Mapping[str, str],
) -> bool:
    """Send traffic back to the previous version if the new one was deployed."""

    if not previous or not new_version:
        return False
    try:
        # A deploy still in flight would otherwise look like "nothing to undo"
        # and then finish, putting the unchecked version live.
        live = served_target(wait_until_settled(read_endpoint))
    except Exception as error:  # noqa: BLE001
        print(f"Could not tell what is serving before rolling back: {error}")
        live = None
    if live and live["version"] == previous["version"]:
        return False
    print(f"Rolling traffic back to version {previous['version']}.")
    try:
        _run(
            [
                "deploy_agent.py",
                "--model-name",
                previous["model_name"],
                "--model-version",
                previous["version"],
                "--endpoint-name",
                endpoint,
                "--environment",
                previous["environment"],
                "--scale-to-zero",
                _as_env(previous["scale_to_zero"]),
            ],
            environment,
        )
        wait_for_traffic(read_endpoint, previous["model_name"], previous["version"])
    except Exception as error:  # noqa: BLE001
        print(f"Rollback did not complete: {error}")
        return False
    return True


if __name__ == "__main__":
    sys.exit(main())
