"""Host lifecycle of the managed WhatsApp runtime (docs/trd/whatsapp-runtime.md#host-commands)."""

from __future__ import annotations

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

from . import compose, install, operations, update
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
TEMP_NAME = re.compile(r"^\.(?:compose\.yml|runtime\.json)\.[A-Za-z0-9_]+$")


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
    except compose.RunError as exc:
        _discard_container(name)
        raise operational_error("docker_unreachable", "The image could not be read.", "plan",
                                "Run aira doctor, then retry.", retryable=True) from exc
    try:
        value = json.loads(raw)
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


def _conflict(message="The WhatsApp runtime directory or project has foreign content."):
    return conflict_error("whatsapp_state_conflict", message,
                          recovery="Move the foreign content aside, then repeat the command.")


def _owned(path, kind, mode=None):
    """lstat an expected entry; refuse symlinks, foreign owners, other types and wider modes."""
    info = path.lstat()
    expected = stat.S_ISDIR if kind == "dir" else stat.S_ISREG
    if not expected(info.st_mode) or info.st_uid != os.geteuid() or (
            mode is not None and stat.S_IMODE(info.st_mode) != mode):
        raise _conflict()
    return info


def _stage_prefix(manifest):
    return f".stage-{manifest.installId}-"


def _refuse_mounts(root):
    """A mount below our directory can expose files that are not ours to delete."""
    base = os.path.realpath(root)
    try:
        lines = Path("/proc/self/mountinfo").read_text(encoding="utf-8", errors="surrogateescape").splitlines()
    except OSError as exc:
        raise _conflict("The mounts of the WhatsApp runtime directory could not be verified.") from exc
    for line in lines:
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
    for entry in os.scandir(root):
        path = Path(entry.path)
        info = entry.stat(follow_symlinks=False)
        if info.st_uid != os.geteuid():
            raise _conflict()
        if stat.S_ISDIR(info.st_mode):
            _check_tree(path, links_below)
        elif stat.S_ISLNK(info.st_mode):
            if links_below is None or links_below not in path.parents:
                raise _conflict()
        elif not stat.S_ISREG(info.st_mode):
            raise _conflict()


def read_receipt(home, manifest):
    path = home / "whatsapp" / "runtime.json"
    if not os.path.lexists(path):
        return None
    _owned(path, "file", 0o600)
    try:
        value = json.loads(install.read_owned_text(path, 4096))
        valid = (
            set(value) == {"schemaVersion", "installId", "bundleId", "imageId", "treeId", "stage"}
            and value["schemaVersion"] == 1 and value["installId"] == manifest.installId
            and HEX64.fullmatch(value["bundleId"]) and HEX64.fullmatch(value["treeId"])
            and install.DIGEST_RE.fullmatch(value["imageId"])
            and value["stage"] in ("prepared", "installed")
        )
    except (ValueError, KeyError, TypeError):
        valid = False
    if not valid:
        raise _conflict("The WhatsApp host receipt does not belong to this installation.")
    return value


def scan(home, manifest, bundle=None):
    """Read-only ownership check of <home>/whatsapp. Returns the host receipt or None."""
    root = home / "whatsapp"
    if not os.path.lexists(root):
        return None
    _owned(root, "dir", 0o700)
    _refuse_mounts(root)
    receipt = read_receipt(home, manifest)
    for entry in root.iterdir():
        name = entry.name
        if name == "runtime":
            _owned(entry, "dir", 0o700)
            for item in entry.iterdir():
                if not HEX64.fullmatch(item.name):
                    raise _conflict()
                _owned(item, "dir", 0o700)
                _check_tree(item, links_below=item / "node_modules")
                # Without a receipt the directory must prove it is ours. Removal has no registry to compare with.
                if receipt is None and not (
                        all((item / n).is_file() for n in REQUIRED_FILES) if bundle is None
                        else item.name == bundle["id"] and _verified(item, bundle)):
                    raise _conflict()
        elif name.startswith(_stage_prefix(manifest)):
            _owned(entry, "dir", 0o700)
            _check_tree(entry, links_below=entry / "node_modules")
        elif TEMP_NAME.fullmatch(name):
            _owned(entry, "file")
        elif receipt and name == "session":
            _owned(entry, "dir", 0o700)
            _check_tree(entry)
        elif receipt and name in ("compose.yml", "runtime.json"):
            _owned(entry, "file", 0o600)
        else:
            raise _conflict()
    return receipt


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
    argv = ["docker", "compose", "--project-directory", str(root)]
    if (root / "compose.yml").is_file():
        argv += ["-f", str(root / "compose.yml")]
    return _docker(argv + ["--project-name", project] + args)


def containers(home, manifest, receipt):
    """Entries of the runtime's project, after proving the project is ours."""
    project = project_name(manifest)
    try:
        found = [p for p in compose.projects() if p.get("Name") == project]
    except compose.RunError as exc:
        raise operational_error("docker_unreachable", "Docker state could not be verified.", "plan",
                                "Run aira doctor, then retry.", retryable=True) from exc
    if not found:
        return []
    expected = str(home / "whatsapp" / "compose.yml")
    if receipt is None or any(str(p.get("ConfigFiles", "")) != expected for p in found):
        raise _conflict()
    code, out, _ = _compose(home, project, ["ps", "--all", "--format", "json"])
    if code != 0:
        raise operational_error("docker_unreachable", "Docker state could not be verified.", "plan", retryable=True)
    entries = [e for e in compose._json_entries(out) if isinstance(e, dict)]
    if any(e.get("Service") != "whatsapp" for e in entries):
        raise _conflict()
    return entries


def _container_image(entries):
    """The image the one runtime container was created from, or None when that is not provable."""
    if len(entries) != 1:
        return None
    cid = entries[0].get("ID")
    if not isinstance(cid, str) or not re.fullmatch(r"[0-9a-f]{12,64}", cid):
        return None
    code, out, _ = _docker(["docker", "inspect", "--format", "{{.Image}}", cid], 20)
    return out.strip() if code == 0 and install.DIGEST_RE.fullmatch(out.strip()) else None


def _container_current(entries, image_id):
    return compose.service_running(entries) and _container_image(entries) == image_id


def render_compose(repo_root, home, manifest, bundle_id, tree, image_id):
    try:
        text = _template(repo_root).read_text(encoding="utf-8")
    except OSError as exc:
        raise operational_error("config_invalid", "The runtime template is unavailable.", "plan") from exc
    values = {
        "IMAGE": image_id, "USER": f"{manifest.uid}:{manifest.gid}", "BUNDLE_ID": bundle_id,
        "TREE_ID": tree,
        "BUNDLE": str(home / "whatsapp" / "runtime" / bundle_id), "SESSION": str(home / "whatsapp" / "session"),
        "TOKEN": str(home / "data" / "standalone" / "whatsapp-link.token"),
        "NETWORK": manifest.project + "_default",
    }
    # JSON strings are YAML strings; `$$` keeps Compose from interpolating a path.
    return re.sub(r"'@([A-Z_]+)@'(?=\n)", lambda m: json.dumps(values[m.group(1)]).replace("$", "$$"), text)


def _hermes_route(home, report):
    """Fail closed: only an absent or exactly disconnected receipt proves there is no attachment."""
    if report["state"].get("hermes") == "connected" or report.get("hermesRoute"):
        return True
    private = home / "data" / "standalone"
    try:
        value = json.loads(install.read_owned_text(private / "hermes.json", 4096))
    except FileNotFoundError:
        return os.path.lexists(private / "attach-host.json")
    except (CommandError, OSError, ValueError):
        return True
    return value != {"schemaVersion": 1, "state": "disconnected"}


def plan(args, home, manifest):
    """Every refusal of the contract's table, with no write."""
    required = conflict_error("standalone_required", "A healthy standalone installation is required.",
                              recovery="Run aira setup, then aira doctor.")
    if not manifest or manifest.mode != "standalone" or manifest.stage != "installed":
        raise required
    install.check_native_platform()
    report = install.observe(home, manifest)
    if report["state"]["service"] != "running" or report["state"]["installation"] != "installed":
        raise required
    if os.path.lexists(home / "update.json"):
        raise conflict_error("repair_required", "An unfinished update needs recovery.", recovery="Run aira update.")
    if manifest.uid != os.geteuid() or manifest.gid != os.getegid():
        raise conflict_error("path_unwritable", "The install belongs to another user.",
                             recovery="Use the installation owner.")
    try:
        label = update._docker_label(manifest.imageId, IMAGE_LABEL)
    except compose.RunError as exc:
        raise operational_error("docker_unreachable", "The image could not be inspected.", "plan") from exc
    if label != "1":
        raise prereq_error("image_unsupported", "The installed image has no managed WhatsApp runtime.",
                           "Run aira update to a release that includes it.")
    if shutil.disk_usage(home).free < MIN_FREE_BYTES:
        raise prereq_error("disk_space", "At least 1 GiB of free space is needed at the installation.",
                           "Free disk space and retry.")
    if _hermes_route(home, report):
        raise conflict_error("hermes_route_active", "An attached Hermes route exists.",
                             recovery="Disconnect the Hermes profile first. One installation uses one of the two.")
    token = home / "data" / "standalone" / "whatsapp-link.token"
    try:
        info = token.lstat()
        usable = stat.S_ISREG(info.st_mode) and info.st_uid == os.geteuid() and stat.S_IMODE(info.st_mode) == 0o600
    except OSError:
        usable = False
    if not usable:
        # A missing bind source would otherwise be created by Docker as a root-owned directory.
        raise conflict_error("standalone_required", "The core has not provided a private link credential.",
                             recovery="Run aira doctor and check the installed release.")
    try:
        tokens = [(token.parent / name).read_bytes().strip()
                  for name in ("whatsapp-link.token", "owner.token", "gateway.token")]
    except OSError as exc:
        raise conflict_error("standalone_required", "The core's private credentials could not be compared.",
                             recovery="Run aira doctor.") from exc
    if len(set(tokens)) != len(tokens):
        raise conflict_error("standalone_required", "The link credential is not separate from the other credentials.",
                             recovery="Restore the private state from a backup.")
    if any(c in str(home) for c in ',"\r\n'):
        raise conflict_error("path_unwritable", "The install path cannot be mounted safely.")
    bundle = load_bundle(manifest.imageId)
    receipt = scan(home, manifest, bundle)
    entries = containers(home, manifest, receipt)
    root = home / "whatsapp"
    published = root / "runtime" / bundle["id"]
    # Only the receipt of this very bundle proves what was installed. Anything else is built again.
    present = bool(os.path.lexists(published) and receipt and receipt["bundleId"] == bundle["id"])
    if present and not (_verified(published, bundle) and tree_id(published) == receipt["treeId"]):
        raise operational_error("artifact_invalid", "The published bridge bundle differs from the registry.", "verify",
                                "Run aira whatsapp remove --apply, then prepare again.")
    unchanged = bool(
        present and receipt == _receipt(manifest, bundle, receipt["treeId"], "installed")
        and os.path.lexists(root / "session")
        and os.path.lexists(root / "compose.yml")
        and (root / "compose.yml").read_text(encoding="utf-8")
        == render_compose(args.repo_root, home, manifest, bundle["id"], receipt["treeId"], manifest.imageId)
        and _container_current(entries, manifest.imageId))
    return {"report": report, "bundle": bundle, "treeId": receipt["treeId"] if present else None,
            "repoRoot": args.repo_root, "unchanged": unchanged}


def _receipt(manifest, bundle, tree, stage):
    return {"schemaVersion": 1, "installId": manifest.installId, "bundleId": bundle["id"],
            "imageId": manifest.imageId, "treeId": tree, "stage": stage}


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
    if code != 0:
        if "EINTEGRITY" in out + stderr:
            raise operational_error("artifact_invalid", "A package fails its integrity value.", "packages")
        raise operational_error("package_install_failed", "The bridge packages could not be installed.", "packages",
                                "Check registry access and disk space, then repeat.", retryable=True)


def _fsync_tree(root):
    for directory, _, files in os.walk(root):
        for name in files:
            path = os.path.join(directory, name)
            if not os.path.islink(path):
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
                try:
                    os.fsync(fd)
                finally:
                    os.close(fd)
        install.fsync_dir(directory)


def _publish(manifest, bundle, root):
    runtime = root / "runtime"
    install.ensure_private_dir(root)
    install.ensure_private_dir(runtime)
    staging = Path(tempfile.mkdtemp(prefix=_stage_prefix(manifest), dir=root))
    try:
        progress("Downloading the pinned bridge files.")
        _fetch(bundle, staging)
        progress("Installing the locked packages.")
        _install_packages(manifest, staging)
        if not _verified(staging, bundle):
            raise operational_error("artifact_invalid", "The staged bundle differs from the registry.", "verify")
        _check_tree(staging, links_below=staging / "node_modules")
        tree = tree_id(staging)
        _fsync_tree(staging)
        published = runtime / bundle["id"]
        if os.path.lexists(published):
            shutil.rmtree(published)
        staging.rename(published)
        install.fsync_dir(runtime)
        install.fsync_dir(root)
        return tree
    finally:
        if os.path.lexists(staging):
            shutil.rmtree(staging)


def apply(home, manifest, planned):
    """Carry out a plan made under the deployment lock."""
    if planned["unchanged"]:
        return
    root, bundle = home / "whatsapp", planned["bundle"]
    if os.path.lexists(root):
        for entry in root.iterdir():
            if entry.name.startswith(_stage_prefix(manifest)):
                shutil.rmtree(entry)
    tree = planned["treeId"] or _publish(manifest, bundle, root)
    rendered = render_compose(planned["repoRoot"], home, manifest, bundle["id"], tree, manifest.imageId)

    def write_receipt(stage):
        install.atomic_write_text(root / "runtime.json",
                                  json.dumps(_receipt(manifest, bundle, tree, stage), sort_keys=True) + "\n")

    # The receipt comes first after publication, so any interruption from here reads as `prepared`.
    write_receipt("prepared")
    install.atomic_write_text(root / "compose.yml", rendered)
    install.ensure_private_dir(root / "session")
    progress("Starting the WhatsApp runtime.")
    code, _, _ = _compose(home, project_name(manifest), ["up", "-d", "--pull", "never"])
    if code != 0 or not _container_current(containers(home, manifest, read_receipt(home, manifest)), manifest.imageId):
        raise operational_error("service_start_failed", "The WhatsApp runtime did not start.", "start",
                                "Run aira doctor, then repeat aira whatsapp prepare --apply.", retryable=True)
    write_receipt("installed")


def remove(home, manifest, entries):
    root = home / "whatsapp"
    project = project_name(manifest)
    if entries:
        code, _, _ = _compose(home, project, ["down"])
        if code != 0 or containers(home, manifest, read_receipt(home, manifest)):
            raise operational_error("service_stop_failed", "The WhatsApp runtime could not be removed.", "remove",
                                    "Run aira doctor, then repeat.", retryable=True)
    if not os.path.lexists(root):
        return
    # The receipt goes last, so an interrupted removal stays provably ours.
    for entry in sorted(root.iterdir(), key=lambda p: p.name == "runtime.json"):
        if entry.is_dir() and not entry.is_symlink():
            shutil.rmtree(entry)
        else:
            entry.unlink()
    root.rmdir()
    install.fsync_dir(home)


def core_state(home, report):
    """Allow-listed fields only; the answer also holds the linked account."""
    unavailable = {"state": "unavailable", "reason": None, "online": None}
    dashboard = report.get("dashboard")
    if report.get("mode") != "standalone" or report["state"]["service"] != "running" or not dashboard:
        return unavailable
    token = install.read_owner_token(home / "data" / "standalone" / "owner.token")
    status, body, _ = compose.http_get_json(
        f"http://127.0.0.1:{dashboard['sitePort']}/owner-api/core/whatsapp", 5, {"X-TolongAI-Token": token})
    if status != 200 or not isinstance(body, dict) or body.get("state") not in CORE_STATES:
        return unavailable
    online = body.get("online")
    return {"state": body["state"], "reason": body.get("reason") if body.get("reason") in CORE_REASONS else None,
            "online": online if type(online) is bool else None}


def _status(home, manifest):
    receipt = scan(home, manifest) if manifest and os.path.lexists(home / "whatsapp" / "runtime.json") else None
    container, image = "absent", None
    if receipt:
        entries = containers(home, manifest, receipt)
        if entries:
            container = "running" if compose.service_running(entries) else "stopped"
            image = _container_image(entries)
    report = install.observe(home, manifest)
    return report, {
        "stage": receipt["stage"] if receipt else "absent", "container": container,
        "bundleId": receipt["bundleId"] if receipt else None, "imageId": image,
        "imageCurrent": image == manifest.imageId if image else None,
        "core": core_state(home, report),
    }


def _confirm(args, prompt, detail):
    if args.yes:
        return
    sys.stderr.write(json.dumps(detail, indent=2, sort_keys=True) + f"\n{prompt} [y/N] ")
    sys.stderr.flush()
    if sys.stdin.readline().strip().lower() not in ("yes", "y"):
        raise conflict_error("whatsapp_declined", "No change was made.")


def _run(args, home, manifest):
    action = args.whatsapp_command
    if action == "status":
        report, detail = _status(home, manifest)
        return report, detail
    if action == "prepare":
        planned = plan(args, home, manifest)
        detail = _detail(home, manifest, planned, False)
        if args.apply:
            if not planned["unchanged"]:
                _confirm(args, "Prepare and start the WhatsApp runtime?", detail)
            with install.DeployLock(home):
                manifest = install.read_manifest(home)
                planned = plan(args, home, manifest)
                detail = _detail(home, manifest, planned, True)
                apply(home, manifest, planned)
        return planned["report"], detail

    if not manifest or manifest.mode != "standalone":
        raise conflict_error("standalone_required", "This is not a standalone installation.")

    def inventory():
        # Another daemon would show no container, and the files of a running one would go.
        install.check_native_platform()
        receipt = scan(home, manifest)
        entries = containers(home, manifest, receipt)
        root = home / "whatsapp"
        return entries, {
            "applied": False, "directory": str(root), "project": project_name(manifest) if entries else None,
            "paths": sorted(str(p) for p in root.iterdir()) if os.path.lexists(root) else [],
        }

    entries, detail = inventory()
    if args.apply and (entries or os.path.lexists(home / "whatsapp")):
        _confirm(args, "Remove the WhatsApp runtime and delete its session?", detail)
        with install.DeployLock(home):
            manifest = install.read_manifest(home)
            entries, detail = inventory()
            remove(home, manifest, entries)
    detail["applied"] = bool(args.apply)
    return install.observe(home, manifest), detail


def run_whatsapp(args, op):
    timer = operations.Timer()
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
    if not args.json:
        sys.stdout.write("whatsapp: " + json.dumps(detail, indent=2, sort_keys=True) + "\n")
    operations.log_event("cli", op, args.whatsapp_command, "ok", "ok", duration_ms=timer.elapsed_ms())
    return result
