"""Install and remove the standalone agents adapter generation (docs/trd/agents.md#standalone-transport).

Modelled on standalone_photo.py. The gateway must be stopped. The inert marker is written first, so a
partial install is always recognisable, and the active marker is published last.
"""

from __future__ import annotations

import json
import os
import shutil
import time
from pathlib import Path
from types import SimpleNamespace

from . import agents_owner, hermes, install
from .result import CommandError, conflict_error, operational_error, rollback_error

VERSION = "hermes-v0.23.4"
MARKER = hermes.AGENTS_MARKER
ADAPTER_STATE = ("aira-agents-chats.json", "aira-agents-attempts.json")
ADAPTER_FOLDER = "aira-agents-tmp"
# A valid route shape that no core issues: the marker stays inert until negotiation returns a real one.
INERT_ROUTE = "00000000-0000-4000-8000-000000000000"
STOP_GATEWAY = "Stop it with: hermes -p {profile} gateway stop"


patch_module = hermes.agents_patch_module


def unsupported(message, recovery):
    return conflict_error("agents_transport_unsupported", message, stage="preflight", recovery=recovery)


def marker_path(profile_dir):
    return Path(profile_dir) / MARKER


def read_json(path):
    value = hermes._read(path, private=True, optional=True)
    return json.loads(value[0]) if value else None


def locate(home):
    """Paths of the selected attachment from its private host record. Needs no running core."""
    home = Path(home)
    try:
        host = json.loads(install.read_owned_text(home / "data/standalone/attach-host.json", 8192))
    except FileNotFoundError:
        raise unsupported("No Hermes profile is attached. The managed WhatsApp runtime is not supported.",
                          "Attach Hermes v0.23.4: aira attach-hermes --profile NAME --protocol v2 --apply") from None
    if host.get("schemaVersion") != 2 or host.get("adapterVersion") != VERSION:
        raise unsupported("Agents MCP needs a Hermes v0.23.4 typed v2 attachment.",
                          "Upgrade Hermes, then run aira attach-hermes --protocol v2 --apply.")
    root, source = Path(host["hermesHome"]), Path(host["sourceDir"])
    profile = host["profile"]
    profile_dir = root if profile == "default" else root / "profiles" / profile
    environments = [(source / name / "bin/python", source / name / "bin/hermes") for name in (".venv", "venv")]
    environments = [pair for pair in environments if all(path.is_file() for path in pair)]
    return {
        "home": home, "profile": profile, "sourceDir": source, "hermesHome": root, "profileDir": profile_dir,
        "parentRouteId": host.get("routeId"), "capabilities": host.get("capabilities", []),
        "python": environments[0][0] if environments else source / "venv/bin/python",
        "native": source / patch_module().ADAPTER, "common": source / "gateway/aira_agents.py",
        "helper": source / "gateway/aira_agents_transport.py", "marker": marker_path(profile_dir),
    }


class Effects:
    """The adapter's external effects. Tests replace this object."""

    def __init__(self, core_post):
        self.core_post = core_post  # (body) -> (status, parsed)

    def running(self, loc):
        return hermes._profile_status(loc)

    def parent(self, args):
        from . import standalone_photo

        return standalone_photo._parent(args)[0]


def require_stopped(loc, effects):
    if effects.running(loc):
        raise conflict_error("hermes_unsupported", "The selected Hermes gateway is running.", stage="preflight",
                             recovery=STOP_GATEWAY.format(profile=loc["profile"]))


def release_files(repo_root):
    roots = Path(repo_root) / "deploy/gateway" if repo_root else Path(__file__).resolve().parents[1] / "gateway"
    return (roots / "aira_agents.py").read_bytes(), (roots / "standalone_agents_adapter.py").read_bytes()


def _write(path, record):
    hermes._write(path, record, suffix=agents_owner.SUFFIX)


def _write_marker(loc, marker):
    record = ((json.dumps(marker, sort_keys=True) + "\n").encode(), 0o600)
    _write(loc["marker"], record)
    if hermes._read(loc["marker"], private=True) != record:
        raise OSError("agents marker readback mismatch")


def _body(loc, digest, action, **extra):
    return {"schemaVersion": 1, "adapterVersion": VERSION, "profile": loc["profile"],
            "parentRouteId": loc["parentRouteId"], "action": action, "helperSha256": digest,
            "deadlineMs": int(time.time() * 1000) + 9000, **extra}


def _connect(loc, digest, effects):
    status, data = effects.core_post(_body(loc, digest, "connect"))
    agents = data.get("agents") if status == 200 and isinstance(data, dict) else None
    if (not isinstance(agents, dict) or agents.get("profile") != loc["profile"]
            or not hermes.hermes_versions.valid_route_id(agents.get("routeId"))
            or agents["routeId"] == loc["parentRouteId"]):
        raise operational_error("hermes_contract_failed", "The core did not confirm the agents route.", "attach",
                                "Run aira doctor, then retry.")
    return agents["routeId"]


def _verify_parent(loc, args, effects):
    """Exact completed typed parent with the exact photo files, as hermes._plan proves them."""
    plan = effects.parent(SimpleNamespace(home=str(loc["home"]), repo_root=args.repo_root))
    if not plan.get("photoOverlay"):
        raise conflict_error("agents_photo_files_missing", "Agents MCP builds on the web-photo files.",
                             stage="preflight",
                             recovery="With the gateway stopped, run aira attach-web-photos --apply --yes.")


def refuse_adapter_state(loc):
    """What the adapter will save must not be there yet: whatever is there now is not ours to delete later."""
    found = [name for name in (*ADAPTER_STATE, ADAPTER_FOLDER) if os.path.lexists(loc["profileDir"] / name)]
    if found:
        raise conflict_error("agents_path_conflict", "The Hermes profile already holds " + ", ".join(found) + ".",
                             stage="preflight", recovery="Move them away, then run aira agents setup again.")


def attach(args, loc, effects, op, record, save):
    """Install and negotiate. Restores the exact previous files on any failure. Returns the backup id.

    ``save`` keeps ``record``, the ownership proof, ahead of each route the checkout comes to name.
    """
    patch = patch_module()
    require_stopped(loc, effects)
    with hermes.SourceLock(loc["sourceDir"]):
        _verify_parent(loc, args, effects)
        native = hermes._read(loc["native"])
        if any(hermes._read(loc[name], private=name == "marker", optional=True) is not None
               for name in ("common", "helper", "marker")):
            raise conflict_error("hermes_contract_failed", "An unfamiliar agents file already exists.")
        refuse_adapter_state(loc)
        common, helper = release_files(args.repo_root)
        try:
            digest = patch.verified_helper_digest(common, helper)
            patched = patch.patch_adapter(native[0])
        except ValueError:
            raise conflict_error("hermes_contract_failed", "The adapter or helper bytes are not the reviewed ones.") \
                from None
        compile(patched, str(loc["native"]), "exec")

        backups = loc["home"] / "data/standalone/agents-attach-backups"
        install.ensure_private_dir(backups)
        backup = backups / op
        backup.mkdir(mode=0o700)
        hermes._write(backup / "native.orig", (native[0], 0o600))
        install.atomic_write_text(backup / "manifest.json",
                                  json.dumps({"schemaVersion": 1, "mode": native[1]}) + "\n")

        marker = {"schemaVersion": 1, "state": "revoked", "profile": loc["profile"],
                  "parentRouteId": loc["parentRouteId"], "routeId": INERT_ROUTE, "helperSha256": digest}
        route = None
        record.update(parentRouteId=loc["parentRouteId"], routeId=None, helperSha256=digest)
        save(record)
        try:
            _write_marker(loc, marker)
            for name, content in (("common", (common, 0o644)), ("helper", (helper, 0o644)),
                                 ("native", (patched, native[1]))):
                _write(loc[name], content)
                if hermes._read(loc[name]) != content:
                    raise OSError("adapter readback mismatch")
            route = _connect(loc, digest, effects)
            record["routeId"] = route
            save(record)
            require_stopped(loc, effects)
            _write_marker(loc, {**marker, "state": "active", "routeId": route})
        except (CommandError, OSError, ValueError, KeyboardInterrupt) as err:
            try:
                detach(args, loc, effects, record)
            except (CommandError, OSError, ValueError) as failed:
                raise rollback_error("rollback_failed", "The agents adapter could not be restored.", "attach",
                                     "Check the private backup " + op + ", then run aira agents remove.") from failed
            raise err
    return op


def _held_route(loc, marker):
    """The route the core's private receipt still names for this parent, or None once it has ended.

    Health cannot answer this: it reports no capability whenever agents are off.
    """
    receipt = read_json(loc["home"] / "data/standalone/hermes-agents.json")
    if isinstance(receipt, dict) and receipt.get("parentRouteId") == marker["parentRouteId"]:
        return receipt.get("routeId")
    return None


def _disconnect(loc, marker, effects):
    held = _held_route(loc, marker)
    if held is None:
        return
    # After a lost or later negotiation the marker is behind. Connect is idempotent and answers the held route.
    route = held if marker["routeId"] == held else _connect(loc, marker["helperSha256"], effects)
    effects.core_post(_body(loc, marker["helperSha256"], "disconnect", routeId=route))
    if _held_route(loc, marker) is None:
        return
    raise operational_error("hermes_contract_failed", "The core did not end the agents route.", "remove",
                            "Start the core, then run aira agents remove again.")


def marker_of(args, loc, record):
    """The adapter's marker, rebuilt from the record when it was lost. None when nothing of ours is there."""
    marker = read_json(loc["marker"])
    if marker is not None or not (record and record.get("parentRouteId")):
        return marker
    marker = {"schemaVersion": 1, "state": "revoked", "profile": loc["profile"],
              "parentRouteId": record["parentRouteId"], "routeId": record.get("routeId") or INERT_ROUTE,
              "helperSha256": record.get("helperSha256")}
    present = any(hermes._read(loc[name], optional=True) is not None for name in ("common", "helper"))
    saved = any(os.path.lexists(loc["profileDir"] / name) for name in (*ADAPTER_STATE, ADAPTER_FOLDER))
    patched = patch_module().classify_adapter(hermes._read(loc["native"])[0]) != "photo"
    return marker if present or saved or patched or _held_route(loc, marker) is not None else None


def detach(args, loc, effects, record):
    """Exact inverse, for the adapter this home made. Safe on a partial install. The marker goes last."""
    marker = marker_of(args, loc, record)
    if marker is not None:
        agents_owner.prove_marker(record, marker, read_json(loc["home"] / "data/standalone/hermes-agents.json"),
                                  INERT_ROUTE)
    for name in ("marker", "native", "common", "helper"):
        agents_owner.sweep(loc[name])
    if marker is None:
        return False
    patch = patch_module()
    require_stopped(loc, effects)
    native = hermes._read(loc["native"])
    try:
        original = patch.restore_adapter(native[0])
    except ValueError:
        original = None
        if patch.classify_adapter(native[0]) != "photo":
            raise conflict_error("hermes_contract_failed", "The native adapter has unfamiliar changes.",
                                 recovery="Restore the reviewed Hermes source, then retry.") from None
    release = release_files(args.repo_root)
    present = [hermes._read(loc[name], optional=True) for name in ("common", "helper")]
    exact = [record is None or record[0] == body for record, body in zip(present, release)]
    if not all(exact) and not (all(present) and patch.helper_digest(present[0][0], present[1][0])
                               == marker.get("helperSha256")):
        raise conflict_error("hermes_contract_failed", "An installed agents file differs from the reviewed one.",
                             recovery="Inspect gateway/aira_agents*.py in the Hermes checkout.")
    # Stop the adapter from sending before the core forgets the route.
    revoked = {**marker, "state": "revoked"}
    _write_marker(loc, revoked)
    if original is not None:
        _write(loc["native"], (original, native[1]))
        if hermes._read(loc["native"]) != (original, native[1]):
            raise OSError("adapter restore mismatch")
    for name in ("common", "helper"):
        loc[name].unlink(missing_ok=True)
        for cached in (loc[name].parent / "__pycache__").glob(loc[name].stem + ".*.pyc"):
            cached.unlink(missing_ok=True)
    # The marker stays until the core confirms, so a failed disconnect can be retried.
    _disconnect(loc, revoked, effects)
    # What the running adapter saved: chat marks, its send journal and a transfer folder. No route reads them again.
    for name in ADAPTER_STATE:
        (loc["profileDir"] / name).unlink(missing_ok=True)
    shutil.rmtree(loc["profileDir"] / ADAPTER_FOLDER, ignore_errors=True)
    loc["marker"].unlink(missing_ok=True)
    return True
