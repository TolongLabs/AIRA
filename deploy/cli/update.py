"""Standalone stable update transaction (host stdlib-only).

Implements the ``Standalone stable update`` contract in
``docs/trd/deployment.md``: pin the previous and candidate images to
installation-specific local tags, pull the target, refuse incompatible
candidates before interruption, journal before stopping, stop, back up via the
``backup`` module, switch only ``AIRA_IMAGE``/``AIRA_VERSION`` in ``.env``,
verify the pinned candidate (setup verifier plus the isolated in-image
deploy probe), then commit the manifest. Any failure after stopping recovers
the exact previous pinned image and ports.

Host side uses only the standard library plus the Docker CLI through the
existing ``compose`` helpers. The deploy probe runs inside the container, so
no Node assumption is made about the host. Legacy and CI-managed installs
get a read-only report with no change. Never restores data automatically,
never prunes images, never overwrites another image's local tag.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import time
from pathlib import Path

from . import backup, compose, install, operations
from .result import (
    CommandError,
    blank_state,
    conflict_error,
    error_envelope,
    ok_envelope,
    operational_error,
    progress,
    rollback_error,
)

JOURNAL_NAME = "update.json"
CONTRACT_LABEL = "io.tolonglabs.aira.standalone-contract"
IDLE_TIMEOUT_S = 120
IDLE_POLL_S = 2
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
HEX32_RE = re.compile(r"^[0-9a-f]{32}$")
# The installer of a standalone updater: docs/trd/deployment.md#standalone-installer.
OUTCOME_NAME = "deploy-outcome.json"
NOT_MOVED = ": the WhatsApp runtime was not moved; run aira whatsapp prepare --apply."
DEFERRED = ("turns_busy", "image_changed", "low_disk", "capability_revocation_required", "journal_open")

_JOURNAL_KEYS = frozenset({
    "schemaVersion", "operationId", "project", "sitePort", "corePort",
    "priorRef", "priorRelease", "previousImageId", "previousTag",
    "candidateRef", "candidateImageId", "candidateTag", "backupId",
})


def _journal_path(home: Path) -> Path:
    return home / JOURNAL_NAME


def _read_journal(home: Path) -> dict | None:
    """Strict read of the unfinished-update journal; None when absent."""
    try:
        raw = json.loads(install.read_owned_text(_journal_path(home), 8192))
    except FileNotFoundError:
        return None
    if not isinstance(raw, dict) or set(raw) != set(_JOURNAL_KEYS) or raw.get("schemaVersion") != 1:
        raise operational_error("config_invalid", "The unfinished update journal is invalid.", "recover",
                                "Inspect update.json; no new candidate was started.")
    for key in ("operationId", "backupId"):
        if not isinstance(raw[key], str) or not HEX32_RE.fullmatch(raw[key]):
            raise operational_error("config_invalid", "The unfinished update journal is invalid.", "recover",
                                    "Inspect update.json; no new candidate was started.")
    if not isinstance(raw["project"], str) or not install.PROJECT_RE.fullmatch(raw["project"]):
        raise operational_error("config_invalid", "The unfinished update journal is invalid.", "recover",
                                "Inspect update.json; no new candidate was started.")
    for key in ("sitePort", "corePort"):
        if type(raw[key]) is not int or not 1 <= raw[key] <= 65535:
            raise operational_error("config_invalid", "The unfinished update journal is invalid.", "recover",
                                    "Inspect update.json; no new candidate was started.")
    if raw["sitePort"] == raw["corePort"]:
        raise operational_error("config_invalid", "The unfinished update journal is invalid.", "recover",
                                "Inspect update.json; no new candidate was started.")
    if not isinstance(raw["priorRelease"], str) or not re.fullmatch(r"[a-zA-Z0-9._-]+", raw["priorRelease"]):
        raise operational_error("config_invalid", "The unfinished update journal is invalid.", "recover",
                                "Inspect update.json; no new candidate was started.")
    for key in ("previousImageId", "candidateImageId"):
        if not isinstance(raw[key], str) or not DIGEST_RE.fullmatch(raw[key]):
            raise operational_error("config_invalid", "The unfinished update journal is invalid.", "recover",
                                    "Inspect update.json; no new candidate was started.")
    for key in ("priorRef", "previousTag", "candidateRef", "candidateTag"):
        try:
            compose.split_image_ref(raw[key])
        except CommandError as exc:
            raise operational_error("config_invalid", "The unfinished update journal is invalid.", "recover",
                                    "Inspect update.json; no new candidate was started.") from exc
    return raw


def _write_journal(home: Path, journal: dict) -> None:
    install.atomic_write_text(_journal_path(home),
                              json.dumps(journal, indent=2, sort_keys=True) + "\n", mode=0o600)


def _remove_journal(home: Path) -> None:
    _journal_path(home).unlink(missing_ok=True)
    try:
        install.fsync_dir(home)
    except OSError:
        pass


def _read_outcome(home: Path) -> dict:
    try:
        value = json.loads(install.read_owned_text(home / OUTCOME_NAME, 8192))
    except (FileNotFoundError, ValueError):
        return {}
    return value if isinstance(value, dict) else {}


def _write_outcome(home: Path, action: str, reason: str | None, made: dict | None) -> None:
    value = {"schemaVersion": 1, "action": action, "reason": reason, **({"made": made} if made else {})}
    install.atomic_write_text(home / OUTCOME_NAME, json.dumps(value, indent=2, sort_keys=True) + "\n", mode=0o600)


def _require_space(home: Path) -> None:
    """Room for one more copy of what the backup copies, and the space that setup asks for."""
    data = home / "data"
    need = install.MIN_DISK_BYTES
    for name in (backup.DATABASE_NAME, backup.DATABASE_NAME + "-wal", *backup.INCLUDED_TREES):
        path = data / name
        files = (Path(at) / file for at, _, names in os.walk(path) for file in names) if path.is_dir() else [path]
        need += sum(file.lstat().st_size for file in files if os.path.lexists(file))
    if shutil.disk_usage(data).free < need:
        raise conflict_error("low_disk", "There is too little free space for the backup.", stage="plan",
                             recovery="Free disk space; the updater tries again.")


def _require_delivery_revoked(home: Path, stage: str) -> None:
    """Do not switch an image while a separate delivery receipt is unresolved.

    Missing receipts are normal for ordinary v2 installs. Only the exact
    persisted disconnect tombstone proves explicit revocation otherwise.
    Never reconcile or replace delivery state as part of an image switch.
    """
    err = conflict_error(
        "capability_revocation_required",
        "The separate delivery capability is active or its receipt cannot be verified.",
        stage=stage,
        recovery="Have the installation owner explicitly revoke the separate capability before retrying. "
                 "Preserve its receipt, the parent route, and any unfinished update journal.")

    def unique_object(pairs):
        value = dict(pairs)
        if len(value) != len(pairs):
            raise ValueError("Duplicate receipt fields")
        return value

    try:
        raw = install.read_owned_text(home / "data/standalone/hermes-photo.json", 4096)
    except FileNotFoundError:
        return
    except (CommandError, OSError, ValueError) as exc:
        raise err from exc
    try:
        receipt = json.loads(raw, object_pairs_hook=unique_object)
    except (ValueError, RecursionError) as exc:
        raise err from exc
    if (receipt == {"schemaVersion": 3, "state": "disconnected"}
            and type(receipt["schemaVersion"]) is int):
        return
    raise err


def _docker_image_id(ref: str) -> str | None:
    """Exact image digest for a ref, or None when the ref is absent."""
    code, out, _ = compose.run(["docker", "image", "inspect", "--format", "{{.Id}}", ref], timeout_s=10)
    image = out.strip().splitlines()[0] if out.strip() else ""
    if code != 0 or not DIGEST_RE.fullmatch(image):
        return None
    return image


def _docker_label(image_id: str, name: str) -> str | None:
    """A config label value, or None when missing/unreadable (fail-closed by caller)."""
    code, out, _ = compose.run(
        ["docker", "image", "inspect", "--format", '{{index .Config.Labels "%s"}}' % name, image_id],
        timeout_s=10)
    if code != 0:
        return None
    value = out.strip()
    return None if value in ("", "<no value>", "<nil>", "<none>") else value


def _pin_ref(install_id: str, image_id: str, kind: str) -> str:
    """Owned unique local pin: install-scoped repo, digest-scoped tag."""
    return f"aira-standalone-{install_id[:12]}:{kind}-{image_id[7:19]}"


def _absent(err: str, ref: str) -> bool:
    """Docker names this image as missing. No other failure says that it is not there."""
    return re.search(rf"No such image: {re.escape(ref)}\s*$", err, re.M) is not None


def _pin_state(ref: str) -> str | None:
    """The image id behind a name, "" when Docker says that there is none, None when it says nothing certain."""
    code, out, err = compose.run(["docker", "image", "inspect", "--format", "{{.Id}}", ref], timeout_s=10)
    if code != 0:
        return "" if _absent(err, ref) else None
    image = out.strip().splitlines()[0] if out.strip() else ""
    return image if DIGEST_RE.fullmatch(image) else None


def _ensure_pin(image_id: str, pin: str, absent=None) -> None:
    """Tag an image ID at a pin without ever overwriting another image. `absent` runs before a tag is written."""
    compose.split_image_ref(pin)
    existing = _pin_state(pin)
    if existing == image_id:
        return
    if existing is None:
        raise operational_error("docker_unreachable", "A local update tag could not be read.", "plan",
                                "Run aira doctor, then retry the update.", retryable=True)
    if existing:
        raise conflict_error("install_ambiguous", "A local update tag names another image.", stage="plan",
                             recovery="Remove the stale local tag or repair the install explicitly.")
    if absent:
        absent()
    code, _, _ = compose.run(["docker", "image", "tag", image_id, pin], timeout_s=30)
    if code != 0:
        raise operational_error("image_tag_failed", "The image could not be pinned locally.", "plan",
                                "Run aira doctor, then retry the update.")


def _pin(home: Path, image_id: str, pin: str, run: dict | None) -> None:
    """Pin an image, and record a pin that this installer makes: only those does the updater delete. It is on disk
    before the pin, so that a kill cannot leave one that nothing names. The marker stays what the updater wrote."""
    if run is None:
        return _ensure_pin(image_id, pin)

    def record():
        run["made"]["pins"].append(pin)
        _write_outcome(home, "failed", "interrupted", run["made"])

    _ensure_pin(image_id, pin, record)


def _prior_ref(home: Path) -> str:
    known = compose.parse_env_file(home / ".env")
    return f"{known.get('AIRA_IMAGE', 'ghcr.io/tolonglabs/aira')}:{known.get('AIRA_VERSION', 'stable')}"


def _rewrite_env_image(home: Path, repo: str, tag: str) -> None:
    """Replace only the two image-selection lines; every other line is kept."""
    compose.split_image_ref(f"{repo}:{tag}")
    text = install.read_owned_text(home / ".env", 1024 * 1024)
    found_image = found_version = False
    lines = []
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("AIRA_IMAGE="):
            if found_image:
                raise conflict_error("config_invalid", "The image selection is ambiguous.")
            lines.append(f"AIRA_IMAGE='{repo}'")
            found_image = True
        elif stripped.startswith("AIRA_VERSION="):
            if found_version:
                raise conflict_error("config_invalid", "The version selection is ambiguous.")
            lines.append(f"AIRA_VERSION='{tag}'")
            found_version = True
        else:
            lines.append(line)
    if not found_image:
        lines.append(f"AIRA_IMAGE='{repo}'")
    if not found_version:
        lines.append(f"AIRA_VERSION='{tag}'")
    install.atomic_write_text(home / ".env", "\n".join(lines) + "\n", mode=0o600)
    known = compose.parse_env_file(home / ".env")
    if known.get("AIRA_IMAGE") != repo or known.get("AIRA_VERSION") != tag:
        raise operational_error("path_unwritable", "The image selection could not be verified.", "switch",
                                "Check permissions and disk space, then retry.")


def _wait_for_idle(core_port: int, timeout_s: int = IDLE_TIMEOUT_S) -> bool:
    deadline = time.monotonic() + timeout_s
    while True:
        _, body, kind = compose.http_get_json(
            f"http://127.0.0.1:{core_port}/health", min(max(deadline - time.monotonic(), 0.1), 5))
        if kind != "ok" or not isinstance(body, dict) or body.get("status") != "ready":
            raise operational_error("health_timeout", "Core health was unreachable while draining.", "drain",
                                    "Run aira doctor, then retry when the service is healthy.")
        turns = body.get("activeTurns")
        if type(turns) is not int or turns < 0:
            raise operational_error("health_timeout", "Core turn count is unavailable.", "drain")
        if turns == 0:
            return True
        if time.monotonic() >= deadline:
            return False
        time.sleep(min(IDLE_POLL_S, max(deadline - time.monotonic(), 0)))


def _probe_candidate(home: Path, project: str) -> bool:
    """Isolated in-image deploy probe; last line must be exactly deploy-turn-ok."""
    try:
        code, out, _ = compose.compose_run(
            home, project,
            ["exec", "-T", "aira", "node", "dist/scripts/deploy-turn-probe.js", "--standalone"],
            timeout_s=60)
    except compose.RunError:
        return False
    if code != 0:
        return False
    lines = [line.strip() for line in out.splitlines() if line.strip()]
    return bool(lines) and lines[-1] == "deploy-turn-ok"


def _selected(home: Path) -> str:
    """The image reference that `.env` selects."""
    known = compose.parse_env_file(home / ".env")
    return f"{known.get('AIRA_IMAGE')}:{known.get('AIRA_VERSION')}"


def _unswitched(home: Path, journal: dict) -> bool:
    """`.env` and the container are still the previous image, so starting it again switches nothing."""
    try:
        return (_selected(home) in (journal["priorRef"], journal["previousTag"])
                and compose.container_image_id(home, journal["project"]) == journal["previousImageId"])
    except CommandError:
        return False


def _reconcile(home: Path, manifest, journal: dict) -> None:
    """A replacement that was cut short leaves two containers. Keep the one of the image that recovery goes to, and
    remove only containers of this project and folder that run a journalled image."""
    filters = [word for label in (f"project={journal['project']}", "service=aira", "oneoff=False")
               for word in ("--filter", f"label=com.docker.compose.{label}")]
    code, out, _ = compose.run(["docker", "ps", "-a", "-q", "--no-trunc", *filters], timeout_s=30)
    if code != 0:
        raise compose.RunError("unreachable")
    found = {}
    for container in out.split():
        code, answer, _ = compose.run(
            ["docker", "inspect", "--format",
             '{{json .Image}}\n{{json (index .Config.Labels "com.docker.compose.project.working_dir")}}', container],
            timeout_s=30)
        if code != 0:
            raise compose.RunError("unreachable")
        found[container] = tuple(json.loads(line) for line in answer.strip().split("\n"))
    if len(found) < 2:
        return
    journalled = (journal["previousImageId"], journal["candidateImageId"])
    # Nothing goes unless the way back is proved: one container of each image, and the previous pin still its own.
    if (sorted(image for image, _ in found.values()) != sorted(journalled)
            or any(folder != str(home) for _, folder in found.values())
            or _docker_image_id(journal["previousTag"]) != journal["previousImageId"]):
        raise rollback_error("rollback_failed", "A container of this project cannot be proven to be AIRA's.", "recover",
                             "Inspect the containers of the Compose project; the journal is kept.")
    keep = next((name for name, (image, _) in found.items() if image == manifest.imageId), None)
    for container in found:
        if container != keep and compose.run(["docker", "rm", "-f", container], timeout_s=60)[0] != 0:
            raise compose.RunError("unreachable")


def _recover_previous(home: Path, manifest, journal: dict) -> None:
    """Rewrite .env to the previous pin, start it, and verify ID, ports, health."""
    unswitched = _unswitched(home, journal)
    if not unswitched:
        _require_delivery_revoked(home, "recovery")
    if _docker_image_id(journal["previousTag"]) != journal["previousImageId"]:
        raise rollback_error("rollback_failed", "The previous image's pin names another image.", stage="recovery",
                             recovery="Nothing was started. Inspect the journal and the local images.")
    repo, tag = compose.split_image_ref(journal["previousTag"])
    _rewrite_env_image(home, repo, tag)
    try:
        # The same container again where nothing was switched, so that the photo capability can stay active.
        (compose.compose_start if unswitched else compose.compose_up)(home, journal["project"])
    except compose.PortInUseError as exc:
        raise conflict_error("port_conflict", "The previous ports are occupied.", stage="recovery",
                             recovery="Free the previous ports, then retry the update.") from exc
    running = _docker_image_id(journal["previousTag"])
    actual = compose.container_image_id(home, journal["project"])
    if running != journal["previousImageId"] or actual != journal["previousImageId"]:
        raise rollback_error("rollback_failed", "The previous image could not be restored.", stage="recovery",
                             recovery="Recover manually; data was not restored over later writes.")
    bindings = compose.published_bindings(home, journal["project"])
    if bindings.get(9881, (None, None))[1] != journal["corePort"] or \
            bindings.get(9890, (None, None))[1] != journal["sitePort"]:
        raise rollback_error("rollback_failed", "The previous ports could not be restored.", stage="recovery",
                             recovery="Recover manually; data was not restored over later writes.")
    install._verify(home, manifest, "standalone", journal["project"], [], [], timeout=60)
    manifest.imageId = journal["previousImageId"]
    manifest.release = journal["priorRelease"]
    install.write_manifest(home, manifest)


def _observe_best_effort(home: Path, manifest):
    try:
        return install.observe(home, manifest)
    except (CommandError, OSError, ValueError, compose.RunError):
        return {"state": blank_state(), "checks": [], "warnings": [], "dashboard": None}


def _managed_report(op: str, home: Path, manifest, timer: operations.Timer) -> dict:
    """Read-only report for legacy/CI-managed installs: no lock, no change."""
    report = _observe_best_effort(home, manifest)
    channel = "legacy host management" if manifest is None or manifest.mode != "standalone" else "CI-managed updates"
    report["warnings"] = list(report["warnings"]) + [f"Managed by {channel}; aira update changes nothing."]
    result = ok_envelope("update", op, report["state"], report["checks"], report["warnings"], report["dashboard"])
    if report.get("imageId"):
        result["imageId"] = report["imageId"]
    if report.get("mode"):
        result["installationMode"] = report["mode"]
    if report.get("management"):
        result["management"] = report["management"]
    if report.get("release"):
        result["release"] = report["release"]
    operations.log_event("update", op, "discover", "managed_elsewhere", "ok",
                         duration_ms=timer.elapsed_ms())
    return result


def _fail(op: str, err: CommandError, home, manifest, checks: list, warnings: list,
          timer: operations.Timer, image: str | None = None) -> dict:
    report = _observe_best_effort(home, manifest) if home is not None else \
        {"state": blank_state(), "checks": [], "warnings": [], "dashboard": None}
    result = error_envelope("update", op, err, report["state"], checks,
                            warnings + report["warnings"], report["dashboard"])
    operations.log_event("update", op, err.stage or "update", err.code, "error",
                         duration_ms=timer.elapsed_ms(), image=image)
    return result


def _recover_and_report(op: str, err: CommandError, home: Path, manifest, journal: dict,
                        checks: list, warnings: list, timer: operations.Timer,
                        old_id: str | None, candidate_id: str | None, run: dict | None = None) -> dict:
    """Restore the previous pin after a post-stop failure; journal is retained."""
    backup_id = journal.get("backupId", op)
    # Only a selection that names the candidate is a switch. Asked before the recovery rewrites it.
    switched = _selected(home) == journal["candidateTag"]
    try:
        _recover_previous(home, manifest, journal)
        if run:
            # Only a switch rejects a release; a failed backup, say, is worth another try.
            interrupted = run["stopped"] and err.code == "operation_interrupted"
            deferred = not switched and err.code in DEFERRED
            action = ("rolled_back" if switched else "deferred" if deferred
                      else "interrupted" if interrupted else "failed")
            run["action"] = action, err.code
            _write_outcome(home, action, err.code, run["made"])
        _remove_journal(home)
    except (CommandError, OSError, ValueError, compose.RunError, KeyboardInterrupt) as exc:
        recovery = "Recover manually from the retained backup reference; data was not restored automatically."
        if isinstance(exc, CommandError) and exc.code == "capability_revocation_required":
            recovery = exc.recovery + " Retain update.json and the backup; no data was restored automatically."
        ferr = rollback_error(
            "rollback_failed",
            "Update failed and recovery failed; journal update.json retained. "
            f"Check backup {backup_id} under data/deploy-recovery/.",
            stage="recovery",
            recovery=recovery)
        report = _observe_best_effort(home, manifest)
        result = error_envelope("update", op, ferr, report["state"], checks,
                                warnings + report["warnings"], report["dashboard"])
        result["backupId"] = backup_id
        if old_id:
            result["previousImageId"] = old_id
        if candidate_id:
            result["candidateImageId"] = candidate_id
        operations.log_event("update", op, "recovery", "rollback_failed", "error",
                             duration_ms=timer.elapsed_ms())
        return result
    report = _observe_best_effort(home, manifest)
    rolled = operational_error(
        "update_rolled_back",
        f"Update failed ({err.code}); the previous image was restored. "
        f"Check backup {backup_id} under data/deploy-recovery/.",
        stage=err.stage or "update",
        recovery="Retry the update when ready; the running service is unchanged.",
        retryable=True)
    result = error_envelope("update", op, rolled, report["state"], checks,
                            warnings + report["warnings"], report["dashboard"])
    result["backupId"] = backup_id
    if old_id:
        result["previousImageId"] = old_id
    if candidate_id:
        result["candidateImageId"] = candidate_id
    operations.log_event("update", op, err.stage or "update", "update_rolled_back", "error",
                         duration_ms=timer.elapsed_ms())
    return result


def _move_whatsapp_runtime(args, home: Path, manifest, warnings: list) -> None:
    """Follow a committed update (docs/trd/whatsapp-runtime.md#host-commands). Never fails the update.

    One command can try twice, so a new attempt takes back the warning of the earlier one."""
    warnings[:] = [w for w in warnings if not w.endswith(NOT_MOVED)]
    try:
        from . import whatsapp  # whatsapp imports this module

        if not whatsapp.to_move(home, manifest):
            return
        whatsapp.apply(home, manifest, whatsapp.plan(args, home, manifest))
    except (Exception, KeyboardInterrupt) as exc:  # The update is committed, so nothing here may fail it.
        code = exc.code if isinstance(exc, CommandError) else "whatsapp_move_failed"
        warnings.append(code + NOT_MOVED)


def _resume(args, op, home, manifest, pending, checks, warnings, timer, move=True) -> dict | None:
    """Recover the journalled update. None when its candidate was completed, else the report of the restore."""
    progress("Recovering the unfinished update.")
    if (pending["project"] != manifest.project or pending["sitePort"] != manifest.sitePort
            or pending["corePort"] != manifest.corePort
            or manifest.imageId not in (pending["candidateImageId"], pending["previousImageId"])
            or pending["previousTag"] != _pin_ref(manifest.installId, pending["previousImageId"], "prev")
            or pending["candidateTag"] != _pin_ref(manifest.installId, pending["candidateImageId"], "next")):
        raise rollback_error("rollback_failed", "The update journal does not match this install.", "recover",
                             "Inspect the retained journal and backups; no new candidate was started.")
    # A copied installation carries the original's project name: prove it before anything changes.
    if install._foreign_project(home, manifest):
        raise rollback_error("rollback_failed", "The Compose project runs another folder's file.", "recover",
                             "Nothing was changed. The journal is kept.")
    _reconcile(home, manifest, pending)
    current_id = compose.container_image_id(home, pending["project"])
    if (current_id == manifest.imageId == pending["candidateImageId"] and _selected(home) == pending["candidateTag"]
            and _docker_image_id(pending["candidateTag"]) == pending["candidateImageId"]):
        bindings = compose.published_bindings(home, pending["project"])
        if (bindings.get(9881, (None, None))[1] == pending["corePort"]
                and bindings.get(9890, (None, None))[1] == pending["sitePort"]):
            try:
                install._verify(home, manifest, "standalone", pending["project"], [], [], timeout=60)
                if not _probe_candidate(home, pending["project"]):
                    raise operational_error("synthetic_turn_failed", "Candidate readback failed.", "recover")
            except CommandError:
                pass
            else:
                manifest.imageId = pending["candidateImageId"]
                manifest.release = compose.split_image_ref(pending["candidateRef"])[1]
                manifest.management = "stable"
                manifest.corePort = pending["corePort"]
                manifest.sitePort = pending["sitePort"]
                install.write_manifest(home, manifest)
                _write_outcome(home, "committed", None, _read_outcome(home).get("made"))
                _remove_journal(home)
                warnings.append("Completed the journalled update before starting.")
                if move:
                    _move_whatsapp_runtime(args, home, install.read_manifest(home), warnings)
                return None
    interrupted = operational_error("operation_interrupted", "An earlier update was interrupted.", "recover")
    return _recover_and_report(op, interrupted, home, manifest, pending, checks, warnings, timer,
                               pending["previousImageId"], pending["candidateImageId"])


def run_installer(args, home, op) -> dict:
    """`aira update install`, which only the updater runs. Returns the action and reason of its result line, and records
    them for the run that finds this one gone."""
    if args.finish:
        try:
            return _finish(args, home, op)
        except CommandError as err:
            if err.code == "rollback_failed":
                return {"action": err.code, "reason": err.code}
            return {"action": "failed", "reason": "locked" if err.code == "deploy_locked" else err.code}
        except compose.RunError:
            return {"action": "failed", "reason": "docker_unreachable"}
        except ValueError:  # A journal that is not JSON.
            return {"action": "failed", "reason": "config_invalid"}
        except (OSError, RuntimeError):
            return {"action": "failed", "reason": "path_unwritable"}
    try:
        if not args.image_id or not args.from_image:
            raise ValueError("An option is missing")
        record = json.loads(install.read_owned_text(Path(args.release), 128 * 1024))
        run = {"version": record["tag"], "imageId": args.image_id, "from": args.from_image, "stopped": False,
               "action": None, "made": {"backupId": op, "pins": []}}
    except (CommandError, OSError, ValueError, KeyError, TypeError):
        return {"action": "failed", "reason": "invalid_release"}
    try:
        envelope = update_command(args, home, install.read_manifest(home), op, run)
    except CommandError as err:
        envelope = {"outcome": "error", "error": {"code": err.code}}
    reason = None
    if envelope["outcome"] == "ok":
        action = "committed" if any(w.endswith(NOT_MOVED) for w in envelope["warnings"]) else "deployed"
    else:
        reason = envelope["error"]["code"]
        if run["action"]:  # Recorded by the recovery, before its journal went.
            action, reason = run["action"]
        elif reason == "rollback_failed":
            action = reason
        elif reason == "deploy_locked":
            action, reason = "failed", "locked"
        elif reason in DEFERRED:
            action = "deferred"
        else:
            action = "interrupted" if run["stopped"] and reason == "operation_interrupted" else "failed"
    _write_outcome(home, action, reason, run["made"])
    return {"action": action, "reason": reason}


def _finish(args, home, op) -> dict:
    """`--finish`: recover the journal, then move the runtime of a committed update. Never pulls or switches forward."""
    checks: list = []
    warnings: list = []
    with install.DeployLock(home):
        manifest = install.read_manifest(home)
        prior = _read_outcome(home)
        pending = _read_journal(home)
        if pending is not None:
            if not _unswitched(home, pending):
                _require_delivery_revoked(home, "recover")
            failed = _resume(args, op, home, manifest, pending, checks, warnings, operations.Timer(), move=False)
            if failed:
                lost = failed["error"]["code"] == "rollback_failed"
                return {"action": "rollback_failed" if lost else "recovered", "reason": None}
            manifest = install.read_manifest(home)
        # Only a commit of this attempt has work left: what an earlier marker says stays for the updater to read.
        committed = pending is not None or prior.get("action") in ("committed", "deployed")
        if not committed or compose.container_image_id(home, manifest.project) != manifest.imageId:
            return {"action": "recovered", "reason": None}
        action = "committed"
        if not args.settle:
            _write_outcome(home, action, None, prior.get("made"))
            _move_whatsapp_runtime(args, home, manifest, warnings)
            action = "committed" if any(w.endswith(NOT_MOVED) for w in warnings) else "deployed"
        _write_outcome(home, action, None, prior.get("made"))
        return {"action": action, "reason": None}


def update_command(args, home, manifest, op, run: dict | None = None) -> dict:
    """Run the standalone stable update; return the result envelope.

    ``args.image`` is an optional explicit fixture local image (otherwise the
    public ``stable`` tag). ``home`` selects the install, ``manifest`` is the
    pre-lock manifest (re-read under the lock), and ``op`` is the operation
    ID. The orchestrator wires ``main.py`` and the argument parser. ``run`` is the
    installer's context: the release and image the updater checked.
    """
    home = Path(home)
    checks: list = []
    warnings: list = []
    timer = operations.Timer()

    try:
        current = manifest if manifest is not None else install.read_manifest(home)
    except (CommandError, OSError, ValueError) as exc:
        err = exc if isinstance(exc, CommandError) else operational_error(
            "config_invalid", "install.json cannot be read.", "discover",
            "Repair the saved install metadata; do not delete data.")
        return _fail(op, err, home if home.exists() else None, None, checks, warnings, timer)
    if current is None:
        if install.looks_like_install(home) and install._mode(home, None) == "legacy":
            return _managed_report(op, home, None, timer)
        return _fail(op, operational_error("not_installed", "No installation was selected.", "discover",
                                           "Run aira setup."), home, None, checks, warnings, timer)
    if current.mode != "standalone" or current.management != "stable":
        if run:
            return _fail(op, conflict_error("ci_managed", "This installation is not updated here."), home, current,
                         checks, warnings, timer)
        return _managed_report(op, home, current, timer)

    try:
        install.check_native_platform()
    except CommandError as exc:
        return _fail(op, exc, None, None, checks, warnings, timer)

    with install.DeployLock(home):
        journal: dict | None = None
        pending: dict | None = None
        old_id: str | None = None
        candidate_id: str | None = None
        candidate_ref: str | None = None
        stage = "discover"
        try:
            manifest = install.read_manifest(home)
            if manifest is None:
                raise operational_error("not_installed", "No installation was selected.", "discover",
                                        "Run aira setup.")
            if manifest.mode != "standalone" or manifest.management != "stable":
                return _managed_report(op, home, manifest, timer)
            if manifest.stage != "installed":
                raise conflict_error("repair_required", "The installation is not complete.", stage="discover",
                                     recovery="Run aira setup to complete it.")
            if manifest.uid != os.geteuid() or manifest.gid != os.getegid():
                raise conflict_error("path_unwritable", "The install belongs to another user.", stage="discover",
                                     recovery="Use the installation owner.")
            install.check_owned(home, "installation")

            pending = _read_journal(home)
            if pending is None or not _unswitched(home, pending):
                _require_delivery_revoked(home, "recover" if pending is not None else "plan")
            if pending is not None:
                stage = "recover"
                if run:  # The updater recovers first, with `--finish`; this attempt waits.
                    raise conflict_error("journal_open", "An unfinished update needs recovery.", stage="recover")
                failed = _resume(args, op, home, manifest, pending, checks, warnings, timer)
                if failed:
                    return failed
                manifest = install.read_manifest(home)
                pending = None

            stage = "discover"
            try:
                project = manifest.project
                name = compose.detect_project(home)
                if name and name != manifest.project:
                    raise conflict_error("install_ambiguous", "The observed Compose project differs.",
                                         stage="discover", recovery="Inspect the existing project.")
                entries = compose.ps_entries(home, project)
            except compose.RunError as exc:
                raise operational_error("docker_unreachable", "Docker state could not be verified.", "discover",
                                        "Run aira doctor and retry the update.") from exc
            if not compose.service_running(entries):
                raise operational_error("health_timeout", "The service is not running.", "discover",
                                        "Run aira setup to resume; update changes nothing while stopped.")
            bindings = compose.published_bindings(home, project)
            old_id = compose.container_image_id(home, project)
            if not old_id or set(bindings) != {9881, 9890}:
                raise operational_error("health_timeout", "Actual service mapping or image ID is missing.",
                                        "discover", "Inspect the chosen Compose project and rerun.")
            if run and old_id != run["from"]:
                raise conflict_error("image_changed", "Another image runs than the updater saw.", stage="discover")
            if old_id != manifest.imageId:
                raise conflict_error("repair_required", "The running image differs from the committed image.")
            if bindings[9881][1] != manifest.corePort or bindings[9890][1] != manifest.sitePort:
                raise conflict_error("port_conflict", "Observed ports differ from the manifest.", stage="discover",
                                     recovery="Repair the mapping explicitly; the CLI will not move it.")

            stage = "verify"
            _, old_id, _ = install._verify(home, manifest, "standalone", project, checks, warnings, timeout=60)

            stage = "plan"
            prev_pin = _pin_ref(manifest.installId, old_id, "prev")
            _pin(home, old_id, prev_pin, run)
            requested = getattr(args, "image", None)
            if run:  # The updater pulled and checked it. The reference is only the name of the release.
                candidate_ref = f"{compose.DEFAULT_IMAGE_REPOSITORY}:{run['version']}"
            elif requested:
                candidate_ref = requested
                compose.split_image_ref(candidate_ref)
                if not compose.local_image_present(candidate_ref):
                    raise conflict_error("config_invalid", "The explicit image is not present locally.",
                                         stage="plan",
                                         recovery="Load the fixture image locally or omit the flag for stable.")
            else:
                candidate_ref = compose.default_image_ref()
                progress("Pulling the candidate image.")
                compose.pull_image(candidate_ref)
            candidate_id = run["imageId"] if run else _docker_image_id(candidate_ref)
            if not candidate_id:
                raise operational_error("image_pull_failed", "The candidate image ID could not be read.", "pull",
                                        "Check Docker and registry access, then retry the update.", retryable=True)
            if _docker_label(candidate_id, CONTRACT_LABEL) != "1":
                raise operational_error("image_incompatible", "The candidate is not a compatible release.",
                                        "compatibility", "Use a compatible stable release.")
            install.verify_native_image(candidate_id)
            if candidate_id == old_id:
                # An earlier update may have been killed between its commit and the move.
                _move_whatsapp_runtime(args, home, manifest, warnings)
                report = install.observe(home, manifest)
                result = ok_envelope("update", op, report["state"], checks + report["checks"],
                                     warnings + report["warnings"], report["dashboard"])
                result.update(imageId=old_id, previousImageId=old_id, installationMode="standalone",
                              management="stable", release=manifest.release)
                operations.log_event("update", op, "verify", "up_to_date", "ok",
                                     duration_ms=timer.elapsed_ms(), image=candidate_ref)
                return result

            next_pin = _pin_ref(manifest.installId, candidate_id, "next")
            _pin(home, candidate_id, next_pin, run)
            prior_ref = _prior_ref(home)

            stage = "drain"
            if run:  # Before the wait: a turn can start while the data is measured.
                _require_space(home)
            progress("Waiting for idle turns.")
            if not _wait_for_idle(bindings[9881][1], IDLE_TIMEOUT_S):
                raise operational_error("turns_busy", "Turns were still in flight after 120 seconds.", "drain",
                                        "Retry when no turn is active.", retryable=True)

            stage = "prepare"
            _require_delivery_revoked(home, stage)
            planned_journal = {"schemaVersion": 1, "operationId": op, "project": project,
                       "sitePort": bindings[9890][1], "corePort": bindings[9881][1],
                       "priorRef": prior_ref, "priorRelease": manifest.release,
                       "previousImageId": old_id, "previousTag": prev_pin,
                       "candidateRef": candidate_ref, "candidateImageId": candidate_id,
                       "candidateTag": next_pin, "backupId": op}
            _write_journal(home, planned_journal)
            journal = planned_journal

            stage = "stop"
            if run:  # From here a kill is read as one during the switch.
                _write_outcome(home, "interrupted", None, run["made"])
                run["stopped"] = True
            progress("Stopping the previous container.")
            compose.compose_stop(home, project)

            stage = "backup"
            try:
                from . import backup as backup_mod
                backup_mod.create_backup(home / "data", op)
            except Exception as exc:
                raise operational_error("backup_failed", "The pre-update backup failed.", "backup",
                                        "Retry the update; the previous image was restored.",
                                        retryable=True) from exc

            stage = "switch"
            _require_delivery_revoked(home, stage)
            # Both: the candidate is about to start, and the previous one must still be there to go back to.
            if _docker_image_id(prev_pin) != old_id or _docker_image_id(next_pin) != candidate_id:
                raise conflict_error("pin_changed", "A local update tag names another image.", stage="switch",
                                     recovery="Nothing was switched. Inspect the local images.")
            repo, tag = compose.split_image_ref(next_pin)
            _rewrite_env_image(home, repo, tag)

            stage = "start"
            progress("Starting the candidate image.")
            try:
                compose.compose_up(home, project)
            except compose.PortInUseError as exc:
                raise conflict_error("port_conflict", "A concurrent listener took a selected port.",
                                     stage="start", recovery="Free the port, then retry the update.") from exc

            stage = "verify"
            progress("Verifying the candidate.")
            if compose.container_image_id(home, project) != candidate_id:
                raise operational_error("health_timeout", "The running image differs from the candidate.",
                                        "verify", "The previous image was restored; check the candidate release.")
            verified = install._verify(home, manifest, "standalone", project, checks, warnings, timeout=60)
            if verified[0][9881][1] != journal["corePort"] or verified[0][9890][1] != journal["sitePort"]:
                raise conflict_error("port_conflict", "The candidate published different ports.",
                                     stage="verify", recovery="The previous image was restored; inspect the install.")
            if not _probe_candidate(home, project):
                raise operational_error("synthetic_turn_failed", "The isolated deployment probe failed.",
                                        "verify", "The previous image was restored; check the candidate release.")
            checks.append({"name": "deploy_probe", "ok": True})

            stage = "commit"
            manifest.imageId = candidate_id
            manifest.release = compose.split_image_ref(candidate_ref)[1]
            manifest.management = "stable"
            manifest.corePort = verified[0][9881][1]
            manifest.sitePort = verified[0][9890][1]
            manifest.stage = "installed"
            install.write_manifest(home, manifest)
            journal = None
            if run:
                _write_outcome(home, "committed", None, run["made"])
            try:
                _remove_journal(home)
            except OSError:
                # Committed; the candidate-match branch of the next run completes this safely.
                warnings.append("Journal cleanup failed; the next update completes it safely.")
            _move_whatsapp_runtime(args, home, manifest, warnings)
            if run and not any(w.endswith(NOT_MOVED) for w in warnings):
                _write_outcome(home, "deployed", None, run["made"])

            report = install.observe(home, manifest)
            result = ok_envelope("update", op, report["state"], checks + report["checks"],
                                 warnings + report["warnings"], report["dashboard"])
            result.update(imageId=candidate_id, previousImageId=old_id, installationMode="standalone",
                          management="stable", release=manifest.release, backupId=op)
            operations.log_event("update", op, "commit", "updated", "ok",
                                 duration_ms=timer.elapsed_ms(), image=candidate_ref)
            return result
        except KeyboardInterrupt as exc:
            err = operational_error("operation_interrupted", "Update was interrupted.", stage,
                                    "Retry the update; an unfinished journal is recovered first.")
            recovery_journal = journal
            if recovery_journal is not None:
                return _recover_and_report(op, err, home, manifest, recovery_journal, checks,
                                           warnings, timer, old_id, candidate_id, run)
            raise operational_error("operation_interrupted", "Update was interrupted.", stage,
                                    "Retry the update.") from exc
        except CommandError as err:
            if journal is not None:
                return _recover_and_report(op, err, home, manifest, journal, checks, warnings,
                                           timer, old_id, candidate_id, run)
            return _fail(op, err, home, manifest, checks, warnings, timer, candidate_ref)
        except compose.RunError as exc:
            err = operational_error("docker_unreachable", "Docker state could not be verified.", stage,
                                    "Run aira doctor and retry the update.")
            if journal is not None:
                return _recover_and_report(op, err, home, manifest, journal, checks, warnings,
                                           timer, old_id, candidate_id, run)
            return _fail(op, err, home, manifest, checks, warnings, timer, candidate_ref)
        except (OSError, ValueError, RuntimeError) as exc:
            err = operational_error("path_unwritable", "Update could not read or write a required file.",
                                    stage, "Check permissions and disk space, then retry.")
            if journal is not None:
                return _recover_and_report(op, err, home, manifest, journal, checks, warnings,
                                           timer, old_id, candidate_id, run)
            return _fail(op, err, home, manifest, checks, warnings, timer, candidate_ref)
