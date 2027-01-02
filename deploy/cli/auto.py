"""Automatic updates (docs/trd/deployment.md#host-updater), host stdlib only.

One user timer runs ``aira update run``: recover first, then find the next release, check it and run the installer
that its image carries. A standalone installation differs only as
docs/trd/deployment.md#standalone-automatic-updates lists. The state, every hold and its reason are in
``<install>/updater/auto.json``. Nothing is sent to anyone.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import os
import re
import shlex
import shutil
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path

from . import compose, install, launcher, notices, update
from .result import CommandError, conflict_error, error_envelope, ok_envelope, operational_error

COMMANDS = ("run", "status", "on", "off", "apply", "bootstrap", "remove")
IMAGE = "ghcr.io/tolonglabs/aira"
HOST_LABEL = "io.tolonglabs.aira.host"
STANDALONE_LABEL = "io.tolonglabs.aira.standalone-updater"
RELEASE_FILE = "/app/host/package.json"
# The state's own version: a launcher that knows only an older one refuses to act on it.
SCHEMA = 1
FIND = "dist/scripts/updater/find.js"
UNIT_PREFIX = "aira-update-"
VERIFIER_TAG = "aira-updater:verifier-"
# The only names that the updater deletes: a pin and a backup that its own installer recorded, and the registry
# reference of a pull of its own.
PIN_PREFIX = "aira-standalone-"
BACKUP_RE = re.compile(r"[0-9a-f]{32}")
# Holds of a standalone installation that a run clears once it passes the check that set them.
PASSING = ("docker_unreachable", "service_not_running", "unsafe_storage")
# How setup's two sentences about updates begin.
SENTENCE = "AIRA updates itself"
STAYS_MANUAL = "Updates stay manual"
# Written first into every tree: only a folder that names itself here is ever removed.
MARK = ".aira-tree"
# The reader takes 4 MiB: the state is cut down before it is written over this.
STATE_BYTES = 3 * 1024 * 1024
HELD_LINES, HELD_CHARS = 5, 500
CONTAINER = ("run", "--rm", "--pull", "never", "--read-only", "--tmpfs", "/tmp", "--cap-drop", "ALL")
INSTALLER_S = 45 * 60
DOCKER_WAIT_S = 120
FIND_S = 120
FOLLOW_S = 100 * 60
TRIES = 3
DELAY_S = 3600
VERSION_RE = re.compile(r"v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})")
DIGEST_RE = re.compile(r"sha256:[0-9a-f]{64}")
ENV_KEYS = ("PATH", "HOME", "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "XDG_CONFIG_HOME",
            "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY")


def _refuse(code, message, recovery=""):
    return conflict_error(code, message, stage="update", recovery=recovery)


def _standalone(home):
    manifest = install.read_manifest(home)
    return bool(manifest) and manifest.mode == "standalone"


def _env():
    """A short list of variables, with this user's own manager and no caller's session bus."""
    env = {key: os.environ[key] for key in ENV_KEYS if key in os.environ}
    env["XDG_RUNTIME_DIR"] = f"/run/user/{os.getuid()}"
    return env


def _docker(args, timeout_s=30):
    try:
        code, out, err = compose.run(["docker", *args], timeout_s=timeout_s, env=_env())
    except compose.RunError:
        return -1, ""
    if code == 1 and args[:2] == ["image", "inspect"] and not update._absent(err, args[-1]):
        code = -1  # 1 also means that the daemon did not answer: only a stated absence is one.
    return code, out.strip()


def _out(args, timeout_s=30):
    code, out = _docker(args, timeout_s)
    if code != 0:
        raise operational_error("docker_unreachable", "A Docker command failed.", "update", "Run aira doctor.", True)
    return out


def _systemctl(*args):
    try:
        code, out, _ = compose.run(["systemctl", "--user", *args], timeout_s=30, env=_env())
    except compose.RunError:
        return False, ""
    return code == 0, out.strip()


def _lingering():
    try:
        _, out, _ = compose.run(["loginctl", "show-user", str(os.getuid()), "--property=Linger"], timeout_s=10,
                                env=_env())
    except compose.RunError:
        return False
    return out.strip() == "Linger=yes"


# --- Files ----------------------------------------------------------------------------------------------------------

def folder(home):
    return home / "updater"


def _private(path):
    try:
        return json.loads(install.read_owned_text(path, 4 * 1024 * 1024))
    except FileNotFoundError:
        return None
    except ValueError:
        raise _refuse("config_invalid", f"{path.name} cannot be read.", "Inspect it before anything else.") from None


def _text(value):
    return json.dumps(value, indent=2, sort_keys=True) + "\n"


def _write(path, value):
    install.atomic_write_text(path, _text(value), mode=0o600)


def load(home):
    state = _private(folder(home) / "auto.json")
    schema = state.get("schemaVersion") if isinstance(state, dict) else None
    if state is not None and (type(schema) is not int or schema < SCHEMA):
        raise _refuse("state_damaged", "The updater state is damaged.", "Run aira update off, then inspect it.")
    if state is not None and schema > SCHEMA:
        current = folder(home) / "current" / "aira"
        raise _refuse("updater_newer", f"This aira is older than the updater. Run {current} instead.",
                      f"{shlex.quote(str(current))} update status --home {shlex.quote(str(home))}")
    return {"schemaVersion": SCHEMA, "installId": uuid.uuid4().hex, "verifier": None, "attempt": None, "finish": None,
            "tries": {}, "rejected": {}, "held": {}, "records": {}, "hold": None, "notBefore": None, "last": None,
            "lastCheck": None, "afterwards": None, "adopting": None, "made": [], "pulled": [],
            "cleanup": False, "recovery": False,
            **(state or {})}


def save(home, state):
    install.ensure_private_dir(folder(home))
    if len(_text(state)) > STATE_BYTES:
        state["records"] = {}
    if len(_text(state)) > STATE_BYTES:
        # Every held digest stays; only its text gets shorter, and goes when that is not enough.
        state["held"] = {digest: [lines[0][:80]] for digest, lines in state["held"].items()}
    if len(_text(state)) > STATE_BYTES:
        state["held"] = dict.fromkeys(state["held"], ["See the release notes."])
    if len(_text(state)) > STATE_BYTES:
        raise _refuse("state_too_large", "The updater state would grow too large to read.",
                      "Nothing was saved. Inspect updater/auto.json.")
    _write(folder(home) / "auto.json", state)


def _journal(home):
    return os.path.lexists(home / (update.JOURNAL_NAME if _standalone(home) else "deploy-journal.json"))


def _outcome(home):
    try:
        return _private(home / "deploy-outcome.json")
    except CommandError:
        return None


def _consume(home, request_id):
    """Remove this request, and no other, so that a crash cannot bring it back."""
    if not request_id or (_private(folder(home) / "request.json") or {}).get("id") != request_id:
        return
    (folder(home) / "request.json").unlink()
    install.fsync_dir(folder(home))


class _Lock(install.DeployLock):
    """Held for a whole run, and handed to the installer, so that no other run acts while it lives."""

    def __init__(self, home):
        super().__init__(home)
        install.ensure_private_dir(folder(home))
        self.path = folder(home) / "auto.lock"


def _current(home):
    link = folder(home) / "current"
    return Path(os.readlink(link)) if link.is_symlink() else None


def _own_link(home):
    """`updater/current` as this updater publishes it: a link into its own trees."""
    link = folder(home) / "current"
    return link.is_symlink() and Path(os.readlink(link)).parent == folder(home) / "trees"


def _foreign_link(home):
    """Something else stands at `updater/current`. It is the owner's, and nothing replaces it."""
    return os.path.lexists(folder(home) / "current") and not _own_link(home)


def _point(home, tree):
    if _foreign_link(home):
        raise _refuse("unsafe_storage", "updater/current is not the updater's own link.", "Move it away, then retry.")
    temporary = folder(home) / "current.tmp"
    temporary.unlink(missing_ok=True)
    temporary.symlink_to(tree)
    os.replace(temporary, folder(home) / "current")
    install.fsync_dir(folder(home))


# --- The running core and the releases -------------------------------------------------------------------------------

def _running(home):
    """The install's one container, or None."""
    labels = ("service=aira", f"project.working_dir={home}", "oneoff=False")
    filters = [word for label in labels for word in ("--filter", f"label=com.docker.compose.{label}")]
    ids = _out(["ps", "-a", "-q", "--no-trunc", *filters]).split()
    if len(ids) != 1:
        return None
    image, ref, status = (json.loads(line) for line in _out(
        ["inspect", "--format", "{{json .Image}}\n{{json .Config.Image}}\n{{json .State.Status}}", ids[0]]
    ).split("\n"))
    mounts = json.loads(_out(["inspect", "--format", "{{json .Mounts}}", ids[0]])) or []
    return {"imageId": image, "ref": ref, "running": status == "running",
            "mounts": [item["Source"] for item in mounts if item.get("Type") == "bind"]}


def _image_version(image_id):
    """The release that an image says it is, without `v`. A standalone `.env` names a channel or a local pin."""
    code, out = _docker([*CONTAINER, "--network", "none", "--entrypoint", "cat", image_id, RELEASE_FILE], FIND_S)
    try:
        version = json.loads(out)["version"] if code == 0 else None
    except (ValueError, KeyError, TypeError):
        return None
    return version if isinstance(version, str) and VERSION_RE.fullmatch("v" + version) else None


def _labelled(image_id, label):
    return _docker(["image", "inspect", "--format", '{{index .Config.Labels "%s"}}' % label, image_id]) == (0, "1")


def _installed(home, core):
    tag = core["ref"].rpartition(":")[2]
    digests = json.loads(_out(["image", "inspect", "--format", "{{json .RepoDigests}}", core["imageId"]])) or []
    tagged = tag[1:] if VERSION_RE.fullmatch(tag) else None
    return {"version": _image_version(core["imageId"]) if _standalone(home) else tagged,
            "digests": [d.partition("@")[2] for d in digests if d.startswith(IMAGE + "@")]}


def _container(home):
    """The one name of this install's verifier containers, so that an abandoned one can be found."""
    return "aira-verifier-" + hashlib.sha256(str(home).encode()).hexdigest()[:12]


def find(image_id, request):
    """Ask the release check inside the verified image. It gets no mount and no variable of the install."""
    name = request.get("container") or f"aira-verifier-{os.getpid()}"
    argv = ["docker", *CONTAINER, "-i", "--name", name, image_id, "node", FIND, "find"]
    try:
        done = subprocess.run(argv, input=json.dumps(request), capture_output=True, text=True, timeout=FIND_S,
                              env=_env(), check=False)
        answer = json.loads(done.stdout.strip().split("\n")[-1])
        if answer["result"] in ("up_to_date", "candidate", "hold", "pending", "unavailable"):
            return answer
    except subprocess.TimeoutExpired:
        _docker(["rm", "-f", name])
    except (OSError, ValueError, KeyError, TypeError):
        pass
    return {"result": "unavailable", "reason": "check_failed"}


def _pull(digest):
    ref = f"{IMAGE}@{digest}"
    deadline = time.monotonic() + compose.DOCKER_PULL_BUDGET_MS / 1000
    for attempt in range(compose.DOCKER_PULL_ATTEMPTS):
        left = deadline - time.monotonic()
        if left <= 0:
            break
        first = compose.DOCKER_PULL_FIRST_ATTEMPT_MS / 1000
        if _docker(["pull", ref], min(first, left) if attempt == 0 else left)[0] == 0:
            return ref
    raise operational_error("image_pull_failed", "The release image could not be pulled.", "update",
                            "Check Docker and registry access.", True)


def _checked_image(digest, commit=None):
    """The image id of the pulled release, or the reason it cannot be installed by this updater."""
    ref = _pull(digest)
    image_id, labels, env, digests = (json.loads(line) for line in _out(
        ["image", "inspect", "--format",
         "{{json .Id}}\n{{json .Config.Labels}}\n{{json .Config.Env}}\n{{json .RepoDigests}}", ref]).split("\n"))
    if (labels or {}).get(HOST_LABEL) != "1":
        return None, "label"
    if f"{IMAGE}@{digest}" not in (digests or []) or (commit and f"AIRA_BUILD_SHA={commit}" not in (env or [])):
        return None, "wrong_image"
    return image_id, None


# --- Trees -----------------------------------------------------------------------------------------------------------

def _sync(tree):
    for path, folders, files in os.walk(tree):
        for name in files:
            file = os.path.join(path, name)
            if os.path.islink(file):
                continue
            fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        install.fsync_dir(path)


def _tree(home, tag, image_id):
    """`/app/host/` and the image's own node, copied from the verified local image into a new folder, written through
    to disk. A folder is never used again, so that what runs is always what the image holds."""
    trees = folder(home) / "trees"
    install.ensure_private_dir(trees)
    tree = Path(tempfile.mkdtemp(prefix=f"{tag}-", dir=trees))
    try:
        (tree / MARK).write_text(str(tree), encoding="utf-8")
        container = _out(["create", image_id])
        try:
            _out(["cp", f"{container}:/app/host/.", str(tree)], 300)
            _out(["cp", f"{container}:/usr/local/bin/node", str(tree / "node")], 300)
        finally:
            _docker(["rm", "-f", "-v", container])
        (tree / ".image").write_text(image_id, encoding="utf-8")
        _sync(tree)
        install.fsync_dir(trees)
        install.fsync_dir(folder(home))
    except BaseException:
        shutil.rmtree(tree, ignore_errors=True)
        raise
    return tree


def _overlaps(home, core):
    """Whether the install's data or a mount of its core lies inside the updater's folder."""
    own = os.path.realpath(folder(home))
    data = compose.parse_env_file(home / ".env").get("AIRA_DATA_DIR") or "data"
    paths = [os.path.join(home, data), *((core or {}).get("mounts") or [])]
    return any(os.path.commonpath([own, os.path.realpath(path)]) == own for path in paths)


def _made_here(tree):
    try:
        return not tree.is_symlink() and (tree / MARK).read_text(encoding="utf-8") == str(tree)
    except (OSError, ValueError):
        return False


def _prune(home, state):
    """Every tree but the updater's own and those an open entry names. A folder this updater did not make stays."""
    trees = folder(home) / "trees"
    try:
        if not trees.is_dir() or _overlaps(home, _running(home)):
            return
    except CommandError:
        return  # Docker went away after the work: the next run cleans up.
    entries = [state[key] or {} for key in ("attempt", "finish", "adopting")]
    named = [entry.get(key) for entry in entries for key in ("tree", "previous")]
    keep = {_current(home), *(Path(path) for path in named if path)}
    for tree in trees.iterdir():
        if tree not in keep and _made_here(tree):
            shutil.rmtree(tree, ignore_errors=True)


def _self_test(home, tree, image_id):
    """Whether the new verifier and the new updater work. None when Docker or the call itself failed."""
    name = _container(home)
    code = _docker([*CONTAINER, "--network", "none", "--name", name, image_id, "node", FIND, "self-test"], FIND_S)[0]
    if code != 0:
        _docker(["rm", "-f", name])
        # 125 is Docker's own failure.
        return None if code in (-1, 125) else False
    argv = [sys.executable, "-I", "-B", str(tree / "aira"), "--home", str(home), "update", "status", "--json"]
    try:
        return compose.run(argv, timeout_s=60, env=_env())[0] == 0
    except compose.RunError:
        return None


def _adopt(home, state):
    """After a complete install: move `updater/current`, the verifier's id and its tag to the new release, from a tree
    copied from its own image. The entry stays until all three agree. It gets TRIES tries; a self-test that fails ends
    them at once. An adoption that is given up puts the previous pointer back. It waits, and costs no try, while
    something of the owner stands at `updater/current`."""
    if _foreign_link(home):
        return
    entry = state["adopting"]
    version, image_id = entry["version"], entry["imageId"]
    passed, agreed = None, False
    try:
        if _have(image_id):
            tree = _tree(home, version, image_id)
            entry["tree"] = str(tree)
            if _current(home):
                entry.setdefault("previous", str(_current(home)))
            save(home, state)
            passed = _self_test(home, tree, image_id)
            if passed:
                _point(home, tree)
                agreed = _docker(["image", "tag", image_id, VERIFIER_TAG + state["installId"]])[0] == 0
    except (CommandError, OSError):
        pass
    if agreed:
        state["verifier"] = {"imageId": image_id, "digest": entry["digest"], "version": version}
        state.update(adopting=None, selfTest=None)
    else:
        entry["tries"] = entry.get("tries", 0) + 1
        if passed is False or entry["tries"] >= TRIES:
            if "previous" in entry:
                _point(home, Path(entry["previous"]))
            entry.pop("tree", None)
            if state["verifier"]:
                _docker(["image", "tag", state["verifier"]["imageId"], VERIFIER_TAG + state["installId"]])
        if passed is False:
            state.update(adopting=None, selfTest=version)
    save(home, state)


# --- The installer ---------------------------------------------------------------------------------------------------

def installer_command(tree):
    return [str(tree / "node"), str(tree / "scripts" / "deploy-host.js")]


def _installer(home, tree):
    """A standalone installation installs with the release's own CLI, and needs no Node."""
    if _standalone(home):
        return [sys.executable, "-I", "-B", str(tree / "aira"), "update", "install"]
    return installer_command(tree)


def _install(home, tree, args, lock_fd):
    """Run the tree's installer under a limit that outlives this process. Its result line, or None."""
    log = folder(home) / "installer.log"
    # A new private file takes the old one's place: nothing is opened through whatever stands there.
    handle, fresh = tempfile.mkstemp(prefix=".installer-", dir=folder(home))
    os.replace(fresh, log)
    command = ["python3", "-I", "-S", str(tree / "scripts" / "updater" / "limit.py"), str(INSTALLER_S),
               *_installer(home, tree), *args, "--install", str(home)]
    with os.fdopen(handle, "wb") as output:
        try:
            subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=output, stderr=subprocess.STDOUT, env=_env(),
                             pass_fds=(lock_fd,), start_new_session=True).wait()
        except OSError:
            return None
    text = log.read_text(encoding="utf-8", errors="replace")
    try:
        sys.stderr.write(text)
    except OSError:
        pass
    for line in reversed(text.split("\n")):
        if line.startswith('{"action"'):
            try:
                return json.loads(line)
            except ValueError:
                break
    return None


# --- One run ---------------------------------------------------------------------------------------------------------

def _last(state, result, reason=None, version=None, request=None):
    state["last"] = {"at": int(time.time()), "result": result, "reason": reason, "version": version,
                     "requestId": request}
    return state["last"]


def _success(home, state, attempt):
    version = attempt["version"]
    # Never the entry's tree. A pointer an unfinished adoption moved goes back to where that one started.
    adopting = {key: attempt[key] for key in ("version", "digest", "imageId")}
    if "previous" in (state["adopting"] or {}):
        adopting["previous"] = state["adopting"]["previous"]
    state.update(attempt=None, finish=None, hold=None, notBefore=None, adopting=adopting, cleanup=_standalone(home),
                 afterwards={"version": version, "lines": attempt["afterwards"]})
    state["tries"].pop(version, None)
    state["rejected"].pop(version, None)
    state["held"].pop(attempt["digest"], None)
    save(home, state)
    _adopt(home, state)


def _record(state, made, committed, digest, uses):
    """Keep what a standalone installer made, by exact name, until it is deleted."""
    if not isinstance(made, dict) or not BACKUP_RE.fullmatch(str(made.get("backupId"))):
        return
    pins = [pin for pin in made.get("pins") or [] if isinstance(pin, str) and pin.startswith(PIN_PREFIX)]
    # A settlement can repeat while the attempt stays open: nothing that it learned before is lost.
    before = next((old for old in state["made"] if old["backupId"] == made["backupId"]), None)
    if before:
        pins = before["pins"] + [pin for pin in pins if pin not in before["pins"]]
        committed = committed or before["committed"]
    entry = {"backupId": made["backupId"], "pins": pins, "committed": committed, "digest": digest}
    earlier = [old for old in state["made"] if old["backupId"] != entry["backupId"]]
    if committed:  # A pin that an earlier attempt made and this update uses is now this update's.
        taken = [pin for old in earlier for pin in old["pins"] if pin in uses and pin not in pins]
        entry["pins"] = pins + taken
        earlier = [{**old, "pins": [pin for pin in old["pins"] if pin not in taken]} for old in earlier]
    state["made"] = earlier + [entry]


def _image_of(ref):
    """The image id behind a name, "" when Docker says that there is none, None when it says nothing certain."""
    code, out = _docker(["image", "inspect", "--format", "{{.Id}}", ref])
    return out if code == 0 else "" if code == 1 else None


def _pull_recorded(home, state, digest, commit):
    """`_checked_image`, noting the reference first when the pull is the updater's own: only such a one is ever
    removed. A kill after the pull keeps the note; a pull that fails takes it back."""
    ref = f"{IMAGE}@{digest}"
    # 1 is Docker's answer for a name that is not there. Any other failure says nothing, so nothing is claimed.
    new = ref not in state["pulled"] and _docker(["image", "inspect", "--format", "{{.Id}}", ref])[0] == 1
    if new:
        state["pulled"].append(ref)
        save(home, state)
    try:
        return _checked_image(digest, commit)
    except CommandError:
        if new:
            state["pulled"].remove(ref)
            save(home, state)
        raise


def _staging(home, entry):
    """The staging folders of a backup that was cut short, named as `tempfile` makes them. Publishing renames the folder
    into the backup, so beside a published backup, or for a committed update, a folder of that name is not ours."""
    root = home / "data" / "deploy-recovery"
    if entry["committed"] or os.path.lexists(root / entry["backupId"]):
        return []
    name = re.compile(rf"\.{entry['backupId']}\.[a-z0-9_]{{8}}\.staging")
    if root.is_symlink() or not root.is_dir():
        return []
    return [path for path in root.iterdir() if name.fullmatch(path.name) and not path.is_symlink() and path.is_dir()]


def _delete_references(home, state, keep, images, used):
    """Remove the reference of each earlier own pull whose image nothing uses. A pin keeps the image on disk, and so
    does this reference when the pin is gone. Returns whether a removal did not happen."""
    kept = {f"{IMAGE}@{entry.get('digest')}" for entry in keep}
    left, failed = [], False
    for ref in state["pulled"]:
        image = images[ref]
        if image is None:
            left.append(ref)  # It has a container.
            continue
        if image == "":
            continue  # Confirmed gone.
        if ref in kept or ref.partition("@")[2] in state["held"] or image in used:
            left.append(ref)
        elif _docker(["image", "rm", ref])[0] != 0 and _image_of(ref) != "":  # Never forced.
            left.append(ref)
            failed = True
    state["pulled"] = left
    return failed


def _delete_made(home, state):
    """Keep the last two committed updates; delete the rest of what the installer made. Nothing goes while work is
    open or while a name or the selection in `.env` is uncertain. What could not be deleted is tried again later.
    Returns whether this was the full cleanup: a pass that open work blocked, or that took staging only, was not."""
    if _journal(home) or state["attempt"] or state["finish"]:
        return
    if state["cleanup"] == "staging":  # An attempt that did not deploy: only its unfinished copy goes.
        left = []
        for entry in state["made"]:
            for copy in _staging(home, entry):
                shutil.rmtree(copy, ignore_errors=True)
                left += [copy] if os.path.lexists(copy) else []
        state["cleanup"] = "staging" if left else False
        save(home, state)
        return
    try:
        install.read_owned_text(home / ".env", 1024 * 1024)
        core = _running(home)
    except (CommandError, OSError, ValueError):
        return True
    env = compose.parse_env_file(home / ".env")
    if not core or not env.get("AIRA_IMAGE") or not env.get("AIRA_VERSION"):
        return True
    selected = f"{env['AIRA_IMAGE']}:{env['AIRA_VERSION']}"
    keep = [entry for entry in state["made"] if entry["committed"]][-2:]
    kept = {pin for entry in keep for pin in entry["pins"]}
    # Every name is read before anything goes.
    images = {name: _image_of(name) for name in
              {selected, *state["pulled"], *(pin for entry in state["made"] for pin in entry["pins"])}}
    if None in images.values():
        return True
    for ref in state["pulled"]:  # An image with a container counts as used; a lookup that fails is no answer.
        if images[ref]:
            code, out = _docker(["ps", "-a", "-q", "--filter", f"ancestor={images[ref]}"])
            if code != 0:
                return True
            if out:
                images[ref] = None
    used = {images[name] for name in (selected, *kept)} | {core["imageId"],
                                                           (state["verifier"] or {}).get("imageId"),
                                                           (state["adopting"] or {}).get("imageId")}
    left, failed = [], False
    for entry in state["made"]:
        pins = [pin for pin in entry["pins"] if images[pin]]
        if entry in keep:
            left.append({**entry, "pins": pins})
            continue
        stay = []
        for pin in pins:
            if pin in kept or pin == selected:
                stay.append(pin)
            elif _docker(["image", "rm", pin])[0] != 0 and _image_of(pin) != "":
                stay.append(pin)
                failed = True
        root = home / "data" / "deploy-recovery"
        backup = root / entry["backupId"]
        copies = [backup, *_staging(home, entry)]
        for copy in copies:
            if not copy.is_symlink():
                shutil.rmtree(copy, ignore_errors=True)
        remain = any(os.path.lexists(copy) for copy in copies)
        failed = failed or remain
        if stay or remain:
            left.append({**entry, "pins": stay, "committed": False})
    state["made"] = left
    # After the pins: an image is freed only when its last name goes.
    state["cleanup"] = _delete_references(home, state, keep, images, used) or failed
    save(home, state)
    return True


def _passing_hold(state, core):
    """A standalone installation shows a stopped core wherever it meets one, until it runs again."""
    if not core or not core["running"]:
        _hold(state, "service_not_running", None)
    elif (state["hold"] or {}).get("reason") in PASSING:
        state["hold"] = None


def _settle(home, state, result):
    """What became of the open attempt, from the durable outcome, the journal and the image that runs."""
    attempt = state["attempt"]
    version, request = attempt["version"], attempt.get("requestId")
    outcome = _outcome(home) or {}
    action, reason = outcome.get("action"), outcome.get("reason")

    def note(label, why=reason):
        return _last(state, label, why, version, request)

    if (result or {}).get("reason") == "locked":
        return note("open", "locked")
    if _journal(home):
        return note("open", "journal_open")
    # A saved `locked` that this run did not just get is old: its installer held the run's lock, so it has ended,
    # and it changed nothing.
    if reason == "locked":
        action = "deferred"
    core = _running(home)
    if _standalone(home):
        install_id = install.read_manifest(home).installId
        uses = [update._pin_ref(install_id, attempt.get("from") or "", "prev"),
                update._pin_ref(install_id, attempt["imageId"], "next")]
        runs_it = bool(core) and core["running"] and core["imageId"] == attempt["imageId"]
        _record(state, outcome.get("made"), runs_it, attempt["digest"], uses)
        state["cleanup"] = state["cleanup"] or "staging"  # A deployment asks for the full cleanup below.
        _passing_hold(state, core)
    if action == "deferred":
        state["tries"][version] = max(0, state["tries"].get(version, 1) - 1)
        state.update(attempt=None, notBefore=int(time.time()) + DELAY_S)
        return note("deferred")
    if core and core["running"] and core["imageId"] == attempt["imageId"]:
        # From the commit on the owner's way back stands, whatever the host files do.
        if attempt.get("leaving"):
            state["rejected"][attempt["leaving"]] = "left_by_owner"
        if action == "deployed":
            note("deployed", None)
            return _success(home, state, attempt)
        state.update(attempt=None, finish={**attempt, "tries": 0}, hold=None)
        return note("committed", "host_work_incomplete")
    if not core or not core["running"]:
        return note("open", "service_not_running")
    state["attempt"] = None
    if action == "failed":
        if state["tries"].get(version, 0) >= TRIES:
            state["rejected"][version] = reason or "failed"
        return note("failed")
    state["rejected"][version] = "rolled_back" if action == "rolled_back" else "interrupted"
    return note(state["rejected"][version])


def _have(image_id):
    return bool(image_id) and _docker(["image", "inspect", "--format", "{{.Id}}", image_id])[0] == 0


def _recovery(home, state, entry):
    """A fresh tree and the arguments to settle a journal, from the entry's image, else the verifier's. No network.
    Only the release's own image installs its host files; any other one settles the journal and no more."""
    own = (entry or {}).get("imageId")
    for image_id in (own, (state["verifier"] or {}).get("imageId")):
        if _have(image_id):
            return _tree(home, "recovery", image_id), ["--finish", *([] if image_id == own else ["--settle"])]
    raise _refuse("repair_required", "A deploy journal exists and no verified image does.",
                  "Run aira update." if _standalone(home) else "Run aira update bootstrap.")


def _recover(home, state, lock_fd, request):
    attempt = state["attempt"]
    result = None
    if _journal(home):
        tree, args = _recovery(home, state, attempt)
        if not attempt and _standalone(home):
            args = ["--finish"]  # A manual update's journal: the runtime move is the same from any release's code.
            # Saved first, and no older outcome left: a lost result line or a kill must not lose the finish it owes.
            (home / "deploy-outcome.json").unlink(missing_ok=True)
            state["recovery"] = True
            save(home, state)
        result = _install(home, tree, args, lock_fd)
    if attempt:
        _settle(home, state, result)
    else:
        owed = state["recovery"] and not _journal(home)
        if owed and not (result or {}).get("action"):
            result = _outcome(home)
        _last(state, (result or {}).get("action", "recovery_failed"), (result or {}).get("reason"))
        core = (result or {}).get("action") == "committed" and _standalone(home) and _running(home)
        if core:  # Committed, and the runtime did not move. The image is unverified: never adopted.
            version = _image_version(core["imageId"])
            state["finish"] = {"version": version and "v" + version, "imageId": core["imageId"], "tries": 0,
                               "unowned": True}
        if owed and (core or (result or {}).get("action") != "committed"):
            state["recovery"] = False
    if _journal(home):
        state["last"]["reason"] = (result or {}).get("reason") or state["last"]["reason"]
        if request:
            state["last"].update(result="repair_required", requestId=request["id"])
            _consume(home, request["id"])
    save(home, state)


def _complete(home, state, lock_fd):
    """The rest of a committed release, on up to three runs. It ends early only when another image runs."""
    entry = state["finish"]
    core = _running(home)
    if _standalone(home):
        _passing_hold(state, core)
    if not core or not core["running"]:
        _last(state, "open", "service_not_running", entry["version"])
    elif core["imageId"] != entry["imageId"]:
        state["finish"] = None
        _last(state, "superseded", None, entry["version"])
    else:
        # A later attempt may have written its own outcome: put back what `--finish` is to complete.
        _write(home / "deploy-outcome.json",
               {"schemaVersion": 1, "to": entry["version"], "imageId": entry["imageId"], "action": "committed"})
        # Only its own image holds this release's host files.
        image = state["verifier"]["imageId"] if entry.get("unowned") else entry["imageId"]
        result = (_install(home, _tree(home, "finish", image), ["--finish"], lock_fd) or {}
                  if _have(image) else {})
        if not result.get("action"):  # The line can be lost after the outcome was written.
            outcome = _outcome(home) or {}
            if outcome.get("imageId", entry["imageId"]) == entry["imageId"] and outcome.get("action") == "deployed":
                result = outcome
        if result.get("reason") == "locked":
            _last(state, "open", "locked", entry["version"])
        elif result.get("action") == "deployed" and entry.get("unowned"):
            state["finish"] = None
            _last(state, "finished", None, entry["version"])
        elif result.get("action") == "deployed":
            _last(state, "deployed", None, entry["version"])
            _success(home, state, entry)
        else:
            entry["tries"] += 1
            _last(state, "committed", "host_work_incomplete", entry["version"])
    save(home, state)


def _host_hold(state):
    """The held state to show. Unfinished host work is read from its entry, so that no other answer clears it."""
    entry = state["finish"]
    if state["hold"] or not entry or entry["tries"] < TRIES:
        return state["hold"]
    return {"reason": "host_work_incomplete", "version": entry["version"]}


def _bounded(lines):
    return [line[:HELD_CHARS] for line in lines[:HELD_LINES]]


def _hold(state, reason, version, lines=None):
    state["hold"] = {"reason": reason, "version": version, **({"lines": _bounded(lines)} if lines else {})}


def _remember(state, answer):
    for digest, lines in (answer.get("held") or {}).items():
        state["held"][digest] = _bounded(lines)


def _photos_active(home):
    try:
        update._require_delivery_revoked(home, "plan")
    except CommandError:
        return True
    return False


def _discover(home, state, lock_fd, request):
    asked = request["id"] if request else None

    def end(result, reason=None, version=None):
        _last(state, result, reason, version, asked)
        if request:
            _consume(home, asked)
        save(home, state)

    def held(reason, version, lines=None):
        _hold(state, reason, version, lines)
        end("hold", reason, version)

    standalone = _standalone(home)
    # A standalone installation shows why it waits; a host keeps the hold that it has.
    stop = (lambda reason: held(reason, None)) if standalone else (lambda reason: end("hold", reason))
    core = _running(home)
    if not core or not core["running"]:
        return stop("service_not_running")
    if _overlaps(home, core):
        return stop("unsafe_storage")
    if standalone and (state["hold"] or {}).get("reason") in PASSING:
        state["hold"] = None
    verifier = state["verifier"]
    if not verifier or _docker(["image", "inspect", "--format", "{{.Id}}", verifier["imageId"]])[0] != 0:
        return held("verifier_missing", None)
    question = {"installed": _installed(home, core), "records": state["records"], "container": _container(home),
                **({"target": request["version"]} if request else {}),
                **({"rejected": list(state["rejected"])} if standalone and not request and state["rejected"] else {})}

    def ask():
        answer = find(verifier["imageId"], question)
        state["records"].update(answer.pop("records", None) or {})
        _remember(state, answer)
        # A seen withdrawal is on disk before anything else can fail.
        save(home, state)
        return answer

    answer = ask()
    version = answer.get("tag") or (answer.get("version") and "v" + answer["version"])
    if answer["result"] != "unavailable":
        state["lastCheck"] = int(time.time())
    if answer["result"] == "up_to_date":
        state["hold"] = None
        return end("up_to_date", None, version)
    if answer["result"] in ("pending", "unavailable"):
        return end(answer["result"], answer.get("reason"), version)
    if answer["result"] == "hold":
        # Read every record again next time: a hold must not rest on a copy.
        state["records"] = {}
        return held(answer.get("reason"), version)
    digest = answer["digest"]
    if request:
        if request.get("digest") and request["digest"] != digest:
            return end("refused", "digest_mismatch", version)
        if not answer["follows"] and not request["acceptGap"]:
            return end("refused", "gap", version)
        lines = state["held"].get(digest) or answer.get("manual")
        if request["command"] == "bootstrap" and lines:
            _hold(state, "manual", version, lines)
            state["hold"]["gap"] = not answer["follows"]
            return end("refused", "manual", version)
    elif not answer["follows"]:
        return held("gap", version)
    elif version in state["rejected"]:
        return held("rejected", version)
    elif state["held"].get(digest) or answer.get("manual"):
        return held("manual", version, state["held"].get(digest) or answer["manual"])

    if standalone and _photos_active(home):
        return held("web_photos_active", version)
    image_id, refusal = (_pull_recorded(home, state, digest, answer["commit"]) if standalone
                         else _checked_image(digest, answer["commit"]))
    if not refusal and standalone and not _labelled(image_id, STANDALONE_LABEL):
        refusal = "label"
    if refusal:
        return held(refusal, version)
    # From here the release's code may run, so the answer must still be the same, to the byte.
    if ask() != answer:
        return end("deferred", "release_changed", version)
    tree = _tree(home, version, image_id)
    record = tree / "release.json"
    install.atomic_write_text(record, answer["record"])
    if standalone:  # What an installer that dies before its stop leaves: a try, not a rejected release.
        _write(home / "deploy-outcome.json", {"schemaVersion": 1, "action": "failed", "reason": "interrupted"})
    else:
        (home / "deploy-outcome.json").unlink(missing_ok=True)
    leaving = question["installed"]["version"]
    older = leaving and [int(n) for n in answer["version"].split(".")] < [int(n) for n in leaving.split(".")]
    state["tries"][version] = state["tries"].get(version, 0) + 1
    state["attempt"] = {"version": version, "digest": digest, "imageId": image_id, "from": core["imageId"],
                        "tree": str(tree), "startedAt": int(time.time()), "afterwards": answer["afterwards"],
                        "requestId": asked, "leaving": "v" + leaving if older else None}
    if request:
        state["rejected"].pop(version, None)
    save(home, state)
    _consume(home, asked)
    result = _install(home, tree, [
        "--release", str(record), "--image-id", image_id, "--from", core["imageId"],
        "--record-url", answer["recordUrl"],
        *(["--accept-photo-loss"] if request and request.get("acceptPhotoLoss") else []),
    ], lock_fd)
    _settle(home, state, result)
    save(home, state)


def run_once(home):
    """One run of the unit. Returns the state's last result."""
    load(home)  # A newer state gets not even a lock file.
    lock = _Lock(home)
    try:
        lock.acquire(timeout_s=0)
    except CommandError:
        return {"result": "busy", "reason": None}
    try:
        state = load(home)  # First: a newer state is left alone before anything else is done.
        deadline = time.monotonic() + DOCKER_WAIT_S
        while _docker(["version", "--format", "{{.Server.Version}}"])[0] != 0:
            if time.monotonic() >= deadline:
                if _standalone(home):
                    _hold(state, "docker_unreachable", None)
                    _last(state, "failed", "docker_unreachable")
                    save(home, state)
                raise operational_error("docker_unreachable", "Docker did not answer.", "update", "Run aira doctor.",
                                        True)
            time.sleep(5)
        _docker(["rm", "-f", _container(home)])
        if _standalone(home) and (state["hold"] or {}).get("reason") == "docker_unreachable":
            state["hold"] = None
            save(home, state)
        request = _private(folder(home) / "request.json")
        # A request that an entry or the last result already names was taken up: a crash must not repeat it.
        used = {(state[key] or {}).get("requestId") for key in ("attempt", "finish", "last")}
        if request and request["id"] in used:
            _consume(home, request["id"])
            request = None
        if state["adopting"] and state["adopting"].get("tries", 0) < TRIES:
            _adopt(home, state)
        # Before anything else: a full disk could otherwise stop the next update.
        cleaned = bool(state["cleanup"]) and _delete_made(home, state)
        # Recovery comes first, needs no network and happens also while paused.
        if _journal(home) or state["attempt"] or state["recovery"]:
            _recover(home, state, lock.fd, request)
        elif state["finish"] and state["finish"]["tries"] < TRIES and not request:
            _complete(home, state, lock.fd)
        elif not request and os.path.lexists(folder(home) / "auto.off"):
            _prune(home, state)
            return {"result": "paused", "reason": None}
        elif not request and (state["notBefore"] or 0) > time.time():
            _prune(home, state)
            return {"result": "waiting", "reason": None}
        else:
            try:
                _discover(home, state, lock.fd, request)
            except CommandError as err:
                # The reason stays visible, and an attended run ends instead of being started again.
                state = load(home)
                _last(state, "failed", err.code, None, request and request["id"])
                if request:
                    _consume(home, request["id"])
                save(home, state)
                raise
        state = load(home)
        _prune(home, state)
        if state["cleanup"] and not cleaned:  # At most one cleanup in a run.
            _delete_made(home, state)
        return state["last"]
    finally:
        lock.release()


# --- Units and attended runs -----------------------------------------------------------------------------------------

def _unit(state):
    return UNIT_PREFIX + state["installId"]


def _write_units(home, state):
    """The two units are written once and never change; only `updater/current` does."""
    units = notices._unit_dir()
    service, timer = units / (_unit(state) + ".service"), units / (_unit(state) + ".timer")
    if os.path.lexists(service) and not notices._ours(service, home):
        raise _refuse("install_ambiguous", "A unit with this installation id names another folder.")
    words = (sys.executable, str(folder(home) / "current" / "aira"), "--home", str(home), "update", "run")
    units.mkdir(parents=True, exist_ok=True, mode=0o700)
    install.atomic_write_text(service, (
        "[Unit]\nDescription=AIRA updater\nConditionUser=!root\nStartLimitIntervalSec=0\n\n"
        "[Service]\nType=oneshot\nKillMode=process\nTimeoutStartSec=90min\nRestart=on-abnormal\nRestartSec=60\n"
        f"ExecStart={' '.join(notices._quote(word) for word in words)}\n"))
    install.atomic_write_text(timer, (
        "[Unit]\nDescription=AIRA updater schedule\n\n"
        "[Timer]\nOnStartupSec=1min\nOnCalendar=*:0/15\n\n"
        "[Install]\nWantedBy=timers.target\n"))


def _enable(state):
    if not (_systemctl("daemon-reload")[0] and _systemctl("enable", "--now", _unit(state) + ".timer")[0]):
        raise _refuse("user_manager_unavailable", "The updater timer could not be enabled.",
                      "Check the systemd user manager of this account.")


def _require_lingering():
    if not _lingering():
        raise _refuse("lingering_required", "Without lingering nothing runs after a boot.",
                      "Run loginctl enable-linger for this account.")


def _require_updater(home, state):
    service = notices._unit_dir() / (_unit(state) + ".service")
    if not _current(home) or not service.is_file():
        command = "on" if _standalone(home) else "bootstrap"
        raise _refuse("not_enrolled", "This installation has no updater yet.", f"Run aira update {command}.")


def _follow(home, state, request):
    """Start the unit, so that an attended run has the same recovery, and follow its state to the end."""
    unit = _unit(state) + ".service"
    deadline = time.monotonic() + FOLLOW_S
    idle = 0
    while time.monotonic() < deadline:
        last = load(home)["last"]
        if last and last["requestId"] == request["id"]:
            return last
        active = _systemctl("is-active", unit)[1] in ("active", "activating")
        pending = (_private(folder(home) / "request.json") or {}).get("id") == request["id"]
        idle = 0 if active else idle + 1
        if not active and (pending or idle == 1):
            _systemctl("start", "--no-block", unit)
        if idle > 90:
            break
        time.sleep(2)
    raise operational_error("update_unfinished", "The update has no result yet.", "update",
                            "Run aira update status; the timer recovers it.", True)


def _request(home, command, version, **more):
    request = {"id": uuid.uuid4().hex, "command": command, "version": version, "acceptGap": False,
               "acceptPhotoLoss": False, **more}
    _write(folder(home) / "request.json", request)
    return request


def _version(value):
    if not VERSION_RE.fullmatch(value or ""):
        raise _refuse("invalid_args", "Give one version as vX.Y.Z.")
    return value


GAP_WARNING = ("A migration only promises that the previous release still runs. If this update fails after its "
               "migration, AIRA may be down until you restore a backup.")


def _no_pending_request(home):
    if os.path.lexists(folder(home) / "request.json"):
        raise _refuse("request_pending", "An earlier request still waits for the updater.",
                      "Run aira update status, then retry.")


def apply(home, version, accept_gap, accept_photo_loss):
    _version(version)
    load(home)
    lock = _Lock(home)
    lock.acquire()
    try:
        state = load(home)
        _require_updater(home, state)
        _no_pending_request(home)
        request = _request(home, "apply", version, acceptGap=accept_gap, acceptPhotoLoss=accept_photo_loss)
    finally:
        lock.release()
    return _follow(home, state, request)


def bootstrap(home, version, digest):
    """Enrol an install without an updater: verify the typed digest, unpack, write the units paused, then install."""
    _version(version)
    if not DIGEST_RE.fullmatch(digest or ""):
        raise _refuse("invalid_args", "Give the verified digest as sha256:<64 hex>.")
    load(home)
    _require_lingering()
    lock = _Lock(home)
    lock.acquire()
    try:
        state = load(home)
        if state["attempt"]:
            raise _refuse("repair_required", "An update is open.", "Run aira update run.")
        _no_pending_request(home)
        core = _running(home)
        if not core or not core["running"]:
            raise _refuse("service_stopped", "The service is not running.", "Start it, then retry.")
        if _overlaps(home, core):
            raise _refuse("unsafe_storage", "Data of this install lies inside its updater folder.",
                          "Move it out of the updater folder.")
        image_id, refusal = _checked_image(digest)
        if refusal:
            raise _refuse(refusal, "This image cannot be installed by this updater.")
        _docker(["rm", "-f", _container(home)])
        answer = find(image_id, {"installed": _installed(home, core), "target": version, "records": {},
                                 "container": _container(home)})
        # What it saw holds the request below, also when the text is gone by then.
        _remember(state, answer)
        save(home, state)
        if answer["result"] != "candidate" or answer["digest"] != digest:
            reason = answer.get("reason") or "digest_mismatch"
            raise _refuse("release_unverified", f"The release record did not verify ({reason}).")
        tree = _tree(home, version, image_id)
        state.update(verifier={"imageId": image_id, "digest": digest, "version": version}, adopting=None)
        save(home, state)
        _point(home, tree)
        _docker(["image", "tag", image_id, VERIFIER_TAG + state["installId"]])
        _write_units(home, state)
        _write(folder(home) / "auto.off", {})
        request = _request(home, "bootstrap", version, digest=digest, acceptGap=True)
        _enable(state)
    finally:
        lock.release()
    return _follow(home, state, request)


def enrol(home):
    """A standalone installation has no bootstrap: the running image, trusted as setup trusts it, is the first
    verifier."""
    load(home)
    _require_lingering()
    if not _systemctl("show-environment")[0]:
        raise _refuse("user_manager_unavailable", "No systemd user manager is reachable.",
                      "Check the systemd user manager of this account.")
    lock = _Lock(home)
    lock.acquire()
    try:
        state = load(home)
        with install.DeployLock(home):  # No manual install moves the image between the checks and the tag.
            _enrol(home, state)
    finally:
        lock.release()


def _enrol(home, state):
    """Paused until everything is in place. A failure leaves no `current` and no unit, so nothing reads as on."""
    manifest = install.read_manifest(home)
    if manifest.management != "stable":
        raise _refuse("ci_managed", "CI manages this standalone installation.")
    if manifest.stage != "installed":
        raise _refuse("install_incomplete", "The standalone installation is not complete.", "Run aira setup.")
    if manifest.uid != os.geteuid() or manifest.gid != os.getegid():
        raise _refuse("path_unwritable", "The install belongs to another user.", "Use the installation owner.")
    if _foreign_link(home):
        raise _refuse("unsafe_storage", "updater/current is not the updater's own link.", "Move it away, then retry.")
    if _journal(home):
        raise _refuse("update_open", "An update is not settled.", "Run aira update, then retry.")
    core = _running(home)
    if not core or not core["running"]:
        raise _refuse("service_stopped", "The service is not running.", "Run aira setup, then retry.")
    if _overlaps(home, core):
        raise _refuse("unsafe_storage", "Data of this install lies inside its updater folder.",
                      "Move it out of the updater folder.")
    image_id = core["imageId"]
    if image_id != manifest.imageId:
        raise _refuse("image_mismatch", "The running image is not the installed one.", "Run aira update, then retry.")
    if not (_labelled(image_id, HOST_LABEL) and _labelled(image_id, STANDALONE_LABEL)):
        raise _refuse("label", "The running release has no standalone updater.", "Run aira update, then retry.")
    installed = _installed(home, core)
    if not installed["version"] or not installed["digests"]:
        raise _refuse("registry_digest_missing", "The running image is not a published release.",
                      "Run aira update, then retry.")
    version = "v" + installed["version"]
    previous = _private(folder(home) / "auto.json")
    paused = os.path.lexists(folder(home) / "auto.off")
    enrolled_units = os.path.lexists(notices._unit_dir() / (_unit(state) + ".service"))
    pointed = _current(home)
    verified = (previous or {}).get("verifier")
    tree = _tree(home, version, image_id)
    state.update(verifier={"imageId": image_id, "digest": installed["digests"][0], "version": version},
                 adopting=None, hold=None)
    tagged = published = False
    try:
        _write(folder(home) / "auto.off", {})
        save(home, state)
        _out(["image", "tag", image_id, VERIFIER_TAG + state["installId"]])
        tagged = True
        _point(home, tree)
        published = True
        _write_units(home, state)
        _enable(state)
        (folder(home) / "auto.off").unlink()
    except BaseException:
        # Back to what was there, and only what this enrolment made is taken away.
        with contextlib.suppress(OSError, CommandError):
            if previous is None:
                (folder(home) / "auto.json").unlink(missing_ok=True)
            else:
                _write(folder(home) / "auto.json", previous)
        with contextlib.suppress(OSError, CommandError):
            if published and pointed:
                _point(home, pointed)
            elif published:
                (folder(home) / "current").unlink(missing_ok=True)
            if not paused:
                (folder(home) / "auto.off").unlink(missing_ok=True)
        with contextlib.suppress(OSError, CommandError):
            if not enrolled_units:
                _drop_units(home, state)
            if tagged and verified:
                _docker(["image", "tag", verified["imageId"], VERIFIER_TAG + state["installId"]])
            elif tagged:
                _docker(["image", "rm", VERIFIER_TAG + state["installId"]])
        shutil.rmtree(tree, ignore_errors=True)
        raise


def updating(home):
    """Whether this installation installs releases by itself now."""
    return bool(_current(home)) and not os.path.lexists(folder(home) / "auto.off")


def possible():
    """Whether this account can run the timer at all, as far as can be asked before an installation exists."""
    return _lingering() and _systemctl("show-environment")[0]


def _option(home):
    return "" if not home or home == launcher.fresh_home_default() else f" --home {shlex.quote(str(home))}"


def sentence(home=None):
    """What setup and the guided start say, since neither asks."""
    return (f"{SENTENCE}; a message sent during an update may stay unanswered. "
            f"Turn that off with: aira update off{_option(home)}")


def after_setup(home):
    """Turn automatic updates on for the installation that setup just made. Never fails setup."""
    try:
        enrol(home)
    except CommandError as err:
        return f"{STAYS_MANUAL}: {err.message}"
    except (OSError, ValueError, compose.RunError):
        return f"{STAYS_MANUAL}: the updater could not be set up."
    except KeyboardInterrupt:  # The installation is finished; only this optional step was not.
        return f"{STAYS_MANUAL}: interrupted. Turn them on with: aira update on{_option(home)}"
    return sentence(home)


def installer_home(args):
    """The folder that the internal installer may work on, else None: it takes all its options, and installs only for
    the open attempt that the updater recorded."""
    if not args.install:
        return None
    home = install.canonical(args.install)
    forward = (args.release, args.image_id, args.from_image, args.record_url)
    if args.finish:
        return None if any(forward) else home
    if args.settle or not all(forward):
        return None
    try:
        attempt = load(home)["attempt"] or {}
        tag = json.loads(install.read_owned_text(Path(args.release), 128 * 1024))["tag"]
    except (CommandError, OSError, ValueError, KeyError, TypeError):
        return None
    return home if (attempt.get("version"), attempt.get("imageId")) == (tag, args.image_id) else None


def manual(home, call):
    """Run a manual `aira update` that the timer cannot overlap. A successful one leaves no host work of the updater."""
    manifest = install.read_manifest(home)
    if not (manifest and manifest.mode == "standalone" and manifest.management == "stable"
            and os.path.isfile(folder(home) / "auto.json")):
        return call()
    state = load(home)  # Only the saved state says that it is enrolled; open work counts.
    if not (state["verifier"] or state["attempt"] or state["finish"] or state["recovery"]):
        return call()
    lock = _Lock(home)
    try:
        lock.acquire(timeout_s=0)
    except CommandError:
        raise _refuse("update_running", "The updater is working.", "Run aira update status, then retry.") from None
    try:
        state = load(home)
        if state["attempt"]:  # Settle it first, or the new release would be read as its failure.
            try:
                _recover(home, state, lock.fd, None)
            except CommandError as err:
                images = [(state[key] or {}).get("imageId") for key in ("attempt", "verifier")]
                if err.code != "repair_required" or any(image and _image_of(image) != "" for image in images):
                    raise
                _record(state, (_outcome(home) or {}).get("made"), False, state["attempt"].get("digest"), [])
                state["attempt"] = None  # No image is left to settle with: the owner's update takes over.
                save(home, state)
            if load(home)["attempt"]:
                raise _refuse("update_open", "An update is not settled.", "Run aira update run, then retry.")
        result = call()
        if result["outcome"] == "ok" and not any(w.endswith(update.NOT_MOVED) for w in result["warnings"]):
            with contextlib.suppress(CommandError, OSError):
                state = load(home)
                if state["finish"] or state["recovery"]:
                    state.update(finish=None, recovery=False)
                    save(home, state)
        return result
    finally:
        lock.release()


def _drop_units(home, state):
    """This installation's units, by the ownership rule of the notice units. Returns a warning for one left."""
    units = notices._unit_dir()
    service, timer = units / (_unit(state) + ".service"), units / (_unit(state) + ".timer")
    if not (os.path.lexists(service) or os.path.lexists(timer)):
        return []
    if not notices._ours(service, home):
        return [f"The units {_unit(state)} were left: they could not be read or name another folder."]
    _systemctl("disable", "--now", timer.name)
    for path in (timer, service, units / "timers.target.wants" / timer.name):
        path.unlink(missing_ok=True)
    _systemctl("daemon-reload")
    return []


def _delete_folder(home):
    """What the updater wrote: its files, and the trees that carry its mark. The state goes last."""
    own, trees = folder(home), folder(home) / "trees"
    if trees.is_dir() and not trees.is_symlink():
        for tree in trees.iterdir():
            if _made_here(tree):
                shutil.rmtree(tree)
        with contextlib.suppress(OSError):
            trees.rmdir()
    # Exact names only: a temporary file of a cut write stays, since its name proves nothing.
    for name in ("current", "current.tmp"):
        link = own / name
        if link.is_symlink() and Path(os.readlink(link)).parent == trees:
            link.unlink()
    for name in ("auto.off", "request.json", "installer.log", "auto.json", "auto.lock"):
        path = own / name
        if path.is_file() and not path.is_symlink():
            path.unlink()
    try:
        own.rmdir()
    except OSError:
        return [f"{own} was kept: it holds files that the updater did not write."]
    return []


def remove(home):
    """Delete the units, the verifier tag and what the updater wrote. Returns warnings for what was left."""
    load(home)
    not_enrolled = _refuse("not_enrolled", "This installation has no updater to remove.")
    if not os.path.isfile(folder(home) / "auto.json"):
        raise not_enrolled
    lock = _Lock(home)
    try:
        lock.acquire(timeout_s=0)
    except CommandError:
        raise _refuse("update_running", "The updater is working.", "Run aira update status, then retry.") from None
    try:
        state = load(home)
        if not state["verifier"]:
            raise not_enrolled
        if state["attempt"] or _journal(home):
            raise _refuse("update_open", "An update is not settled.", "Run aira update run, then retry.")
        if state["finish"] or state["recovery"]:
            raise _refuse("update_open", "Host work of an update is unfinished.", "Run aira update, then retry.")
        if os.path.lexists(folder(home) / "request.json"):
            raise _refuse("request_pending", "A request still waits for the updater.",
                          "Run aira update run, then retry.")
        if _overlaps(home, _running(home)):
            raise _refuse("unsafe_storage", "Data of this install lies inside its updater folder.",
                          "Move it out of the updater folder.")
        warnings = _drop_units(home, state)
        _docker(["image", "rm", VERIFIER_TAG + state["installId"]])
        return warnings + _delete_folder(home)
    finally:
        lock.release()


def on(home):
    state = load(home)
    _require_lingering()
    standalone = _standalone(home)
    if not (_own_link(home) and state["verifier"] if standalone else _current(home)):
        if standalone:
            return enrol(home)
        raise _refuse("not_enrolled", "This installation has no updater yet.", "Run aira update bootstrap.")
    _write_units(home, state)
    _enable(state)
    (folder(home) / "auto.off").unlink(missing_ok=True)


def off(home):
    """Pause. Recovery keeps running. Returns whether an update is under way."""
    try:
        load(home)
    except (CommandError, OSError, ValueError, TypeError, AttributeError) as err:
        # A newer state is left to the launcher that understands it. A damaged one must not keep updates running.
        if isinstance(err, CommandError) and err.code == "updater_newer":
            raise
    install.ensure_private_dir(folder(home))
    _write(folder(home) / "auto.off", {})
    lock = _Lock(home)
    try:
        lock.acquire(timeout_s=0)
    except CommandError:
        return True
    lock.release()
    return False


# --- Report ----------------------------------------------------------------------------------------------------------

def _next_command(home, state):
    """Always with --home: without it the command reaches the installation that AIRA_HOME or the locator names."""
    hold = _host_hold(state)
    if not hold:
        return None
    words = "status"
    if hold["reason"] in ("gap", "manual", "rejected") and hold["version"]:
        gap = hold["reason"] == "gap" or hold.get("gap")
        words = f"apply {hold['version']}" + (" --accept-gap" if gap else "")
    return f"aira update {words} --home {shlex.quote(str(home))}"


def status(home):
    """What the owner sees. Asks the local Docker and user manager; sends nothing."""
    state = load(home)
    unit = _unit(state) + ".timer"
    try:
        core = _running(home)
        installed = core["ref"].rpartition(":")[2] if core else None
        if core and _standalone(home):
            version = _image_version(core["imageId"])
            installed = "v" + version if version else None
    except CommandError:
        installed = None
    attempt, adopting = state["attempt"], state["adopting"]
    return {
        "installed": installed,
        "paused": os.path.lexists(folder(home) / "auto.off"),
        "timer": {"enabled": _systemctl("is-enabled", unit)[1] or "unknown",
                  "active": _systemctl("is-active", unit)[1] or "unknown"},
        "updater": (state["verifier"] or {}).get("version"),
        "lastRun": state["last"],
        "lastGoodCheck": state["lastCheck"],
        "attempt": attempt and {"version": attempt["version"],
                                "ageSeconds": max(0, int(time.time()) - attempt["startedAt"])},
        "unfinished": state["finish"] and state["finish"]["version"],
        "hold": _host_hold(state),
        "next": _next_command(home, state),
        "rejected": state["rejected"],
        "afterwards": state["afterwards"],
        "selfTestFailed": state.get("selfTest"),
        "adoption": adopting and {"version": adopting["version"], "tries": adopting.get("tries", 0),
                                  "gaveUp": adopting.get("tries", 0) >= TRIES},
    }


def on_status(home, warnings):
    """`aira status`: say when the updater waits or failed. Never fails status."""
    if not os.path.lexists(folder(home) / "auto.json"):
        return
    try:
        state = load(home)
    except (CommandError, OSError, ValueError) as exc:
        newer = isinstance(exc, CommandError) and exc.code == "updater_newer"
        warnings.append(exc.message if newer else "The updater state cannot be read; see aira update status.")
        return
    if _journal(home):
        warnings.append("An update is not settled; see aira update status.")
    elif _host_hold(state):
        warnings.append(f"Updates wait ({_host_hold(state)['reason']}); see aira update status.")


# --- Command ---------------------------------------------------------------------------------------------------------

def add_parsers(actions, globals_):
    helps = {"run": "The timer's entry: recover, else install the next release.",
             "status": "Show the timer, the last run and any hold.", "on": "Resume automatic updates.",
             "off": "Pause automatic updates.", "apply": "Install one release now.",
             "bootstrap": "Enrol a host-managed installation.",
             "remove": "Delete the updater of a standalone installation."}
    for name, text in helps.items():
        parser = actions.add_parser(name, help=text)
        globals_(parser, True)
        if name in ("apply", "bootstrap"):
            parser.add_argument("version")
        if name == "apply":
            parser.add_argument("--accept-gap", action="store_true", help="Go over a gap, or backwards.")
            parser.add_argument("--accept-photo-loss", action="store_true",
                                help="Accept that a photo route without a holding helper drops messages.")
        if name == "bootstrap":
            parser.add_argument("--digest", required=True, help="The digest verified on another machine.")


def _home(args):
    """The folder of an installation that this updater serves."""
    home, _ = install.resolve_home(args.home)
    manifest = install.read_manifest(home)
    if manifest and manifest.mode == "standalone":
        if manifest.management != "stable":
            raise _refuse("ci_managed", "CI manages this standalone installation.")
        if manifest.stage != "installed":
            raise _refuse("install_incomplete", "The standalone installation is not complete.", "Run aira setup.")
    elif not manifest and not install.looks_like_install(home):
        raise operational_error("not_installed", "No installation was selected.", "discover", "Select it with --home.")
    install._mode(home, manifest)
    install.check_owned(home, "installation")
    return home


def run(args, op):
    home = _home(args)
    command = args.update_command
    if command == "remove" and not _standalone(home):
        raise _refuse("capability_unavailable", "Only a standalone installation removes its updater this way.")
    if _standalone(home):
        if command == "bootstrap":
            raise _refuse("capability_unavailable", "A standalone installation has no bootstrap; run aira update on.")
        if command == "apply" and args.accept_photo_loss:
            raise _refuse("invalid_args", "A standalone installation takes no --accept-photo-loss.")
    warnings, last = [], None
    if command == "run":
        last = run_once(home)
    elif command == "apply":
        if args.accept_gap:
            warnings.append(GAP_WARNING)
            sys.stderr.write(GAP_WARNING + "\n")
        last = apply(home, args.version, args.accept_gap, args.accept_photo_loss)
    elif command == "bootstrap":
        last = bootstrap(home, args.version, args.digest)
        warnings.append("Automatic updates are paused; run aira update on when aira update status looks right.")
    elif command == "on":
        on(home)
    elif command == "remove":
        warnings.extend(remove(home))
    elif command == "off":
        if off(home):
            warnings.append("An update is under way; it finishes.")
        try:
            load(home)
        except CommandError as err:  # Paused all the same: a damaged state is not read again.
            result = ok_envelope("update", op, warnings=[*warnings, err.message])
            result["updater"] = {"paused": True}
            return result
    report = status(home)
    if last:
        report["result"] = {key: last.get(key) for key in ("result", "reason", "version")}
    failed = last and (last["result"] in ("rolled_back", "interrupted", "failed", "repair_required", "recovery_failed",
                                          "rollback_failed", "open")
                       or (command in ("apply", "bootstrap") and last["result"] != "deployed"))
    if failed:
        recovery = "Run aira update status."
        if command == "bootstrap" and last.get("reason") == "manual":
            # The `aira` on PATH may still be the release before the updater, which has no `apply`.
            launcher = shlex.quote(str(folder(home) / "current" / "aira"))
            command_line = _next_command(home, load(home)).replace("aira", launcher, 1)
            recovery = ("Only aira update apply approves a held release. Do what it asks, then run "
                        f"{command_line}")
        err = operational_error("update_not_installed",
                                f"The update did not complete: {last['result']} {last.get('reason') or ''}".strip(),
                                "update", recovery)
        result = error_envelope("update", op, err, warnings=warnings)
    else:
        result = ok_envelope("update", op, warnings=warnings)
    result["updater"] = report
    return result
