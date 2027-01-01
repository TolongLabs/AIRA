"""Host lifecycle of the managed WhatsApp runtime (docs/trd/whatsapp-runtime.md#host-commands)."""

from __future__ import annotations

import contextlib
import hashlib
import http.client
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
from pathlib import Path
from urllib.parse import urlsplit

from . import compose, install, prompt, update
from .result import (
    CommandError, args_error, conflict_error, error_envelope, ok_envelope, operational_error, prereq_error, progress,
)

COMMAND = "whatsapp"
IMAGE_LABEL = "io.tolonglabs.aira.whatsapp-runtime"
SOURCE_HOST = "raw.githubusercontent.com"
SOURCE_REPOSITORY = "NousResearch/hermes-agent"
MIN_FREE_BYTES = 1024 ** 3
MAX_FILE_BYTES = 1024 * 1024
REGISTRY_PATH = "/app/dist/src/whatsapp-runtime/bundle.json"
MAX_REGISTRY_BYTES = 64 * 1024
REQUIRED_FILES = {"bridge.js", "package.json", "package-lock.json"}
REGISTRY_TIMEOUT_S = 60
DOWNLOAD_TIMEOUT_S = 60
PACKAGE_TIMEOUT_S = 900
PACKAGE_MEMORY = "1g"
CORE_STATES = ("absent", "prepared", "awaiting_scan", "linked_unapproved", "ready",
               "expired", "failed", "cancelled", "unlinked")
CORE_REASONS = ("interrupted", "timeout", "owner_cancelled", "wrong_account", "logged_out", "passkey_required",
                "runtime_lost", "bundle_mismatch",
                "session_missing", "bridge_exited")
HEX64 = re.compile(r"^[0-9a-f]{64}$")
FILE_NAME = re.compile(r"^[A-Za-z0-9_][A-Za-z0-9_.-]*$")
TEMP_NAME = re.compile(r"^\.(?:compose\.yml|runtime\.json)\.[a-z0-9_]{8}$")
TOKEN = re.compile(rb"[0-9a-f]{64}\n")
# The runtime's own marker, killed between its write and its rename.
MARKER_TEMP = re.compile(r"^\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.tmp$")
# Names the pairing that a session belongs to (src/whatsapp-runtime/files.ts).
ATTEMPT_FILE = "aira-attempt.json"
DAEMON = re.compile(r"^[A-Za-z0-9:_-]{8,128}$")
# Normally one, and up to three while a replacement runs. Each kill between a receipt and its cleanup can add one.
MAX_BUNDLES = 8
CREDENTIALS = ("whatsapp-link.token", "owner.token", "gateway.token")
# Our records hold a few brackets. A count, unlike the parser's own limit, is the same on every Python version.
MAX_RECORD_BRACKETS = 64
# Docker's own exit codes for a container that it could not run.
NOT_RUN = (125, 126, 127)
# Docker's mount types other than `bind`: only these may lack a source on the host.
SOURCELESS_MOUNTS = ("volume", "image", "tmpfs", "npipe", "cluster")
PS_FORMAT = '{"ID":{{json .ID}},"State":{{json .State}},"Service":{{json (.Label "com.docker.compose.service")}}}'


class _SameHostRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        target = urlsplit(newurl)
        if target.scheme != "https" or target.netloc != SOURCE_HOST:
            raise ValueError("redirect refused")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def download(url):
    """Bounded HTTPS read from the one source host. The caller checks the hash before using the bytes."""
    parsed = urlsplit(url)
    if parsed.scheme != "https" or parsed.netloc != SOURCE_HOST:
        raise ValueError("source refused")
    deadline = time.monotonic() + DOWNLOAD_TIMEOUT_S
    data = bytearray()
    with urllib.request.build_opener(_SameHostRedirect).open(url, timeout=30) as response:
        while chunk := response.read1(64 * 1024):
            data += chunk
            if len(data) > MAX_FILE_BYTES:
                raise ValueError("file too large")
            if time.monotonic() > deadline:
                raise TimeoutError()
    return bytes(data)


def _template(repo_root):
    if repo_root:
        return Path(repo_root) / "deploy" / "whatsapp.compose.yml"
    return Path(__file__).resolve().parents[1] / "whatsapp.compose.yml"


def _read_output(argv, limit, timeout_s):
    """Exact stdout bytes of a child, read no further than one byte past the limit."""
    try:
        with subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.DEVNULL) as child:
            timer = threading.Timer(timeout_s, child.kill)
            timer.start()
            try:
                data = child.stdout.read(limit + 1)
                if len(data) > limit:
                    child.kill()
                code = child.wait()
            finally:
                timer.cancel()
                if child.poll() is None:
                    child.kill()
    except OSError as exc:
        raise compose.RunError("unreachable") from exc
    if code < 0 and len(data) <= limit:
        raise compose.RunError("timeout")
    return code, data


def load_bundle(image_id):
    """The registry of the installed image, so the host and the core agree on the bundle."""
    name = "aira-whatsapp-registry-" + uuid.uuid4().hex[:16]
    argv = ["docker", "run", "--rm", "--name", name, "--pull", "never", "--network", "none", "--read-only",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--entrypoint", "cat", image_id, REGISTRY_PATH]
    try:
        code, raw = _read_output(argv, MAX_REGISTRY_BYTES, REGISTRY_TIMEOUT_S)
        # `cat` ends with 0 or 1, and is killed past the limit. Any other end is not an answer about the image.
        if code not in (0, 1) and len(raw) <= MAX_REGISTRY_BYTES:
            raise compose.RunError("unreachable")
    except compose.RunError as exc:
        _discard_container(name)
        raise operational_error("docker_unreachable", "The image could not be read.", "plan",
                                "Run aira doctor, then retry.", retryable=True) from exc
    try:
        value = json.loads(raw, object_pairs_hook=compose.unique_fields)
        files = {entry["path"]: entry["sha256"] for entry in value["files"]}
        valid = (
            code == 0 and len(raw) <= MAX_REGISTRY_BYTES
            and value["schemaVersion"] == 1 and re.fullmatch(r"[0-9a-f]{40}", value["revision"])
            and all(FILE_NAME.fullmatch(part) for part in value["source"].split("/"))
            and REQUIRED_FILES <= set(files) and len(files) == len(value["files"])
            and all(FILE_NAME.fullmatch(name) and name != "node_modules" and HEX64.fullmatch(digest)
                    for name, digest in files.items())
        )
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        valid = False
    if not valid:
        raise prereq_error("image_unsupported", "The installed image has no valid bridge registry.",
                           "Run aira update to a release that includes it.")
    return {"id": hashlib.sha256(raw).hexdigest(), "revision": value["revision"],
            "source": value["source"], "files": files}


def _discard_container(name):
    # Killing the Docker client does not stop its container.
    try:
        compose.run(["docker", "rm", "--force", name], timeout_s=30)
    except compose.RunError:
        pass


def _conflict(message="The WhatsApp runtime directory or project has foreign content.",
              recovery="Move the foreign content aside, then repeat the command."):
    return conflict_error("whatsapp_state_conflict", message, recovery=recovery)


def _present(path):
    """Only a missing entry is absent. One that cannot be looked up is an error, never absence."""
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    except OSError as exc:
        raise _conflict(f"{path.name} could not be looked up.",
                        "Check the file system, then repeat the command.") from exc
    return True


@contextlib.contextmanager
def _reading():
    """The runtime directory as one reading: an entry that goes meanwhile, or cannot be read, is a conflict."""
    try:
        yield
    except FileNotFoundError as exc:
        # Another command renames and deletes its staging directories.
        raise _conflict("The WhatsApp runtime directory changed while it was read.", "Repeat the command.") from exc
    except OSError as exc:
        raise _conflict("The WhatsApp runtime directory could not be read.",
                        "Check the file system, then repeat the command.") from exc


def _damaged():
    return _conflict("A private record is damaged and cannot be one of ours.",
                     "Restore the record from a backup, then repeat the command.")


def _fields(pairs):
    value = dict(pairs)
    if len(value) != len(pairs):
        raise _damaged()  # Which of the two counts is a guess.
    return value


def _record(text):
    """One of our records. Text that is not JSON raises ValueError; what JSON allows and we never write is damage."""
    if text.count("[") + text.count("{") > MAX_RECORD_BRACKETS:
        raise _damaged()
    value = json.loads(text, object_pairs_hook=_fields)
    if isinstance(value, dict) and type(value.get("schemaVersion", 0)) is not int:
        raise _damaged()  # True and 1.0 compare equal to 1.
    return value


def _owned(path, kind, mode=None):
    """lstat an expected entry; refuse symlinks, hard links, foreign owners, other types and wider modes."""
    info = path.lstat()
    expected = stat.S_ISDIR if kind == "dir" else stat.S_ISREG
    if not expected(info.st_mode) or info.st_uid != os.geteuid() or (
            mode is not None and stat.S_IMODE(info.st_mode) != mode) or (kind == "file" and info.st_nlink != 1):
        raise _conflict()
    return info


def _stage_prefix(manifest):
    return f".stage-{manifest.installId}-"


def _refuse_mounts(root):
    """A mount below our directory can expose files that are not ours to delete."""
    base = os.path.realpath(root)
    try:
        lines = Path("/proc/self/mountinfo").read_text(encoding="utf-8", errors="surrogateescape")
    except OSError as exc:
        raise _conflict("The mounts of the WhatsApp runtime directory could not be verified.") from exc
    # Only a newline ends a record: the kernel leaves other line-break characters in a path as they are.
    for line in filter(None, lines.split("\n")):
        point = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m.group(1), 8)), line.split(" ")[4])
        if point == base or point.startswith(base + "/"):
            raise _conflict("The WhatsApp runtime directory holds a mount.")


def tree_id(root):
    """Digest of a published directory (docs/trd/whatsapp-runtime.md#ownership-and-isolation)."""
    root = os.fsencode(root)
    entries = []

    def walk(directory):
        for entry in os.scandir(directory):
            path = os.path.relpath(entry.path, root)
            if entry.is_symlink():
                entries.append((path, b"l " + os.readlink(entry.path)))
            elif entry.is_dir(follow_symlinks=False):
                walk(entry.path)
            elif entry.is_file(follow_symlinks=False):
                with open(entry.path, "rb") as handle:
                    entries.append((path, b"f " + hashlib.sha256(handle.read()).hexdigest().encode()))
            else:
                raise _conflict()

    walk(root)
    return hashlib.sha256(b"".join(line + b" " + path + b"\n" for path, line in sorted(entries))).hexdigest()


def _check_tree(root, links_below=None):
    """Refuse foreign owners and special files. Symlinks are tolerated only below `links_below`, never followed."""
    with os.scandir(root) as found:
        entries = list(found)
    for entry in entries:
        path = Path(entry.path)
        info = entry.stat(follow_symlinks=False)
        if info.st_uid != os.geteuid():
            raise _conflict()
        if stat.S_ISDIR(info.st_mode):
            _check_tree(path, links_below)
        elif stat.S_ISLNK(info.st_mode):
            if links_below is None or links_below not in path.parents:
                raise _conflict()
        elif not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise _conflict()


def _check_session(root):
    """Only the bridge's own files: single regular *.json entries, and the marker's staging file.

    A running bridge may replace one meanwhile.
    """
    for entry in os.scandir(root):
        try:
            info = entry.stat(follow_symlinks=False)
        except FileNotFoundError:
            continue
        ours = entry.name.endswith(".json") or MARKER_TEMP.fullmatch(entry.name)
        if not ours or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
            raise _conflict("The WhatsApp session directory has foreign content.")


def receipt_present(home):
    return _present(home / "whatsapp" / "runtime.json")


def read_receipt(home, manifest):
    path = home / "whatsapp" / "runtime.json"
    if not receipt_present(home):
        return None
    _owned(path, "file", 0o600)
    try:
        value = _record(install.read_owned_text(path, 4096))
        valid = (
            set(value) == {"schemaVersion", "installId", "daemonId", "bundleId", "imageId", "bundles", "stage"}
            and value["schemaVersion"] == 1 and value["installId"] == manifest.installId
            and DAEMON.fullmatch(value["daemonId"]) and value["bundleId"] in value["bundles"]
            and len(value["bundles"]) <= MAX_BUNDLES
            and all(HEX64.fullmatch(part) for pair in value["bundles"].items() for part in pair)
            and install.DIGEST_RE.fullmatch(value["imageId"])
            and value["stage"] in ("prepared", "installed")
        )
    except CommandError as exc:
        if exc.code == "whatsapp_state_conflict":
            raise
        valid = False  # Larger than a receipt can be.
    except (ValueError, KeyError, TypeError, AttributeError):
        valid = False
    if not valid:
        raise _conflict("The WhatsApp host receipt does not belong to this installation.")
    return value


def scan(home, manifest):
    """Read-only ownership check of <home>/whatsapp. Returns the host receipt or None."""
    with _reading():
        return _scan(home, manifest)


def _scan(home, manifest):
    root = home / "whatsapp"
    if not _present(root):
        return None
    _owned(root, "dir", 0o700)
    _refuse_mounts(root)
    receipt = read_receipt(home, manifest)
    for entry in root.iterdir():
        name = entry.name
        if name == "runtime":
            _owned(entry, "dir", 0o700)
            for item in entry.iterdir():
                # The receipt names a bundle before it appears, so any other directory is not ours.
                if receipt is None or item.name not in receipt["bundles"]:
                    raise _conflict()
                _owned(item, "dir", 0o700)
                _check_tree(item, links_below=item / "node_modules")
        elif name.startswith(_stage_prefix(manifest)):
            _owned(entry, "dir", 0o700)
            _check_tree(entry, links_below=entry / "node_modules")
        elif TEMP_NAME.fullmatch(name):
            _owned(entry, "file")
        elif receipt and name == "session":
            _owned(entry, "dir", 0o700)
            _check_session(entry)
        elif receipt and name in ("compose.yml", "runtime.json"):
            _owned(entry, "file", 0o600)
        else:
            raise _conflict()
    return receipt


def _inode(path):
    """Device and inode of the entry itself, or None without one."""
    with _reading():
        try:
            info = path.lstat()
        except FileNotFoundError:
            return None
    return info.st_dev, info.st_ino


def _content(found):
    """What an identity says about the content of the session."""
    return [item for item in found if item[0] in ("pairing", "session")]


def _session(root):
    return _content(_identity(root, None, [], False)[2])


def _final(home, manifest, session, preparing=False, going=()):
    """The one proof before anything of ours goes or starts. After the last answer from Docker it looks at everything
    again: the directory is ours and holds no host mount, every entry is the one that was there, and the session holds
    `session`. That is None while a bridge may write it."""
    root = home / "whatsapp"

    def seen():
        found = _identity(root, None, [], session is None)[2]
        return found if session is not None else [item for item in found if item[0] != "pairing"]

    scan(home, manifest)
    before = seen()
    entries = containers(home, manifest, scan(home, manifest), preparing, going)
    scan(home, manifest)
    after = seen()
    if before != after or session is not None and _content(after) != session:
        raise _conflict("The WhatsApp runtime directory changed during the last check. Nothing more was changed.",
                        "Check its content, then repeat the command.")
    if session is None and not _live(entries):
        # The bridge stopped, so from here its session is held still: look once more, with the content.
        return _final(home, manifest, _session(root), preparing, going)
    return entries


def _last_look(home, manifest, proved, stopped=False, session=None, going=()):
    """The last check before something of ours goes: the final proof, then `proved`, whether what was verified is still
    there. `stopped` also refuses any container of the runtime."""
    if _final(home, manifest, session, going=going) and stopped:
        raise _conflict("The WhatsApp runtime started again during the removal. Nothing more was deleted.",
                        "Repeat the removal.")
    if not proved():
        raise _conflict("The WhatsApp runtime directory changed before a deletion. Nothing more was deleted.",
                        "Check its content, then repeat the command.")


def _delete(home, manifest, directory, proved, stopped=False, session=None, origin=()):
    """The one recursive delete below <home>/whatsapp. `origin` are the paths that the directory had before."""
    _last_look(home, manifest, proved, stopped, session, (directory, *origin))
    shutil.rmtree(directory)


def _verified(directory, bundle):
    """The exact registry files, plus node_modules."""
    try:
        if {p.name for p in directory.iterdir()} - {"node_modules"} != set(bundle["files"]):
            return False
        for name, digest in bundle["files"].items():
            path = directory / name
            info = path.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_FILE_BYTES:
                return False
            if hashlib.sha256(path.read_bytes()).hexdigest() != digest:
                return False
    except OSError:
        return False
    return True


def project_name(manifest):
    return manifest.project + "-whatsapp"


def _docker(argv, timeout_s=90):
    env = {k: v for k, v in os.environ.items() if not k.startswith(("AIRA_", "COMPOSE_"))}
    try:
        return compose.run(argv, timeout_s=timeout_s, env=env)
    except compose.RunError as exc:
        raise operational_error("docker_unreachable", "Docker did not complete the operation.", "docker",
                                "Run aira doctor, then retry.", retryable=True) from exc


def _compose(home, project, args):
    root = home / "whatsapp"
    # Always this exact file: without -f, Compose takes one from a parent directory, which is the core's.
    return _docker(["docker", "compose", "--project-directory", str(root), "-f", str(root / "compose.yml"),
                    "--project-name", project] + args)


def daemon_id():
    code, out, _ = _docker(["docker", "info", "--format", "{{.ID}}"], 20)
    if code != 0 or not DAEMON.fullmatch(out.strip()):
        raise operational_error("docker_unreachable", "The Docker daemon could not be identified.", "plan",
                                "Run aira doctor, then retry.", retryable=True)
    return out.strip()


def _unverified():
    return operational_error("docker_unreachable", "Docker state could not be verified.", "plan",
                             "Run aira doctor, then retry.", retryable=True)


def _inventory(code, out, fields, key=None):
    """A Docker listing. An unreadable one is an error, never empty."""
    if code != 0 or not out.strip():
        raise _unverified()
    try:
        return compose.listing(out, fields, key)
    except compose.RunError as exc:
        raise _unverified() from exc


def _projects():
    code, out, _ = _docker(["docker", "compose", "ls", "--all", "--format", "json"], 30)
    return _inventory(code, out, ("Name", "ConfigFiles"), "Name")


def containers(home, manifest, receipt, preparing=False, going=()):
    """Entries of the runtime's project, after proving the daemon and the project are ours. Each carries its mount
    `Sources` when there is something that a mount could reach.

    `preparing` also refuses a container that would reach a session that does not exist yet. `going` are directories
    about to be deleted, which no other container may mount."""
    project = project_name(manifest)
    if receipt and daemon_id() != receipt["daemonId"]:
        raise _conflict("The WhatsApp runtime was prepared on another Docker daemon.")

    projects = _projects()
    expected = str(home / "whatsapp" / "compose.yml")
    for listing in projects:
        files = listing["ConfigFiles"].split(",")
        # Our project has exactly our file: an override would have changed the container. Our file under another
        # project name is a runtime that `down` would miss.
        if files != [expected] if listing["Name"] == project else expected in files:
            raise _conflict()
    entries = []
    if any(p["Name"] == project for p in projects):
        if receipt is None:
            raise _conflict()
        if _present(home / "whatsapp" / "compose.yml"):
            code, out, _ = _compose(home, project, ["ps", "--all", "--no-trunc", "--format", "json"])
        else:
            code, out, _ = _docker(["docker", "ps", "--all", "--no-trunc", "--filter",
                                    f"label=com.docker.compose.project={project}", "--format", PS_FORMAT], 30)
        # Compose names no container of a project that has just gone. Then it is no longer listed either.
        gone = code == 0 and out.strip() in ("", "[]") and all(p["Name"] != project for p in _projects())
        entries = [] if gone else _inventory(code, out, ("ID", "Service", "State"))
        if not entries and not gone or any(e["State"] not in compose.CONTAINER_STATES for e in entries):
            raise _unverified()
        if any(e["Service"] != "whatsapp" for e in entries):
            raise _conflict()
    ours = {e["ID"] for e in entries}
    if len(ours) != len(entries) or not all(HEX64.fullmatch(cid) for cid in ours):
        raise _unverified()
    if not entries and not preparing and not _present(home / "whatsapp"):
        return entries  # Nothing here that a mount could reach.
    mounts = _mounts()
    if ours - set(mounts):
        raise _unverified()
    foreign = [source for cid in set(mounts) - ours for source in mounts[cid]]
    if (preparing or _present(home / "whatsapp")) and _reaches_session(home, *foreign):
        raise _conflict("Another container mounts the WhatsApp session directory.")
    if any(_reaches_inside(home, target, *foreign) for target in going):
        raise _conflict("Another container mounts a part of the WhatsApp runtime that would be deleted.")
    for entry in entries:
        entry["Sources"] = mounts[entry["ID"]]
    return entries


def _mounts():
    """The mount sources of every container of the daemon, running or not, by full id."""
    for _ in range(5):
        code, out, _ = _docker(["docker", "ps", "--all", "--no-trunc", "--format", "{{.ID}}"], 30)
        ids = out.split()
        if code != 0 or not all(HEX64.fullmatch(cid) for cid in ids) or len(set(ids)) != len(ids):
            raise _unverified()
        # A listing counts only when the daemon itself knows as many containers. One may have come or gone meanwhile.
        code, out, _ = _docker(["docker", "info", "--format", "{{.Containers}}"], 20)
        if code != 0 or not re.fullmatch(r"[0-9]+", out.strip()):
            raise _unverified()
        if int(out) != len(ids):
            continue
        if not ids:
            return {}
        code, out, _ = _docker(["docker", "inspect", "--format", '{"id":{{json .Id}},"mounts":{{json .Mounts}}}', *ids],
                               30)
        entries = _inventory(code, out, ("id",))  # A failed inspection is refused here.
        found = {e["id"]: e.get("mounts") for e in entries}
        if len(entries) != len(ids) or set(found) != set(ids) or not all(
                # A tmpfs has no source. A bind mount without one would hide from the check of the session.
                isinstance(m, list) and all(
                    isinstance(x, dict) and isinstance(x.get("Source"), str)
                    and (x["Source"].startswith("/") or x.get("Type") in SOURCELESS_MOUNTS) for x in m)
                for m in found.values()):
            raise _unverified()
        return {cid: [m["Source"] for m in value] for cid, value in found.items()}
    raise _unverified()


def _reaches_session(home, *sources):
    """The session itself, something in it, or a directory above it up to the installation. A wider mount, as a host
    monitor has of `/`, does not show a use of this session."""
    root = home / "whatsapp"
    return _reaches(sources, root / "session", (root, home))


def _reaches_inside(home, target, *sources):
    """The same for a file or directory below <home>/whatsapp, with its parents inside that one."""
    root = home / "whatsapp"
    return _reaches(sources, target, tuple(p for p in target.parents if p == root or root in p.parents))


def _entries_below(directory):
    """Every entry below a directory, at any depth. Not the links: a mount of one shows what it points to."""
    if not _present(directory) or directory.is_symlink() or not directory.is_dir():
        return
    for entry in directory.iterdir():
        if not entry.is_symlink():
            yield entry
            yield from _entries_below(entry)


def _reaches(sources, target, above):
    """Whether a mount source is `target`, something in it, or one of `above`.

    A bind mount shows the session under a path of its own, so entries are compared by device and inode as well. A
    source that this account cannot look up, as the volumes of other users, is judged by its path. A path of our own
    that cannot be looked up is a conflict: it could hide such a mount."""
    paths = [Path(os.path.realpath(source)) for source in sources if source.startswith("/")]
    if not paths:
        return False
    target = Path(os.path.realpath(target))
    above = tuple(Path(os.path.realpath(p)) for p in above)
    if any(path == target or target in path.parents or path in above for path in paths):
        return True
    # What lies in the target counts too: each entry can be mounted alone.
    with _reading():
        itself, *others = (_file_identity(p, FileNotFoundError) for p in (target, *above, *_entries_below(target)))
    wanted = set(others) - {None}
    return any(_file_identity(path, OSError) in wanted or (
        itself is not None and any(_file_identity(p, OSError) == itself for p in (path, *path.parents)))
        for path in paths)


def _file_identity(path, absent):
    """Device and inode, or None for the lookup failures in `absent`."""
    try:
        info = os.stat(path)
    except absent:
        return None
    return info.st_dev, info.st_ino


def _live(entries):
    """Whether a bridge runs, which rewrites its session files all the time. Any other state proves no such writer."""
    return any(e["State"] == "running" for e in entries)


def _identity(root, receipt, entries, live):
    """What a confirmation covers: the receipt, the containers, every entry of the runtime directory by inode, and the
    pairing in the session. Only a `live` bridge rewrites its other session files, so without one they count as well."""
    found = []

    def walk(path):
        info = path.lstat()
        found.append((str(path), info.st_dev, info.st_ino))
        if not stat.S_ISDIR(info.st_mode):
            return
        if path == root / "session":
            attempt = path / ATTEMPT_FILE
            found.append(("pairing", _present(path / "creds.json"),
                          hashlib.sha256(attempt.read_bytes()).hexdigest() if _present(attempt) else None))
            if not live:
                # A restore can rewrite a file in place and keep its size and time, so the content counts.
                for entry in path.iterdir():
                    i = entry.lstat()
                    found.append(("session", entry.name, i.st_dev, i.st_ino, i.st_size, i.st_mtime_ns,
                                  hashlib.sha256(entry.read_bytes()).hexdigest()))
            return
        for entry in path.iterdir():
            walk(entry)
    try:
        if _present(root):
            walk(root)
    except OSError as exc:
        raise _conflict("The WhatsApp runtime directory changed while it was read.") from exc
    return receipt, sorted(e["ID"] for e in entries), sorted(found, key=repr)


def _container_image(entries):
    """The image the one runtime container was created from, or None without exactly one container."""
    if len(entries) != 1:
        return None
    code, out, _ = _docker(["docker", "inspect", "--format", "{{.Image}}", entries[0]["ID"]], 20)
    if code != 0 or not install.DIGEST_RE.fullmatch(out.strip()):
        raise _unverified()
    return out.strip()


def _mounted_bundles(home, entries, receipt):
    """The bundles that the runtime's container uses, whatever the receipt calls current."""
    mounted = set()
    for entry in entries:
        code, out, _ = _docker(["docker", "inspect", "--format", "{{json .Mounts}}", entry["ID"]], 20)
        sources = [m["Source"] for m in _inventory(code, out, ("Destination", "Source"), "Destination")
                   if m["Destination"] == "/bridge"]
        if not all(source.startswith("/") for source in sources):
            raise _unverified()
        names = [name for name in receipt["bundles"] if sources == [str(home / "whatsapp" / "runtime" / name)]]
        if not names:
            raise _conflict("The WhatsApp runtime container uses an unknown bridge bundle.")
        mounted.add(names[0])
    return mounted


def _container_current(entries, image_id):
    return compose.service_running(entries) and _container_image(entries) == image_id


def _file_id(path):
    info = path.lstat()
    return f"{info.st_dev}-{info.st_ino}-" + hashlib.sha256(path.read_bytes()).hexdigest()


def render_compose(repo_root, home, manifest, bundle_id, tree, image_id):
    try:
        text = _template(repo_root).read_text(encoding="utf-8")
    except OSError as exc:
        raise operational_error("config_invalid", "The runtime template is unavailable.", "plan") from exc
    values = {
        "IMAGE": image_id, "USER": f"{manifest.uid}:{manifest.gid}", "BUNDLE_ID": bundle_id,
        "TREE_ID": tree,
        "BUNDLE": str(home / "whatsapp" / "runtime" / bundle_id), "SESSION": str(home / "whatsapp" / "session"),
        "TOKEN": str(home / "data" / "standalone" / CREDENTIALS[0]),
        # A replaced credential changes this label, so Compose recreates the container that still holds the old file.
        "TOKEN_ID": _file_id(home / "data" / "standalone" / CREDENTIALS[0]),
        # A container keeps the directory it was started with, also after another one takes its path.
        "SESSION_ID": str((home / "whatsapp" / "session").lstat().st_ino),
        "BUNDLE_DIR_ID": str((home / "whatsapp" / "runtime" / bundle_id).lstat().st_ino),
        "NETWORK": manifest.project + "_default",
    }
    # JSON strings are YAML strings; `$$` keeps Compose from interpolating a path.
    return re.sub(r"'@([A-Z_]+)@'(?=\n)", lambda m: json.dumps(values[m.group(1)]).replace("$", "$$"), text)


def _guard_record(path, limit):
    """The text of a record that can forbid a preparation, or None without one. A record that cannot be looked up or
    read proves nothing, so it is a conflict and not what a readable one would say. So is a damaged one."""
    if not _present(path):
        return None
    try:
        text = install.read_owned_text(path, limit)
    except (CommandError, OSError, UnicodeDecodeError) as exc:
        raise _conflict("A record of the Hermes attachment or of an update could not be read.",
                        "Check the file system and the owner-only permissions, then repeat the command.") from exc
    try:
        _record(text)
    except ValueError as exc:
        raise _damaged() from exc  # A truncated record says nothing about what it recorded.
    return text


def _hermes_route(home, report):
    """Fail closed: only an absent or exactly disconnected receipt proves there is no attachment."""
    private = home / "data" / "standalone"
    # Each limit is the one of the record's own reader.
    record, host = _guard_record(private / "hermes.json", 4096), _guard_record(private / "attach-host.json", 8192)
    if report["state"].get("hermes") == "connected" or report.get("hermesRoute"):
        return True
    if record is None:
        return host is not None
    return _record(record) != {"schemaVersion": 1, "state": "disconnected"}


def _credentials(home):
    """Prove that the core's credentials are private, whole and separate. Returns what identifies these files."""
    paths = [home / "data" / "standalone" / name for name in CREDENTIALS]
    try:
        for path in paths:
            _owned(path, "file", 0o600)
        usable = True
    except (CommandError, OSError):
        usable = False
    if not usable:
        # A missing bind source would otherwise be created by Docker as a root-owned directory.
        raise conflict_error("standalone_required", "The core's private credentials are missing or not private.",
                             recovery="Run aira doctor and check the installed release.")
    try:
        tokens, identity = [path.read_bytes() for path in paths], [_file_id(path) for path in paths]
    except OSError as exc:
        raise conflict_error("standalone_required", "The core's private credentials could not be compared.",
                             recovery="Run aira doctor.") from exc
    if not all(TOKEN.fullmatch(t) for t in tokens) or len(set(tokens)) != len(tokens):
        raise conflict_error("standalone_required", "The core's private credentials are damaged or not separate.",
                             recovery="Restore the private state from a backup.")
    return identity


def _own_core(home, manifest):
    """Whether the core's project runs exactly this installation's file, or None when it is not listed. A copied
    installation reaches the original core with its own name and credentials. Only the file proves whose it is, so ask
    before any authenticated probe."""
    files = {p["Name"]: p["ConfigFiles"] for p in _projects()}.get(manifest.project)
    return None if files is None else files == str(home / "compose.yml")


def _foreign_core(home, manifest):
    try:
        message, recovery = install.unproven_home(home, manifest.project)
    except compose.RunError:
        return _unverified()
    return conflict_error("standalone_required", message, recovery=recovery)


def plan(args, home, manifest):
    """Every refusal of the contract's table, with no write."""
    required = conflict_error("standalone_required", "A healthy standalone installation is required.",
                              recovery="Run aira setup, then aira doctor.")
    if not manifest or manifest.mode != "standalone" or manifest.stage != "installed":
        raise required
    install.check_native_platform()
    own = _own_core(home, manifest)
    if own is None:
        raise required
    if not own:
        raise _foreign_core(home, manifest)
    report = install.observe(home, manifest, strict=True)
    if report.get("dockerUnverified"):
        raise _unverified()
    if report["state"]["service"] != "running" or report["state"]["installation"] != "installed":
        raise required
    if report["imageId"] is None:
        # The runtime must use the image that the core runs, which is not known here.
        raise _unverified()
    if _guard_record(home / "update.json", 8192) is not None:
        raise conflict_error("repair_required", "An unfinished update needs recovery.", recovery="Run aira update.")
    if manifest.uid != os.geteuid() or manifest.gid != os.getegid():
        raise conflict_error("path_unwritable", "The install belongs to another user.",
                             recovery="Use the installation owner.")
    code, label, _ = _docker(["docker", "image", "inspect", "--format", '{{index .Config.Labels "%s"}}' % IMAGE_LABEL,
                              manifest.imageId], 10)
    if code != 0 or len(label.strip().splitlines()) > 1:
        raise _unverified()
    if label.strip() != "1":
        raise prereq_error("image_unsupported", "The installed image has no managed WhatsApp runtime.",
                           "Run aira update to a release that includes it.")
    if shutil.disk_usage(home).free < MIN_FREE_BYTES:
        raise prereq_error("disk_space", "At least 1 GiB of free space is needed at the installation.",
                           "Free disk space and retry.")
    # A damaged directory or receipt is a conflict under any report, so look before a route refuses.
    scan(home, manifest)
    if _hermes_route(home, report):
        raise conflict_error("hermes_route_active", "An attached Hermes route exists.",
                             recovery="Disconnect the Hermes profile first. One installation uses one of the two.")
    credentials = _credentials(home)
    if any(c in str(home) for c in ',"\r\n'):
        raise conflict_error("path_unwritable", "The install path cannot be mounted safely.")
    bundle = load_bundle(manifest.imageId)
    # Listed before the check, so nothing can slip in between: publication compares with both.
    found, bundle_dirs = _entries(home / "whatsapp"), _entries(home / "whatsapp" / "runtime")
    receipt = scan(home, manifest)
    entries = containers(home, manifest, receipt, preparing=True)
    root = home / "whatsapp"
    published = root / "runtime" / bundle["id"]
    # A directory exists only under a receipt that names it; scan() has refused any other.
    present = _present(published)
    if present and (receipt is None or bundle["id"] not in receipt["bundles"]):
        # Another command has published it since scan().
        raise _conflict("The WhatsApp runtime changed while it was checked. Repeat the command.")
    tree = receipt["bundles"][bundle["id"]] if present else None
    if present and not (_verified(published, bundle) and tree_id(published) == tree):
        raise operational_error("artifact_invalid", "The published bridge bundle differs from the registry.", "verify",
                                "Run aira whatsapp remove --apply, then prepare again.")
    _mounted_bundles(home, entries, receipt)  # A container with a bundle that is not ours stops it before any write.
    daemon, bundles = daemon_id(), receipt["bundles"] if receipt else {}
    unchanged = bool(
        present and receipt == _receipt(manifest, bundle, daemon, bundles, "installed")
        and _present(root / "session")
        and _present(root / "compose.yml")
        and (root / "compose.yml").read_text(encoding="utf-8")
        == render_compose(args.repo_root, home, manifest, bundle["id"], tree, manifest.imageId)
        and _container_current(entries, manifest.imageId))
    return {"report": report, "bundle": bundle, "treeId": tree, "bundles": bundles, "daemonId": daemon,
            "credentials": credentials, "containers": {e["ID"] for e in entries},
            "session": None if _live(entries) else _session(root),
            # Private: a confirmation covers it, and nothing prints it.
            "identity": (_identity(root, receipt, entries, _live(entries)), credentials),
            "repoRoot": args.repo_root, "unchanged": unchanged, "receipt": receipt, "entries": found,
            "published": bundle_dirs}


def _entries(root):
    """The entries of the runtime directory by name and inode."""
    with _reading():
        found = [(p.name, p.lstat()) for p in root.iterdir()] if _present(root) else []
    return {name: (info.st_dev, info.st_ino) for name, info in found}


def _receipt(manifest, bundle, daemon, bundles, stage):
    return {"schemaVersion": 1, "installId": manifest.installId, "daemonId": daemon, "bundleId": bundle["id"],
            "imageId": manifest.imageId, "bundles": bundles, "stage": stage}


def _detail(home, manifest, planned, applied):
    bundle = planned["bundle"]
    return {
        "applied": applied, "changes": not planned["unchanged"], "imageId": manifest.imageId,
        "bundleId": bundle["id"], "revision": bundle["revision"], "files": sorted(bundle["files"]),
        "download": "none" if planned["treeId"] else
        "bridge files (under 1 MiB each) from GitHub, then the npm packages pinned by package-lock.json",
        "diskRequiredBytes": MIN_FREE_BYTES, "directory": str(home / "whatsapp"),
        "project": project_name(manifest), "network": manifest.project + "_default",
    }


def plan_rows(detail):
    """The plan as the owner reads it."""
    return [
        ("Directory", detail["directory"]), ("Image", detail["imageId"][:19]), ("Bundle", detail["bundleId"][:12]),
        ("Revision", detail["revision"]), ("Files", ", ".join(detail["files"])), ("Download", detail["download"]),
        ("Disk", f"at least {detail['diskRequiredBytes'] // 1024 ** 3} GiB free"), ("Project", detail["project"]),
        ("Network", detail["network"]),
    ]


def _fetch(bundle, staging):
    base = f"https://{SOURCE_HOST}/{SOURCE_REPOSITORY}/{bundle['revision']}/{bundle['source']}/"
    for name, digest in sorted(bundle["files"].items()):
        try:
            data = download(base + name)
        except ValueError as exc:
            raise operational_error("artifact_invalid", "A bridge download was refused.", "download") from exc
        except (OSError, http.client.HTTPException, urllib.error.URLError) as exc:
            raise operational_error("artifact_unavailable", "A bridge file could not be downloaded.", "download",
                                    "Check network access, then repeat.", retryable=True) from exc
        if len(data) > MAX_FILE_BYTES or hashlib.sha256(data).hexdigest() != digest:
            raise operational_error("artifact_invalid", "A bridge file fails its hash.", "download")
        fd = os.open(staging / name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)


def _install_packages(manifest, staging):
    name = "aira-whatsapp-stage-" + uuid.uuid4().hex[:16]
    argv = [
        "docker", "run", "--rm", "--name", name, "--pull", "never", "--user", f"{manifest.uid}:{manifest.gid}",
        "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
        "--memory", PACKAGE_MEMORY, "--env", "HOME=/tmp", "--env", "npm_config_cache=/tmp/npm",
        "--mount", f"type=bind,source={staging},target=/bundle", "--workdir", "/bundle", "--entrypoint", "npm",
        manifest.imageId, "ci", "--ignore-scripts", "--omit=dev",
    ]
    finished = False
    try:
        code, out, stderr = _docker(argv, PACKAGE_TIMEOUT_S)
        finished = True
    finally:
        if not finished:
            _discard_container(name)
    if code in NOT_RUN:
        raise operational_error("docker_unreachable", "Docker could not run the package container.", "packages",
                                "Run aira doctor, then retry.", retryable=True)
    if code != 0:
        if "EINTEGRITY" in out + stderr:
            raise operational_error("artifact_invalid", "A package fails its integrity value.", "packages")
        raise operational_error("package_install_failed", "The bridge packages could not be installed.", "packages",
                                "Check registry access and disk space, then repeat.", retryable=True)


def _fsync_tree(root):
    def failed(exc):
        # A directory that cannot be listed was not written through.
        raise exc

    for directory, _, files in os.walk(root, onerror=failed):
        for name in files:
            path = os.path.join(directory, name)
            if not os.path.islink(path):
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
        install.fsync_dir(directory)


def _publish(manifest, bundle, root, announce, retract, session):
    """`announce` stores the receipt that names the bundle, before the bundle appears. `retract` takes it back."""
    runtime = root / "runtime"
    published = runtime / bundle["id"]
    install.ensure_private_dir(root)
    # What this preparation makes, by the identity it has when made.
    made = {}
    with contextlib.suppress(FileExistsError):
        runtime.mkdir(mode=0o700)
        made["runtime"] = _inode(runtime)
    install.ensure_private_dir(runtime)
    staging = Path(tempfile.mkdtemp(prefix=_stage_prefix(manifest), dir=root))
    own = made[staging.name] = _inode(staging)
    try:
        progress("Downloading the pinned bridge files.")
        _fetch(bundle, staging)
        progress("Installing the locked packages.")
        # The container writes into whatever is at this path.
        if _inode(staging) != own:
            raise _conflict("The staging directory was replaced. Nothing was installed.",
                            "Check its content, then repeat the command.")
        _install_packages(manifest, staging)
        if not _verified(staging, bundle):
            raise operational_error("artifact_invalid", "The staged bundle differs from the registry.", "verify")
        _check_tree(staging, links_below=staging / "node_modules")
        tree = tree_id(staging)
        _fsync_tree(staging)
        try:
            proved = announce(tree, made)
            # Storing the receipt takes time, and the bundle goes only into the directory that was compared.
            if (_inode(runtime), _inode(staging)) != (proved, own):
                raise _conflict("The WhatsApp runtime directory changed during the publication.",
                                "Check its content, then repeat the command.")
            staging.rename(published)
            install.fsync_dir(runtime)
            install.fsync_dir(root)
        except OSError:
            # The bundle goes before the receipt that names it. When that fails, this receipt stays: it names every
            # bundle, so a repeat completes the preparation. Without a bundle the earlier receipt is the true one. The
            # new one can be in place even when storing it failed: the directory is written through only afterwards.
            if _inode(published) == own:
                published.rename(staging)
                install.fsync_dir(runtime)
            # Something else at that path: the new receipt, which names it, stays.
            if not _present(published):
                retract()
            raise
        return tree, own
    except BaseException:
        # A clean-up that cannot be proven leaves the files, and the first failure is the one to report.
        if os.path.lexists(staging):
            with contextlib.suppress(Exception):
                _delete(root.parent, manifest, staging, lambda: _inode(staging) == own, session=session)
        raise


def _prune(manifest, root, bundles, keep, found, session):
    """Delete published bundles that are no longer needed, each only while it is the directory in `found` and no
    container mounts it. One that the runtime mounts stays; one that another container mounts is a refusal. Returns
    those the receipt still names."""
    keep = set(keep)
    # All of them are checked for a foreign mount before the first one goes.
    candidates = tuple(root / "runtime" / old for old in set(bundles) - keep)
    for old in set(bundles) - keep:
        path = root / "runtime" / old
        if _present(path):
            # Asked here: the plan's answer is as old as the staging, and each deletion takes time too.
            entries = _final(root.parent, manifest, session, going=candidates)
            if _reaches_inside(root.parent, path, *(source for e in entries for source in e.get("Sources", ()))):
                keep.add(old)
                continue
            proved = found.get(old)
            # It takes the place of an empty staging directory first, so an interruption never leaves half a bundle.
            aside = Path(tempfile.mkdtemp(prefix=_stage_prefix(manifest), dir=root))
            if proved is None or _inode(path) != proved:
                raise _conflict("A bridge bundle was replaced during the preparation. It was not deleted.",
                                "Check its content, then repeat the command.")
            path.rename(aside)
            # Gone from the disk before a receipt stops naming it.
            install.fsync_dir(root / "runtime")
            _delete(root.parent, manifest, aside, lambda: _inode(aside) == proved, session=session, origin=candidates)
    return {k: v for k, v in bundles.items() if k in keep}


def _still_alone(home, manifest, session):
    """Staging takes minutes. When the runtime is replaced or started, the directory must still be ours, without a
    mount, and nothing else may reach the session. Returns the runtime's containers."""
    return _final(home, manifest, session, preparing=True)


def apply(home, manifest, planned):
    """Carry out a plan made under the deployment lock."""
    if planned["unchanged"]:
        return
    root, bundle = home / "whatsapp", planned["bundle"]
    # What the session must still hold, or None while the bridge that the plan saw may write it.
    session = planned["session"]
    if _present(root):
        stages = tuple(entry for entry in root.iterdir() if entry.name.startswith(_stage_prefix(manifest)))
        for entry in stages:
            proved = planned["entries"].get(entry.name)
            _delete(home, manifest, entry, lambda: proved is not None and _inode(entry) == proved, session=session,
                    origin=stages)

    bundles = planned["bundles"]
    stored = root / "runtime.json"
    earlier = stored.read_text(encoding="utf-8") if _present(stored) else None

    # The stored receipt as this preparation knows it: the planned one, then each one that it wrote.
    known = planned["entries"].get("runtime.json")
    found = dict(planned["published"])
    # The entries of the runtime directory that the start may see, by identity.
    expected = {name: entry for name, entry in planned["entries"].items()
                if not name.startswith(_stage_prefix(manifest))}

    def unreplaced(*_):
        if _inode(stored) != known:
            raise _conflict("The WhatsApp host receipt was replaced during the preparation.",
                            "Check its content, then repeat the command.")

    def store(text, proof):
        nonlocal known
        staged = None

        def check(path):
            nonlocal staged
            proof(path)
            staged = _inode(path)
        try:
            install.atomic_write_text(stored, text, before_replace=check)
        finally:
            # Ours only when the rename happened, also if writing the directory through then failed. A write that
            # failed before it adopts nothing.
            if staged is not None and _inode(stored) == staged:
                known = staged

    def retract():
        if earlier is None:
            unreplaced()
            # Without its receipt, a session that a restore has put here would be nobody's.
            if _present(root / "session"):
                raise _conflict("A session appeared during the preparation. The receipt stays.",
                                "Check its content, then repeat the command.")
            _final(home, manifest, session, going=(stored,))
            unreplaced()
            stored.unlink(missing_ok=True)
            install.fsync_dir(root)
        else:
            store(earlier, unreplaced)

    def write_receipt(tree, stage, proof=unreplaced):
        value = _receipt(manifest, bundle, planned["daemonId"], {**bundles, bundle["id"]: tree}, stage)
        store(json.dumps(value, sort_keys=True) + "\n", proof)

    def announce(tree, made):
        """Stores the new receipt. Returns the identity of the runtime/ that was compared."""
        compared = {**planned["entries"], **made}

        def proof(staged):
            # The new receipt replaces what proves the directory ours, so prove it against the planned one first.
            unchanged = scan(home, manifest) == planned["receipt"]
            if not unchanged or any(compared.get(name) != entry
                                    for name, entry in _entries(root).items() if name != staged.name):
                raise _conflict("The WhatsApp runtime directory changed during the preparation. Nothing was published.",
                                "Check its content, then repeat the command.")
        if len({**bundles, bundle["id"]: tree}) > MAX_BUNDLES:
            raise _conflict("The WhatsApp runtime holds too many bundles of interrupted preparations.",
                            "Run aira whatsapp remove --apply, then prepare again.")
        write_receipt(tree, "prepared", proof)
        return compared.get("runtime")

    # The receipt comes before anything it names, so any interruption from here reads as `prepared` and ours.
    tree = planned["treeId"]
    if tree:
        # An earlier publication may have failed exactly at writing this directory through.
        install.fsync_dir(root / "runtime")
        try:
            announce(tree, {})
        except OSError:
            retract()
            raise
    else:
        tree, found[bundle["id"]] = _publish(manifest, bundle, root, announce, retract, session)
    # The new bundle is in place under its receipt. Only now anything of the earlier runtime goes.
    expected.setdefault("runtime", _inode(root / "runtime"))
    entries = _still_alone(home, manifest, session)
    if len(entries) > 1:
        # Compose was stopped while it replaced the container: the old and the new one both exist.
        _take_down(home, manifest, planned["containers"])
    if session is None and (len(entries) > 1 or not _live(entries)):
        session = _session(root)  # Nothing writes any more: from here the content is held.
    # Earlier failed preparations leave no pile: only the bundle that the container mounts and the new one stay.
    bundles = _prune(manifest, root, bundles, {bundle["id"]}, found, session)
    write_receipt(tree, "prepared")
    with contextlib.suppress(FileExistsError):
        (root / "session").mkdir(mode=0o700)
        expected["session"] = _inode(root / "session")
        if session == []:
            session = [("pairing", False, None)]  # The new, empty one.
    install.ensure_private_dir(root / "session")
    rendered = render_compose(planned["repoRoot"], home, manifest, bundle["id"], tree, manifest.imageId)
    install.atomic_write_text(root / "compose.yml", rendered, before_replace=unreplaced)
    expected["compose.yml"] = _inode(root / "compose.yml")
    # Before the last looks, because writing can block.
    progress("Starting the WhatsApp runtime.")
    _still_alone(home, manifest, session)
    # A restore may have replaced a credential meanwhile. This is the last look: only the start follows.
    if _credentials(home) != planned["credentials"]:
        raise _conflict("A private credential of the core changed during the preparation. Nothing was started.",
                        "Run aira doctor, then repeat aira whatsapp prepare --apply.")
    # The same for the file that `up` reads, and for the directories that it names by inode.
    unreplaced()
    again = render_compose(planned["repoRoot"], home, manifest, bundle["id"], tree, manifest.imageId)
    with _reading():
        written = (root / "compose.yml").read_text(encoding="utf-8")
    if not rendered == again == written or _entries(root) != {**expected, "runtime.json": known}:
        raise _conflict("The WhatsApp runtime directory changed before the start. Nothing was started.",
                        "Check its content, then repeat the command.")
    code, _, _ = _compose(home, project_name(manifest), ["up", "-d", "--pull", "never"])
    if code != 0 or not _container_current(containers(home, manifest, read_receipt(home, manifest)), manifest.imageId):
        raise operational_error("service_start_failed", "The WhatsApp runtime did not start.", "start",
                                "Run aira doctor, then repeat aira whatsapp prepare --apply.", retryable=True)
    bundles = _prune(manifest, root, bundles, {bundle["id"]}, found, None)  # The new bridge writes its session.
    write_receipt(tree, "installed")


def _take_down(home, manifest, proved):
    """Removes only containers in `proved`: the ids that were approved, or proved under the lock."""
    ids = [e["ID"] for e in _final(home, manifest, None)]
    if not set(ids) <= proved:
        raise _conflict("Another container of the WhatsApp runtime appeared. Nothing was removed.",
                        "Repeat the command.")
    if _present(home / "whatsapp" / "compose.yml"):
        code, _, _ = _compose(home, project_name(manifest), ["down"])
    else:
        # The project has no network or volume of its own, so its containers are all of it.
        code = _docker(["docker", "rm", "--force", *ids])[0] if ids else 0
    if code != 0 or containers(home, manifest, read_receipt(home, manifest)):
        raise operational_error("service_stop_failed", "The WhatsApp runtime could not be removed.", "remove",
                                "Run aira doctor, then repeat.", retryable=True)


def _below(top, item):
    """Whether an item of an identity is `top` or belongs to it."""
    if item[0] in ("pairing", "session"):
        return top.name == "session"
    return item[0] == str(top) or top in Path(item[0]).parents


def remove(home, manifest, entries, verified, approved=None):
    """`verified` is what `_entries` found before the check under the lock; nothing else is deleted. `approved` is what
    an attended owner confirmed, as `_identity` gives it."""
    root = home / "whatsapp"
    if entries:
        _take_down(home, manifest, {e["ID"] for e in entries})
    if not _present(root):
        return
    # The bridge could still write until it had stopped.
    receipt = scan(home, manifest)
    # Nothing writes any more. This one reading is compared with the approval and with everything afterwards.
    settled = _identity(root, receipt, [], False)[2]
    # A bridge that was running may have rewritten its session files, and nothing else is left out.
    if approved and [item for item in settled if not (_live(entries) and item[0] == "session")] != approved[2]:
        raise _conflict("The WhatsApp session changed while the runtime stopped. Nothing was deleted.",
                        "Run aira whatsapp prepare --apply to start it again, or repeat the removal.")
    def unchanged():
        """What is left, all of it verified."""
        left = _entries(root)
        if any(verified.get(name) != found for name, found in left.items()):
            raise _conflict("The WhatsApp runtime directory changed during the removal. Nothing more was deleted.",
                            "Check its content, then repeat the command.")
        return left

    gone = []
    # No other container may mount anything that goes, and that shows before the first of it does.
    targets = tuple(root / name for name in verified)

    def proved():
        """All that is left is as it was settled."""
        left = [item for item in settled if not any(_below(root / name, item) for name in gone)]
        return _identity(root, receipt, [], False)[2] == left

    # The receipt goes last, so an interrupted removal stays provably ours.
    for name in sorted(verified, key=lambda n: (n == "runtime.json", n != "session")):
        if name in unchanged():
            entry = root / name
            # From the one settled reading, never from a new one.
            session = [] if "session" in gone else _content(settled)
            if entry.is_dir() and not entry.is_symlink():
                _delete(home, manifest, entry, proved, stopped=True, session=session, origin=targets)
            else:
                _last_look(home, manifest, proved, stopped=True, session=session, going=targets)
                entry.unlink()
            gone.append(name)
    unchanged()
    root.rmdir()
    install.fsync_dir(home)


def core_state(home, manifest, report):
    """Allow-listed fields only; the answer also holds the linked account."""
    unavailable = {"state": "unavailable", "reason": None, "online": None}
    dashboard = report.get("dashboard")
    if report.get("mode") != "standalone" or report["state"]["service"] != "running" or not dashboard:
        return unavailable
    token = install.read_owner_token(home / "data" / "standalone" / "owner.token")
    # The observation took time: ask again right before the credential goes.
    try:
        ours = install.same_core(home, manifest, report["project"], report["containerId"], report["bindings"])
    except compose.RunError as exc:
        raise _unverified() from exc
    if not ours:
        return unavailable
    status, body, _ = compose.http_get_json(
        f"http://127.0.0.1:{dashboard['sitePort']}/owner-api/core/whatsapp", 5, {"X-TolongAI-Token": token})
    if status != 200 or not isinstance(body, dict) or body.get("state") not in CORE_STATES:
        return unavailable
    online = body.get("online")
    return {"state": body["state"], "reason": body.get("reason") if body.get("reason") in CORE_REASONS else None,
            "online": online if type(online) is bool else None}


def _refuse_leftovers(root):
    """Files of a runtime without its receipt are never reported as absence."""
    with _reading():
        leftovers = _present(root) and any(e.name != "runtime" for e in root.iterdir())
    if leftovers:
        raise _conflict("An interrupted preparation of the WhatsApp runtime left files.",
                        "Repeat aira whatsapp prepare --apply, or run aira whatsapp remove --apply.")


def to_move(home, manifest):
    """Whether an update has a runtime to move. One that lost its receipt is a conflict, as in `status`."""
    if receipt_present(home):
        return True
    containers(home, manifest, scan(home, manifest))
    _refuse_leftovers(home / "whatsapp")
    return False


def _status(home, manifest):
    container, image = "absent", None
    # First: a copy is told so, whatever its runtime directory holds. Without a listed project there is no core to ask.
    if _own_core(home, manifest) is False:
        raise _foreign_core(home, manifest)
    # Also without a receipt: leftovers of a runtime are never reported as absence.
    receipt = scan(home, manifest)
    entries = containers(home, manifest, receipt)
    if entries:
        container = "running" if compose.service_running(entries) else "stopped"
        # A replacement that stopped half way leaves two; the one that runs is the runtime.
        running = [e for e in entries if e["State"] == "running"]
        image = _container_image(running if len(running) == 1 else entries)
    if receipt is None:
        _refuse_leftovers(home / "whatsapp")
    report = install.observe(home, manifest, strict=True)
    if report.get("dockerUnverified"):
        raise _unverified()
    core_image = report.get("imageId")
    return report, {
        "stage": receipt["stage"] if receipt else "absent", "container": container,
        "bundleId": receipt["bundleId"] if receipt else None, "imageId": image,
        # Against the image that the core runs: an interrupted update can leave another one in the manifest.
        "imageCurrent": image == core_image if image and core_image else None,
        "core": core_state(home, manifest, report),
    }


def _confirm(args, question, detail, verb, rows):
    if args.yes:
        return
    if prompt.styled():
        prompt.show_plan(rows)
        if prompt.confirm(question, verb):
            return
        raise conflict_error("whatsapp_declined", "No change was made.")
    sys.stderr.write(json.dumps(detail, indent=2, sort_keys=True) + f"\n{question} [y/N] ")
    sys.stderr.flush()
    if sys.stdin.readline().strip().lower() not in ("yes", "y"):
        raise conflict_error("whatsapp_declined", "No change was made.")


def _still_approved(args, shown, detail):
    """The lock may have been waited for. An attended owner approved only what was shown."""
    if not args.yes and shown != detail:
        raise _conflict("The WhatsApp runtime changed while the command waited. Repeat it to review the new plan.")


def apply_reviewed(args, home, detail, shown, asked=True):
    """Prepare under the lock, after the owner saw `detail` and `shown`, its identity. `asked` is False when nothing had
    to change, so nothing was confirmed. Returns plan and detail."""
    with install.DeployLock(home):
        manifest = install.read_manifest(home)
        planned = plan(args, home, manifest)
        # What was shown can also have been finished by another command meanwhile.
        if asked or not planned["unchanged"]:
            _still_approved(args, (detail, shown), (_detail(home, manifest, planned, False), planned["identity"]))
        detail = _detail(home, manifest, planned, True)
        apply(home, manifest, planned)
    return planned, detail


def _require_standalone(manifest):
    if not manifest or manifest.mode != "standalone":
        raise conflict_error("standalone_required", "This is not a standalone installation.")


def _run(args, home, manifest):
    action = args.whatsapp_command
    # Before anything is observed: another kind of installation has other credentials and another ownership rule.
    _require_standalone(manifest)
    if action == "status":
        report, detail = _status(home, manifest)
        return report, detail
    if action == "prepare":
        planned = plan(args, home, manifest)
        detail, shown = _detail(home, manifest, planned, False), planned["identity"]
        if args.apply:
            asked = not planned["unchanged"]
            if asked:
                _confirm(args, "Prepare and start the WhatsApp runtime?", detail, "Prepare", plan_rows(detail))
            with prompt.task("Preparing the WhatsApp runtime", "The WhatsApp runtime is running."):
                planned, detail = apply_reviewed(args, home, detail, shown, asked)
        return planned["report"], detail

    root = home / "whatsapp"

    def inventory():
        # Another daemon would show no container, and the files of a running one would go.
        install.check_native_platform()
        if _own_core(home, manifest) is False:
            raise _foreign_core(home, manifest)
        # Listed before the check: removal deletes only these, and the check has seen each of them.
        verified = _entries(root)
        receipt = scan(home, manifest)
        entries = containers(home, manifest, receipt)
        # The same names can stand for a newer runtime. Approval covers exactly these containers and directories.
        return entries, verified, _identity(root, receipt, entries, _live(entries)), {
            "applied": False, "directory": str(root), "project": project_name(manifest) if entries else None,
            "paths": sorted(str(root / name) for name in verified),
        }

    entries, _, shown, detail = inventory()
    if args.apply and (entries or _present(root)):
        _confirm(args, "Remove the WhatsApp runtime and delete its session?", detail, "Remove", [
            ("Directory", detail["directory"]), ("Project", detail["project"] or "none"),
            ("Deletes", ", ".join(detail["paths"]) or "nothing")])
        with install.DeployLock(home):
            manifest = install.read_manifest(home)
            _require_standalone(manifest)  # It can have changed while the lock was waited for.
            entries, verified, found, detail = inventory()
            _still_approved(args, shown, found)
            remove(home, manifest, entries, verified, None if args.yes else found)
    detail["applied"] = bool(args.apply)
    return install.observe(home, manifest, strict=True), detail


def run_whatsapp(args, op):
    try:
        if getattr(args, "apply", False) and not args.yes and (
                args.non_interactive or args.json or not sys.stdin.isatty() or not sys.stdout.isatty()):
            raise args_error("Apply requires TTY confirmation or explicit --yes.")
        home, _ = install.resolve_home(args.home)
        manifest = install.read_manifest(home)
        if manifest is None and args.whatsapp_command == "status" and not install.looks_like_install(home):
            raise operational_error("not_installed", "No installation was selected.", "discover", "Run aira setup.")
        report, detail = _run(args, home, manifest)
    except CommandError as err:
        return error_envelope(COMMAND, op, err)
    result = ok_envelope(COMMAND, op, report["state"], report["checks"], report["warnings"], report["dashboard"])
    result["whatsapp"] = detail
    if not args.json and not prompt.styled():
        sys.stdout.write("whatsapp: " + json.dumps(detail, indent=2, sort_keys=True) + "\n")
    return result
