"""Opt-in update notices (docs/trd/deployment.md#update-notices).

A check reads release metadata over HTTPS and writes only ``notices.json``. It verifies no signature, and it never
pulls, restarts or changes anything else. Without that file only an explicit check sends a request.
"""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import random
import re
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from . import compose, install, launcher
from .result import CommandError, args_error, conflict_error, error_envelope, ok_envelope, operational_error

REGISTRY = "https://ghcr.io"
API = "https://api.github.com"
DOWNLOAD = "https://github.com"
ASSET_HOSTS = ("https://release-assets.githubusercontent.com", "https://objects.githubusercontent.com")
IMAGE = "ghcr.io/tolonglabs/aira"
REPOSITORY = "TolongLabs/AIRA"
TIMEOUT_S = 10  # one socket operation
TOTAL_S = 20  # every request of one check together, the name lookup included
PLATFORMS = ("linux/amd64", "linux/arm64")
FAILURES = ("offline", "unavailable", "malformed", "withdrawn", "mismatch")
LIMIT = 256 * 1024
DAY = 86400
OFFER_TTL = 7 * DAY
MAX_DELAY_DAYS = 7
SNOOZE_DAYS = (1, 7, 30)
STATE_NAME = "notices.json"
UNIT_PREFIX = "aira-notices-"
INDEX_TYPES = ("application/vnd.oci.image.index.v1+json", "application/vnd.docker.distribution.manifest.list.v2+json")

VERSION_RE = re.compile(r"v(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})")
COMMIT_RE = re.compile(r"[0-9a-f]{40}")
DIGEST_RE = re.compile(r"sha256:[0-9a-f]{64}")
RESULT_RE = re.compile(r"[a-z_]{1,40}")
TOKEN_RE = re.compile(r"[A-Za-z0-9._~+/=-]{1,4096}")


class _Failed(Exception):
    """A release answer that cannot be used. ``result`` is the recorded code; nothing from the answer is kept."""

    def __init__(self, result):
        super().__init__(result)
        self.result = result


def _now():
    return int(time.time())


def _runtime():
    return Path(__file__).resolve().parents[1]


def _iso(at):
    return datetime.fromtimestamp(at, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _match(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


# --- Release source -------------------------------------------------------------------------------------------------

def _bounded(work, deadline):
    """Run requests in a daemon thread. A name lookup or a slow drip cannot be interrupted, so past the deadline the
    thread is left behind: it writes nothing, and the process can still exit."""
    box = []

    def target():
        try:
            box.append((True, work()))
        except BaseException as exc:
            box.append((False, exc))

    thread = threading.Thread(target=target, daemon=True)
    thread.start()
    thread.join(max(0, deadline - time.monotonic()))
    if not box:
        raise _Failed("offline")
    done, value = box[0]
    if done:
        return value
    raise value


def _get(url, headers=None, redirect_to=()):
    """One GET with at most one redirect, to a listed origin only. No proxy, cookie or identifier."""
    allowed = (REGISTRY, API, DOWNLOAD)
    for _ in range(2):
        parts = urlsplit(url)
        if f"{parts.scheme}://{parts.netloc}" not in allowed:
            raise _Failed("malformed")
        kind = http.client.HTTPSConnection if parts.scheme == "https" else http.client.HTTPConnection
        connection, response = kind(parts.netloc, timeout=TIMEOUT_S), None
        try:
            connection.request("GET", parts.path + ("?" + parts.query if parts.query else ""),
                               headers={"User-Agent": "aira-cli", **(headers or {})})
            response = connection.getresponse()
            if response.status in (301, 302, 303, 307, 308) and redirect_to:
                url, headers, allowed = response.headers.get("Location", ""), None, redirect_to
                redirect_to = ()
                continue
            if response.status != 200:
                raise _Failed("not_found" if response.status == 404 else "unavailable")
            body = response.read(LIMIT + 1)
            if len(body) > LIMIT:
                raise _Failed("malformed")
            if response.length:
                raise _Failed("offline")
            return body
        except (OSError, http.client.HTTPException, ValueError):
            raise _Failed("offline") from None
        finally:
            if response:  # it owns the socket once the server announced the end of the connection
                response.close()
            connection.close()
    raise _Failed("malformed")


def _json(body):
    try:
        return json.loads(body)
    except (ValueError, RecursionError):
        raise _Failed("malformed") from None


def _released(url, headers=None, redirect_to=()):
    """A release or record that is not there was withdrawn (or is not complete yet)."""
    try:
        return _json(_get(url, headers, redirect_to))
    except _Failed as exc:
        raise _Failed("withdrawn") if exc.result == "not_found" else exc


def _fetch_release(arch):
    """The `stable` index and the latest release record must describe the same release everywhere they name it."""
    try:
        token = _json(_get(f"{REGISTRY}/token?service=ghcr.io&scope=repository:tolonglabs/aira:pull"))["token"]
        if not _match(TOKEN_RE, token):
            raise _Failed("malformed")
        raw = _get(f"{REGISTRY}/v2/tolonglabs/aira/manifests/stable",
                   {"Authorization": "Bearer " + token, "Accept": ", ".join(INDEX_TYPES)})
        index = _json(raw)
        digest = "sha256:" + hashlib.sha256(raw).hexdigest()
        children = {f"{m['platform']['os']}/{m['platform']['architecture']}": m["digest"] for m in index["manifests"]}
        if (index["mediaType"] not in INDEX_TYPES or len(index["manifests"]) != len(PLATFORMS)
                or set(children) != set(PLATFORMS) or f"linux/{arch}" not in children
                or not all(_match(DIGEST_RE, child) for child in children.values())):
            raise _Failed("malformed")

        latest = _released(f"{API}/repos/{REPOSITORY}/releases/latest", {"Accept": "application/vnd.github+json"})
        tag = latest["tag_name"]
        if latest["draft"] is not False or latest["prerelease"] is not False:
            raise _Failed("withdrawn")
        if not _match(VERSION_RE, tag):
            raise _Failed("malformed")
        record = _released(f"{DOWNLOAD}/{REPOSITORY}/releases/download/{tag}/release-record.json",
                           redirect_to=ASSET_HOSTS)
        commit = record["commit"]
        if not (_match(VERSION_RE, record["tag"]) and _match(VERSION_RE, "v" + record["version"])
                and _match(COMMIT_RE, commit) and _match(DIGEST_RE, record["digest"])):
            raise _Failed("malformed")
        # The shape that scripts/release/promote.ts writes. `tree`, `ciRun` and `ciAttempt` are not used here.
        minor = tag.rpartition(".")[0]
        expected = {
            "tag": tag, "version": tag[1:], "digest": digest, "platforms": children,
            "channels": [tag, minor, "stable"],
            "published": {"versionTag": digest, "release": {"tag": tag, "commit": commit},
                          "minorTag": {"tag": minor, "digest": digest}, "stable": digest},
        }
        if any(record[key] != value for key, value in expected.items()):
            raise _Failed("mismatch")
    except (KeyError, TypeError, AttributeError):
        raise _Failed("malformed") from None
    return {"version": tag, "commit": commit, "digest": digest}


def _version_of(commit, release):
    """The image names its commit only. Ask for the tag list just when the offered release is another commit.
    None means unknown, a failed request included."""
    if commit is None:
        return None
    if commit == release["commit"]:
        return release["version"]
    try:
        tags = _json(_get(f"{API}/repos/{REPOSITORY}/tags?per_page=100", {"Accept": "application/vnd.github+json"}))
        named = {(t["name"], t["commit"]["sha"]) for t in tags if _match(VERSION_RE, t["name"])}
    except (_Failed, KeyError, TypeError):
        return None
    if len(dict(named)) != len(named) or dict(named).get(release["version"], release["commit"]) != release["commit"]:
        raise _Failed("mismatch")
    found = [name for name, sha in named if sha == commit]
    return max(found, key=_order) if found else None


def _order(version):
    return tuple(int(part) for part in version[1:].split("."))


# --- State ----------------------------------------------------------------------------------------------------------

def _blank(manifest):
    return {"schemaVersion": 1, "installId": manifest.installId, "mode": "manual", "pin": None, "snoozeUntil": None,
            "lastCheck": None, "failures": 0, "notBefore": None, "offer": None, "installed": None}


def _valid(state, manifest):
    def optional(value, test):
        return value is None or test(value)

    def whole(value):
        return type(value) is int and 0 <= value < 2 ** 40

    def shape(value, **fields):
        return isinstance(value, dict) and set(value) == set(fields) and all(f(value[k]) for k, f in fields.items())

    return shape(
        state,
        schemaVersion=lambda v: type(v) is int and v == 1,
        installId=lambda v: manifest is not None and v == manifest.installId,
        mode=lambda v: v in ("manual", "timer", "on-use"),
        pin=lambda v: optional(v, lambda x: _match(VERSION_RE, x)),
        snoozeUntil=lambda v: optional(v, whole),
        lastCheck=lambda v: optional(v, lambda x: shape(x, at=whole, result=lambda r: _match(RESULT_RE, r))),
        failures=whole,
        notBefore=lambda v: optional(v, whole),
        offer=lambda v: optional(v, lambda x: shape(
            x, version=lambda y: _match(VERSION_RE, y), commit=lambda y: _match(COMMIT_RE, y),
            digest=lambda y: _match(DIGEST_RE, y), checkedAt=whole)),
        installed=lambda v: optional(v, lambda x: shape(
            x, imageId=lambda y: _match(DIGEST_RE, y), commit=lambda y: optional(y, lambda z: _match(COMMIT_RE, z)),
            version=lambda y: optional(y, lambda z: _match(VERSION_RE, z)))),
    )


def _read_state(home, manifest):
    """None without the file. Anything but the exact owned, private document is refused."""
    refused = conflict_error("config_invalid", "The update notice state is not valid.", stage="notices",
                             recovery="Run aira update notices off, then opt in again.")
    path = home / STATE_NAME
    if not os.path.lexists(path):
        return None
    try:
        state = json.loads(install.read_owned_text(path, 8192))
        valid = _valid(state, manifest)
    except (CommandError, OSError, ValueError, TypeError, RecursionError):
        raise refused from None
    if not valid:
        raise refused
    return state


def _write_state(home, state):
    install.atomic_write_text(home / STATE_NAME, json.dumps(state, indent=2, sort_keys=True) + "\n")


def _snoozed(state):
    # The upper bounds keep a skewed clock or an edited file from silencing notices for good.
    until = state["snoozeUntil"]
    return until is not None and _now() < until <= _now() + (max(SNOOZE_DAYS) + 1) * DAY


def _delayed(state):
    until = state["notBefore"]
    return until is not None and _now() < until <= _now() + (MAX_DELAY_DAYS + 1) * DAY


# --- Installation ---------------------------------------------------------------------------------------------------

def _refuse(code, message, recovery=""):
    return conflict_error(code, message, stage="notices", recovery=recovery)


def _standalone(home):
    """The saved facts that every change needs. No Docker call."""
    manifest = install.read_manifest(home)
    if manifest is None and not install.looks_like_install(home):
        raise operational_error("not_installed", "No installation was selected.", "notices", "Run aira setup.")
    if manifest is None or manifest.mode != "standalone":
        raise _refuse("legacy_install", "A legacy installation keeps its own updater; notices are not offered.")
    if manifest.management != "stable":
        raise _refuse("ci_managed", "CI manages this installation; notices are not offered.")
    if manifest.stage != "installed":
        raise _refuse("install_incomplete", "The installation is not complete.", "Run aira setup to complete it.")
    if manifest.uid != os.geteuid():
        raise _refuse("path_unwritable", "The install belongs to another user.", "Use the installation owner.")
    return manifest


def _docker_local():
    context = os.environ.get("DOCKER_CONTEXT")
    host = None if context else os.environ.get("DOCKER_HOST")
    if not host:
        argv = ["docker", "context", "inspect", "--format", '{{(index .Endpoints "docker").Host}}']
        code, host, _ = compose.run(argv + (["--", context] if context else []), timeout_s=10)
        if code != 0:
            raise compose.RunError("unreachable")
    return host.strip().startswith("unix://")


def _eligible(home):
    """(manifest, Docker is local). A non-local daemon is never asked about the installation."""
    manifest = _standalone(home)
    if os.path.lexists(home / "update.json"):
        raise _refuse("repair_required", "An unfinished update needs recovery.", "Run aira update.")
    install.check_native_host()
    try:
        if not _docker_local():
            return manifest, False
        install.check_native_platform()
        if compose.detect_project(home) not in (None, manifest.project):
            raise _refuse("install_ambiguous", "The observed Compose project differs from the manifest.")
        if not compose.service_running(compose.ps_entries(home, manifest.project)):
            raise _refuse("service_stopped", "The service is not running.", "Run aira setup to resume.")
        if compose.container_image_id(home, manifest.project) != manifest.imageId:
            raise _refuse("repair_required", "The running image differs from the committed image.", "Run aira doctor.")
    except compose.RunError:
        raise operational_error("docker_unreachable", "Docker state could not be verified.", "notices",
                                "Run aira doctor.") from None
    return manifest, True


def _image_facts(manifest, local):
    """(commit or None, repository digests) of the committed image; None when the local daemon did not say."""
    if not local or not manifest.imageId:
        return None
    try:
        code, out, _ = compose.run(["docker", "image", "inspect", "--format",
                                    "{{json .RepoDigests}}\n{{json .Config.Env}}", manifest.imageId], timeout_s=10)
        digests, env = (json.loads(line) for line in out.strip().split("\n"))
        commits = [e.partition("=")[2] for e in env if e.startswith("AIRA_BUILD_SHA=")]
        commit = commits[-1] if commits and COMMIT_RE.fullmatch(commits[-1]) else None
        digests = [d.partition("@")[2] for d in digests or [] if d.startswith(IMAGE + "@")]
        return (commit, digests) if code == 0 else None
    except (compose.RunError, ValueError, TypeError, AttributeError, RecursionError):
        return None


# --- Check ----------------------------------------------------------------------------------------------------------

def _busy(home):
    """Whether an update or another change holds the installation."""
    if os.path.lexists(home / "update.json"):
        return True
    lock = install.DeployLock(home)
    try:
        lock.acquire(timeout_s=0)
    except CommandError:
        return True
    lock.release()
    return False


class _CheckLock(install.DeployLock):
    """One check at a time. Its own file, so that a check never holds up an update while it waits for the network."""

    def __init__(self, home):
        super().__init__(home)
        self.path = home / "notices.lock"


def _due(state, mode):
    """Whether an unattended check of this mode should send its requests now."""
    if state is None or state["mode"] != mode or _snoozed(state) or _delayed(state):
        return False
    last = state["lastCheck"]
    return mode != "on-use" or not last or not 0 <= _now() - last["at"] < DAY


def _check(home, mode=None):
    """Check once and record the answer. ``mode`` marks an unattended run of that mode: it never raises for a refusal
    and never waits.

    Returns False when it stood aside for another operation, and then nothing was saved."""
    background = mode is not None
    if background:
        if _busy(home):
            return False
    else:
        _standalone(home)  # A folder that is not an eligible install gets no lock file.
    lock = _CheckLock(home)
    try:
        lock.acquire(**({"timeout_s": 0} if background else {}))
    except CommandError:
        if background:
            return False
        raise _refuse("check_running", "Another check is running.", "Retry in a moment.") from None
    try:
        return _checked(home, mode)
    finally:
        lock.release()


def _checked(home, mode):
    background = mode is not None
    before = release = version = commit = None
    try:
        manifest, local = _eligible(home)
        facts = _image_facts(manifest, local)
        commit = facts[0] if facts else None
        before = _read_state(home, manifest)
        # Opting out while Docker was asked stops the run before its first request.
        if background and not _due(before, mode):
            return True
        deadline = time.monotonic() + TOTAL_S
        arch = install.normalize_native_arch()
        release = _bounded(lambda: _fetch_release(arch), deadline)
        try:
            version = _bounded(lambda: _version_of(commit, release), deadline)
        except _Failed as exc:
            if exc.result == "mismatch":
                raise
        result = "ok"
    except _Failed as exc:
        result = "unavailable" if exc.result == "not_found" else exc.result
    except CommandError as exc:
        if not background:
            raise
        manifest, result = install.read_manifest(home), exc.code

    if os.path.lexists(home / "update.json"):
        return False
    lock = install.DeployLock(home)
    try:
        lock.acquire(timeout_s=0)
    except CommandError:
        return False
    try:
        state = _read_state(home, manifest)
        if background and (state is None or state["mode"] != mode):
            return True
        if before and state is None:  # `off` ran meanwhile, and an explicit check does not undo it either.
            return True
        state = state or _blank(manifest)
        state["lastCheck"] = {"at": _now(), "result": result}
        if result == "ok":
            cached = state["installed"]
            if cached and cached["imageId"] == manifest.imageId:  # A failed request forgets nothing about one image.
                commit, version = commit or cached["commit"], version or cached["version"]
            state.update(failures=0, notBefore=None, offer={**release, "checkedAt": _now()},
                         installed={"imageId": manifest.imageId, "commit": commit, "version": version})
        elif result in FAILURES:  # A refusal of the installation asked nothing, so it delays nothing.
            state["failures"] = min(state["failures"] + 1, 1000)
            days = min(2 ** min(state["failures"] - 1, 8), MAX_DELAY_DAYS)
            state["notBefore"] = _now() + days * DAY - random.randint(0, DAY // 2)
            if result in ("withdrawn", "mismatch"):
                state["offer"] = None
        _write_state(home, state)
    finally:
        lock.release()
    return True


# --- Schedule -------------------------------------------------------------------------------------------------------

def _unit_dir():
    return Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "systemd" / "user"


def _systemctl(*args):
    try:
        code, out, _ = compose.run(["systemctl", "--user", *args], timeout_s=20)
    except compose.RunError:
        return False, ""
    return code == 0, out


def _quote(value):
    """One ExecStart argument, with systemd's specifier and variable characters taken literally."""
    if not value.isprintable():
        raise _refuse("path_unwritable", "A path has characters a systemd unit cannot hold.")
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%").replace("$", "$$") + '"'


def _unit_home(service):
    """The install a service unit names, or None."""
    try:
        text = install.read_owned_text(service, 8192, private=False)
        line = next(x for x in text.splitlines() if x.startswith("ExecStart="))
        words = [w[1:-1] for w in re.findall(r'"(?:\\.|[^"\\])*"', line)]
        home = words[words.index("--home") + 1] if "--home" in words else None
    except (CommandError, OSError, ValueError, StopIteration, IndexError):
        return None
    if home is None:
        return None
    return Path(re.sub(r"\\(.)", r"\1", home).replace("%%", "%").replace("$$", "$"))


def _ours(service, home):
    """A unit may be removed or replaced only when its service file was read and names this folder, or a folder that
    is gone."""
    named = _unit_home(service)
    if named is None or named == home:
        return named is not None
    try:
        os.lstat(named)
    except (FileNotFoundError, NotADirectoryError):
        return True
    except OSError:
        pass  # a folder that cannot be looked up is not known to be gone
    return False


def _remove_units(home, manifest):
    """Remove this installation's units. Returns a warning for each one that was left in place."""
    folder = _unit_dir()
    if manifest:
        units = [UNIT_PREFIX + manifest.installId]
    else:  # The id is unknown: only our exact name form, and only a service that names this very folder.
        units = sorted(p.stem for p in folder.glob(UNIT_PREFIX + "*.service")
                       if re.fullmatch(UNIT_PREFIX + "[0-9a-f]{32}", p.stem) and _unit_home(p) == home)
    left, removed = [], False
    for unit in units:
        service, timer = folder / (unit + ".service"), folder / (unit + ".timer")
        if not (os.path.lexists(service) or os.path.lexists(timer)):
            continue
        if not _ours(service, home):
            left.append(f"The schedule {unit} was left: its service file could not be read or names another folder.")
            continue
        _systemctl("disable", "--now", unit + ".timer")
        for path in (timer, service, folder / "timers.target.wants" / timer.name):
            path.unlink(missing_ok=True)
        removed = True
    if removed:
        _systemctl("daemon-reload")
    return left


def _enroll(home, manifest):
    runtime = _runtime()
    if not (runtime / "runtime.json").is_file() or not (runtime / "aira").is_file():
        raise _refuse("launcher_required", "A timer needs the installed launcher.",
                      "Run ./aira setup to install it, then run the installed aira.")
    if not _systemctl("show-environment")[0]:
        raise _refuse("user_manager_unavailable", "No systemd user manager is reachable; nothing was enrolled.",
                      "Run aira update notices on --on-use to check during aira status instead.")
    # The stable launcher path follows later launcher upgrades.
    shim = launcher.bin_path()
    if not (launcher.is_our_shim(shim) and repr(str(runtime)) in shim.read_text(encoding="utf-8")):
        shim = runtime / "aira"
    unit = UNIT_PREFIX + manifest.installId
    folder = _unit_dir()
    service, timer = folder / (unit + ".service"), folder / (unit + ".timer")
    unsafe = _refuse("install_ambiguous", "A schedule with this installation id is unreadable or names another folder.",
                     "Run aira update notices off from the folder it names, or inspect the unit files.")
    found = {}
    if os.path.lexists(service) or os.path.lexists(timer):
        if not _ours(service, home):
            raise unsafe
        try:
            found = {p: install.read_owned_text(p, 8192, private=False) for p in (service, timer) if os.path.lexists(p)}
        except (CommandError, OSError, ValueError):
            raise unsafe from None
    command = " ".join(_quote(word) for word in (
        sys.executable, str(shim), "--home", str(home), "update", "notices", "check", "--scheduled",
        "--non-interactive", "--json"))
    folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    install.atomic_write_text(service, (
        "[Unit]\nDescription=AIRA update notice check\n\n"
        f"[Service]\nType=oneshot\nTimeoutStartSec=120\nExecStart={command}\n"))
    install.atomic_write_text(timer, (
        "[Unit]\nDescription=Daily AIRA update notice check\n\n"
        "[Timer]\nOnCalendar=daily\nRandomizedDelaySec=24h\nFixedRandomDelay=true\nPersistent=true\n\n"
        "[Install]\nWantedBy=timers.target\n"))
    if _systemctl("daemon-reload")[0] and _systemctl("enable", "--now", unit + ".timer")[0]:
        return
    if not found:
        _remove_units(home, manifest)
        raise _refuse("user_manager_unavailable", "The timer could not be enabled; nothing was enrolled.",
                      "Check systemctl --user, or run aira update notices on --on-use.")
    for path in (service, timer):
        if path in found:
            install.atomic_write_text(path, found[path])
        else:
            path.unlink(missing_ok=True)
    _systemctl("daemon-reload")
    raise _refuse("user_manager_unavailable", "The timer could not be reloaded; the earlier units were restored.",
                  "Check systemctl --user, then retry.")


# --- Report ---------------------------------------------------------------------------------------------------------

def _identity():
    runtime = _runtime()
    release, bundle = launcher.identity(runtime)
    return {"release": release, "bundle": bundle}


def _report(home, manifest, state):
    """What the owner sees. Reads the local image and the saved answer; sends nothing."""
    state = state or (_blank(manifest) if manifest else None)
    report = {"mode": "manual", "notice": "unknown", "reason": "not_checked", "launcher": _identity(),
              "installed": None, "offered": None,
              "channel": "stable", "source": f"{IMAGE}:stable and github.com/{REPOSITORY} releases",
              "lastCheck": None, "nextCheck": None, "pin": None, "snoozedUntil": None,
              "apply": "Run aira update: it backs up, restarts the service and rolls back on failure."}
    if manifest is None or manifest.mode != "standalone":
        return report
    try:
        local = _docker_local()
        unseen = "docker_unavailable" if local else "docker_not_local"
    except compose.RunError:
        local, unseen = False, "docker_unavailable"
    facts = _image_facts(manifest, local)
    commit, digests = facts or (None, [])
    offer, cached = state["offer"], state["installed"]
    same_image = bool(cached) and cached["imageId"] == manifest.imageId
    version = None
    if facts and same_image:
        commit, version = commit or cached["commit"], cached["version"]
    if offer and commit == offer["commit"]:
        version = offer["version"]
    report["installed"] = {"version": version, "commit": commit, "imageId": manifest.imageId}
    report.update(mode=state["mode"], pin=state["pin"])
    if state["lastCheck"]:
        report["lastCheck"] = {"at": _iso(state["lastCheck"]["at"]), "result": state["lastCheck"]["result"]}
    if _snoozed(state):
        report["snoozedUntil"] = _iso(state["snoozeUntil"])

    waits = [state["notBefore"]] if _delayed(state) else []
    waits += [state["snoozeUntil"]] if _snoozed(state) else []
    if state["mode"] == "on-use":
        waits += [state["lastCheck"]["at"] + DAY] if state["lastCheck"] else []
    if state["mode"] != "manual":
        after = max(waits, default=0)
        report["nextCheck"] = {"notBefore": _iso(after) if after > _now() else None, "timer": None}

    if not offer:
        if state["lastCheck"] and state["lastCheck"]["result"] != "ok":
            report["reason"] = state["lastCheck"]["result"]
        return report
    # Without a repository digest, nothing tells two images of one version apart.
    other = bool(digests) and offer["digest"] not in (*digests, manifest.imageId)
    report["offered"] = {
        "version": offer["version"], "commit": offer["commit"], "digest": offer["digest"],
        "checkedAt": _iso(offer["checkedAt"]), "signature": "not_checked",
        "sameVersionOtherImage": version == offer["version"] and other,
    }
    report["reason"] = None
    if not offer["checkedAt"] - 300 <= _now() <= offer["checkedAt"] + OFFER_TTL:
        report["notice"] = "expired"
    elif not facts:
        report["reason"] = unseen
    elif not same_image:
        report["reason"] = "image_changed"
    elif not version:
        report["reason"] = "version_unknown"
    elif offer["digest"] in (*digests, manifest.imageId) or _order(version) > _order(offer["version"]):
        report["notice"] = "none"
    elif version == offer["version"] and not other:
        report["reason"] = "image_unknown"
    elif state["pin"] and state["pin"] != offer["version"]:
        report["notice"] = "pinned"
    else:
        report["notice"] = "snoozed" if _snoozed(state) else "available"
    return report


def _sentence(report):
    offered = report["offered"]
    again = " with another image" if offered["sameVersionOtherImage"] else ""
    return (f"Release {offered['version']}{again} is available (signature not checked); "
            "see aira update notices status.")


def on_status(home, warnings):
    """`aira status`: add the notice, and in on-use mode check at most once a day. Never fails status."""
    if not os.path.lexists(home / STATE_NAME):
        return
    try:
        manifest = install.read_manifest(home)
        state = _read_state(home, manifest)
        if state is None:
            return
        if _due(state, "on-use"):
            _check(home, "on-use")
            state = _read_state(home, manifest)
        report = _report(home, manifest, state)
        if report["notice"] == "available":
            warnings.append(_sentence(report))
    except (CommandError, OSError, ValueError, RuntimeError, compose.RunError) as exc:
        code = exc.code if isinstance(exc, CommandError) else "notice_unavailable"
        warnings.append(code + ": the update notice could not be read; see aira update notices status.")


# --- Command --------------------------------------------------------------------------------------------------------

def add_parser(update_parser, globals_):
    actions = update_parser.add_subparsers(dest="update_command")
    parser = actions.add_parser("notices", help="Choose to be told about a new release. Never applies it.")
    globals_(parser, True)
    sub = parser.add_subparsers(dest="notices_command", required=True)
    entries = {name: sub.add_parser(name, help=text) for name, text in (
        ("status", "Show mode, installed and offered release, last result and next check."),
        ("on", "Opt in to one daily user timer."), ("off", "Remove this installation's schedule and state."),
        ("check", "Check now."), ("pin", "Offer no release other than this one."),
        ("snooze", "Hide the notice for some days."))}
    for entry in entries.values():
        globals_(entry, True)
    entries["on"].add_argument("--on-use", action="store_true", help="No timer: check during aira status.")
    entries["check"].add_argument("--scheduled", action="store_true", help="The run that the timer starts.")
    entries["pin"].add_argument("version", nargs="?")
    entries["pin"].add_argument("--clear", action="store_true")
    entries["snooze"].add_argument("days", type=int, choices=SNOOZE_DAYS)
    return actions


def _act(action, args, home):
    """Run one action. Returns (False when a check stood aside, warnings)."""
    if action == "off":
        try:
            manifest = install.read_manifest(home)
        except CommandError:
            manifest = None
        if manifest is None:  # No readable install: no lock file is made and no file in the folder is touched.
            warnings = _remove_units(home, None)
            if os.path.lexists(home / "install.json") and os.path.lexists(home / STATE_NAME):
                raise _refuse("opt_out_incomplete", "install.json could not be read, so notices.json was left.",
                              "Retry. If it still fails, delete notices.json in the install folder yourself.")
            return True, warnings
        with install.DeployLock(home):
            warnings = _remove_units(home, manifest)
            (home / STATE_NAME).unlink(missing_ok=True)
        return True, warnings
    elif action == "on":
        manifest, local = _eligible(home)
        if not local and not args.on_use:
            raise _refuse("docker_not_local", "The Docker context is not local; no timer was enrolled.",
                          "Run the CLI over SSH on that host, or use aira update notices on --on-use.")
        with install.DeployLock(home):
            state = _read_state(home, manifest) or _blank(manifest)
            warnings = []
            if args.on_use:
                warnings = _remove_units(home, manifest)
                state["mode"] = "on-use"
            else:
                _enroll(home, manifest)
                state["mode"] = "timer"
            _write_state(home, state)
        return True, warnings
    elif action in ("pin", "snooze"):
        if action == "pin" and (bool(args.version) == args.clear
                                or (args.version and not _match(VERSION_RE, args.version))):
            raise args_error("Give one version as vX.Y.Z, or --clear.")
        manifest = _standalone(home)
        with install.DeployLock(home):
            state = _read_state(home, manifest) or _blank(manifest)
            if action == "pin":
                state["pin"] = None if args.clear else args.version
            else:
                state["snoozeUntil"] = _now() + args.days * DAY
            _write_state(home, state)
    elif action == "check" and args.scheduled:
        # Read first: without the opt-in there is nothing to do, and no lock file is made.
        if (home / "install.json").is_file() and _due(_read_state(home, install.read_manifest(home)), "timer"):
            return _check(home, "timer"), []
    elif action == "check":
        return _check(home), []
    return True, []


def run(args, op):
    if args.image:
        raise args_error("--image belongs to aira update only.")
    home, _ = install.resolve_home(args.home)
    action = args.notices_command
    ran, warnings = _act(action, args, home)
    try:
        manifest = install.read_manifest(home)
    except CommandError:
        if action != "off":
            raise
        manifest = None
    state = _read_state(home, manifest) if manifest and manifest.mode == "standalone" else None
    report = _report(home, manifest, state)
    report["busy"] = not ran
    if not ran:
        warnings.append("An update or another check holds the installation; nothing was saved.")
    if report["mode"] == "timer":
        unit = UNIT_PREFIX + manifest.installId + ".timer"
        if not (_unit_dir() / unit).is_file():
            warnings.append("The timer is missing; run aira update notices on.")
        ok, out = _systemctl("show", unit, "--property=NextElapseUSecRealtime")
        value = out.strip().partition("=")[2]
        if ok and re.fullmatch(r"[A-Za-z0-9 :+-]{1,64}", value):
            report["nextCheck"]["timer"] = value
        try:
            _, linger, _ = compose.run(["loginctl", "show-user", str(os.geteuid()), "--property=Linger"], timeout_s=5)
        except compose.RunError:
            linger = ""
        if linger.strip() != "Linger=yes":
            warnings.append("The timer runs only while you are logged in; lingering was not changed.")
    if report["notice"] == "available":
        warnings.append(_sentence(report))
    blank = dict.fromkeys(("installation", "service", "persistence", "configuration", "hermes", "chatbot"))
    blank["installation"] = "installed" if manifest else "not_installed"
    last = report["lastCheck"]
    if action == "check" and not args.scheduled and ran and last and last["result"] != "ok":
        error = operational_error(
            "metadata_unavailable", f"The release could not be checked ({last['result']}); nothing changed.",
            "notices", "Retry later; aira update is not affected.", retryable=True)
        result = error_envelope("update", op, error, blank, warnings=warnings)
    else:
        result = ok_envelope("update", op, blank, warnings=warnings)
    result["notices"] = report
    return result
