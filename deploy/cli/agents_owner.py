"""Proof of what this home made, so that nothing else is ever changed (docs/trd/agents.md#ownership)."""

from __future__ import annotations

import hashlib
import json
import shutil
from pathlib import Path

from . import install
from .result import CommandError, conflict_error

# Only our own writer makes a name that ends so.
SUFFIX = ".aira-agents-tmp"
RECORD = "owned.json"
JOURNAL = "journal.json"


def write_text(path, text, mode=0o600):
    install.atomic_write_text(path, text, mode, suffix=SUFFIX)


def sweep(path):
    """Remove what a killed write of ``path`` left beside it. True when there was any."""
    found = list(Path(path).parent.glob(f".{Path(path).name}.????????{SUFFIX}"))
    for temp in found:
        temp.unlink(missing_ok=True)
    return bool(found)


def not_owned(message, recovery):
    return conflict_error("agents_not_owned", message, stage="preflight", recovery=recovery)


def new(home, manifest, address):
    return {"schemaVersion": 1, "installId": manifest.installId, "home": str(home), "address": address,
            "files": {}, "folders": [], "parentRouteId": None, "routeId": None, "helperSha256": None}


def write(home, record):
    install.ensure_private_dir(Path(home) / "agents")
    write_text(Path(home) / "agents" / RECORD, json.dumps(record, sort_keys=True) + "\n")


def proved(home, manifest):
    """This home's record, or None when there is none. Anyone else's record refuses every change."""
    unknown = ("Restore <home>/agents/owned.json from your records, or stop the agents Compose project and remove "
               "<home>/agents yourself.")
    try:
        value = json.loads(install.read_owned_text(Path(home) / "agents" / RECORD, 64 * 1024))
    except FileNotFoundError:
        return None
    except (CommandError, OSError, ValueError):
        raise not_owned("The agents ownership record cannot be read.", unknown) from None
    if not (isinstance(value, dict) and value.get("schemaVersion") == 1 and isinstance(value.get("files"), dict)
            and isinstance(value.get("folders"), list) and isinstance(value.get("home"), str)):
        raise not_owned("The agents ownership record is invalid.", unknown)
    if value.get("installId") != manifest.installId:
        raise not_owned("<home>/agents belongs to another installation.", unknown)
    if value["home"] != str(home):
        raise not_owned(f"Agents was set up at {value['home']}. This home is a copy of it, or was moved.",
                        f"Run the command on {value['home']}. Move a moved home back to that path first.")
    return value


def prove_marker(record, marker, receipt, inert):
    """The adapter in a Hermes checkout is ours only when its routes are the ones this home negotiated."""
    route = marker.get("routeId")
    mine = bool(record) and marker.get("parentRouteId") == record.get("parentRouteId") \
        and (route == inert or route == record.get("routeId"))
    if mine and isinstance(receipt, dict) and "routeId" in receipt:
        mine = receipt.get("parentRouteId") == marker.get("parentRouteId") and route in (inert, receipt["routeId"])
    if not mine:
        raise not_owned("The agents adapter in this Hermes checkout names a route that this home did not make.",
                        "Run aira agents remove on the installation that set it up.")


def write_files(home, record, bodies, folders):
    """Record each file's bytes before writing it, so a kill never leaves one that cannot be proved."""
    directory = Path(home) / "agents"
    record["files"] = {name: hashlib.sha256(body.encode()).hexdigest() for name, body in bodies.items()}
    record["folders"] = list(folders)
    write(home, record)
    for name in folders:
        install.ensure_private_dir(directory / name)
    for name, body in bodies.items():
        write_text(directory / name, body)


def delete_files(home, record):
    """Delete the recorded files whose bytes still match, and the recorded folders."""
    directory = Path(home) / "agents"
    for name in record["folders"]:
        folder = directory / name
        if folder.is_dir() and not folder.is_symlink():
            shutil.rmtree(folder)
    for name, digest in record["files"].items():
        path = directory / name
        sweep(path)
        if path.is_file() and not path.is_symlink() and hashlib.sha256(path.read_bytes()).hexdigest() == digest:
            path.unlink()


def strangers(home):
    """What is in <home>/agents beside the journal, the record and our staging files."""
    directory = Path(home) / "agents"
    if not directory.is_dir():
        return []
    return sorted(p.name for p in directory.iterdir()
                  if p.name not in (JOURNAL, RECORD) and not p.name.endswith(SUFFIX))


def finish(home):
    """Drop the journal and the record, in that order, and the folder when nothing else is in it."""
    directory = Path(home) / "agents"
    for name in (JOURNAL, RECORD):
        sweep(directory / name)
        (directory / name).unlink(missing_ok=True)
    if directory.is_dir() and not any(directory.iterdir()):
        directory.rmdir()
