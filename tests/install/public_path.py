#!/usr/bin/env python3
"""What a new user gets from the PUBLIC release (docs/trd/deployment.md#public-installation-path).

smoke.py tests a locally loaded candidate. This command clones a published tag, pulls the public image
anonymously and drives the released launcher in an isolated HOME. Standard library and host Docker only.

It needs Docker to itself and creates installations under --work. It removes only its own containers, networks
and volumes, and removes images only when the run started on a machine without any AIRA image. The work directory
is left behind and holds private install data.
The report and the log hold fixed codes and allowlisted values only.
Exit 0 when every stage passed, 1 on any failure, 2 when a stage was blocked and none failed.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform
import pty
import re
import select
import signal
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parent))

import smoke  # noqa: E402
from public_rules import (  # noqa: E402
    TAG_RE, Blocked, Fail, Stop, check_guide, clone_branches, compare_digests, expect, guide_commands, minor_tag, note,
    previous_release, quick_start, safe, unreleased,
)

REPO_ROOT = Path(__file__).resolve().parents[2]
GIT_URL = "https://github.com/TolongLabs/AIRA.git"
API = "https://api.github.com/repos/TolongLabs/AIRA/releases"
REGISTRY = "ghcr.io"
NAME = "tolonglabs/aira"
IMAGE = f"{REGISTRY}/{NAME}"
STAGES = ("inputs", "guide", "setup", "sign-in", "stopped", "upgrade", "failed-probe", "interrupted", "teardown")
PROJECT_RE = re.compile(r"^aira-[0-9a-f]{16}$")
INSTALL_ID_RE = re.compile(r"^[0-9a-f]{32}$")
FIXTURE_LABEL = "io.tolonglabs.aira.public-path"
# What a release, a launcher or this check puts on a machine.
AIRA_REFS = (IMAGE + ":", IMAGE + "@", "aira-standalone-", "aira-public-path-")
INDEX_TYPES = ("application/vnd.oci.image.index.v1+json, " "application/vnd.docker.distribution.manifest.list.v2+json")
NET_TIMEOUT_S = 30
CLI_TIMEOUT_S = 120
SETUP_TIMEOUT_S = 600
UPDATE_TIMEOUT_S = 420
DEADLINE_S = 1500
TEARDOWN_S = 180
# The tagged release's own parser says which documented commands exist.
PARSE_SNIPPET = """
import contextlib, io, json, sys
sys.path.insert(0, sys.argv[1])
from cli.main import build_parser
verdicts = []
for argv in json.loads(sys.argv[2]):
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            build_parser().parse_args(argv)
            verdicts.append(True)
        except SystemExit as stop:
            # Help exits before the rest is judged, so only words may precede it.
            help_only = argv[-1] in ("--help", "--version") and not any(w.startswith("-") for w in argv[:-1])
            verdicts.append(stop.code == 0 and help_only)
        except Exception:
            verdicts.append(False)
print(json.dumps(verdicts))
"""
# The released launcher builds its own runtime from the clone, into a HOME of its own.
RUNTIME_SNIPPET = """
import sys
sys.path.insert(0, sys.argv[1] + "/deploy")
from cli.launcher import install_runtime
install_runtime(sys.argv[1])
"""


def create_report(path: Path) -> int:
    """A new private file; an existing file or a symlink is refused."""
    return os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)


def inside_checkout(path: Path) -> bool:
    """The released launcher searches its ancestors for a checkout and would install that runtime."""
    return any((parent / "deploy" / "cli" / "main.py").is_file() for parent in (path, *path.parents))


def exit_code(rows: list[dict]) -> int:
    results = {row.get("stage"): row.get("result") for row in rows}
    if any(result == "fail" for result in results.values()):
        return 1
    if any(results.get(stage) != "pass" for stage in STAGES):
        return 2
    return 0


class Run:
    def __init__(self, work: Path, release: str | None, previous: str | None, allow_existing: bool = False):
        self.work, self.release, self.previous = work, release, previous
        self.allow_existing = allow_existing
        self.id = uuid.uuid4().hex[:12]
        self.deadline = time.monotonic() + DEADLINE_S
        self.secrets: list[str] = []
        self.outputs: list[str] = []
        self.ctx: dict = {}
        self.facts: dict = {}
        self.rows: list[dict] = []
        # None until the run may create something; True when it started without any AIRA image.
        self.clean: bool | None = None
        # Reference to image ID, for what appeared through one of this run's own actions.
        self.owned: dict[str, str] = {}
        self.interrupted_by_user = self.signalled = False

    # Processes and network.

    def env(self, home: str = "home") -> dict[str, str]:
        return {"HOME": str(self.work / home), "PATH": "/usr/local/bin:/usr/bin:/bin",
                "LANG": "C.UTF-8", "TERM": "dumb"}

    def timeout(self, cap: float) -> float:
        if self.interrupted_by_user:
            raise Blocked("interrupted")
        left = self.deadline - time.monotonic()
        if left <= 1:
            raise Fail("time_budget_exhausted")
        return min(cap, left)

    def run(self, argv, cap=CLI_TIMEOUT_S, home="home", cwd=None, check=None, error=Fail):
        limit = self.timeout(cap)
        try:
            proc = subprocess.Popen(argv, env=self.env(home), cwd=cwd or self.work, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                    errors="replace", start_new_session=True)
        except OSError as exc:
            raise Blocked("command_missing") from exc
        try:
            out, err = proc.communicate(timeout=limit)
        except BaseException as exc:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate()
            if isinstance(exc, subprocess.TimeoutExpired):
                raise error("command_timeout", command=check, seconds=round(limit)) from None
            raise
        if check and proc.returncode != 0:
            raise error("command_failed", command=check, exit=proc.returncode)
        return proc.returncode, out, err

    def docker(self, *args, cap=60, check=True, error=Fail) -> str:
        code, out, _ = self.run(["docker", *args], cap, check=f"docker_{args[0]}" if check else None, error=error)
        return out.strip() if code == 0 else ""

    def fetch(self, url: str, headers: dict | None = None):
        request = urllib.request.Request(url, headers={"User-Agent": "aira-public-path", **(headers or {})})
        try:
            with urllib.request.urlopen(request, timeout=self.timeout(NET_TIMEOUT_S)) as response:
                return response.read(2 * 1024 * 1024), response.headers
        except urllib.error.HTTPError as exc:
            raise (Fail if exc.code == 404 else Blocked)("http_error", status=exc.code) from exc
        except (OSError, ValueError) as exc:
            raise Blocked("network_unavailable") from exc

    def cli(self, launcher, args, home="home", cap=CLI_TIMEOUT_S, cwd=None):
        """One launcher call with --json: exit code and envelope."""
        code, out, err = self.run([str(launcher), "--non-interactive", "--json", *args], cap, home, cwd)
        self.outputs.extend([out, err])
        return code, self.envelope(out, code, args[0])

    def envelope(self, out: str, code: int, command: str) -> dict:
        try:
            value = json.loads(out)
            assert value["schemaVersion"] == 1
        except (ValueError, KeyError, TypeError, AssertionError):
            raise Fail("no_result_envelope", command=command, exit=code) from None
        return value

    def expect_ok(self, launcher, args, home="home", cap=CLI_TIMEOUT_S, cwd=None, service="running") -> dict:
        code, envelope = self.cli(launcher, args, home, cap, cwd)
        expect(args[0], code, envelope, service=service)
        return envelope

    def setup_service(self, launcher, args, home="home", cwd=None) -> tuple[dict, bool]:
        """`aira setup`: a host without Docker at boot still leaves a running service to examine."""
        code, envelope = self.cli(launcher, ["setup", *args], home, SETUP_TIMEOUT_S, cwd)
        degraded = (envelope.get("error") or {}).get("code") == "persistence_degraded"
        expect("setup", code, envelope, exit=int(degraded), error="persistence_degraded" if degraded else None,
               service="running")
        return envelope, degraded

    def need(self, *keys):
        missing = [key for key in keys if key not in self.ctx]
        if missing:
            raise Blocked("earlier_stage_missing", needs=missing)

    # Installation observation.

    def launcher(self, home="home") -> Path:
        return self.work / home / ".local" / "bin" / "aira"

    def install_dir(self, home="home") -> Path:
        return self.work / home / "aira"

    def manifest(self, home="home") -> dict:
        return json.loads((self.install_dir(home) / "install.json").read_text(encoding="utf-8"))

    def container(self, home="home") -> dict:
        project = self.manifest(home)["project"]
        if not PROJECT_RE.fullmatch(project):
            raise Fail("unexpected_project_name")
        ids = self.docker("ps", "-aq", "--no-trunc", "--filter", f"label=com.docker.compose.project={project}").split()
        if len(ids) != 1:
            raise Fail("container_count", found=len(ids))
        return json.loads(self.docker("inspect", ids[0]))[0]

    def token(self, home="home", which="owner") -> str:
        value = smoke.read_private(self.install_dir(home) / "data" / "standalone" / f"{which}.token", f"{which} token")
        if value not in self.secrets:
            self.secrets.append(value)
        return value

    def snapshot(self, home="home") -> dict:
        """Actual image, ports, token and saved global settings of a running install."""
        container, manifest = self.container(home), self.manifest(home)
        bindings = container["HostConfig"]["PortBindings"]
        site = bindings["9890/tcp"][0]
        core = bindings["9881/tcp"][0]
        if site["HostIp"] != "127.0.0.1" or core["HostIp"] != "127.0.0.1":
            raise Fail("port_not_loopback")
        ports = (int(site["HostPort"]), int(core["HostPort"]))
        if ports != (manifest["sitePort"], manifest["corePort"]):
            raise Fail("ports_differ_from_manifest")
        token = self.token(home)
        status, settings, _ = smoke.http_call(ports[0], "GET", "/owner-api/core/settings?level=global&scope=",
                                              token=token)
        if status != 200 or settings is None:
            raise Fail("settings_read", status=status)
        return {"image": container["Image"], "running": container["State"]["Running"], "ports": ports,
                "token": token, "settings": settings.get("values")}

    def expect_intact(self, before: dict, image: str, home="home") -> None:
        after = self.snapshot(home)
        changed = [key for key in ("ports", "token", "settings") if after[key] != before[key]]
        if after["image"] != image or not after["running"] or changed:
            raise Fail("state_not_kept", same_image=after["image"] == image, running=after["running"], changed=changed)
        self.expect_ok(self.launcher(home), ["status"], home)

    def bundle_sha(self, home="home") -> str:
        """SHA-256 over the runtime bundle that the installed launcher imports."""
        match = re.search(r"sys\.path\.insert\(0, '([^']+)'\)", self.launcher(home).read_text(encoding="utf-8"))
        if not match:
            raise Fail("launcher_without_runtime")
        root, digest = Path(match.group(1)), hashlib.sha256()
        for path in sorted(p for p in root.rglob("*") if p.is_file() and p.suffix != ".pyc"):
            # The shim embeds its absolute target, which would make the digest depend on --work.
            if path.name != "aira":
                digest.update(path.relative_to(root).as_posix().encode() + b"\0" + path.read_bytes() + b"\0")
        return digest.hexdigest()

    def expect_runtime(self, tag: str, home="home") -> str:
        """The installed runtime is the one the tag's clone builds, not one from another checkout."""
        built = f"expected-{tag}"
        (self.work / built).mkdir(mode=0o700, exist_ok=True)
        clone = self.work / f"src-{tag}"
        self.run([sys.executable, "-I", "-B", "-c", RUNTIME_SNIPPET, str(clone)], home=built, check="build_runtime")
        installed = self.bundle_sha(home)
        if installed != self.bundle_sha(built):
            raise Fail("runtime_differs_from_tag", tag=tag)
        return installed

    def parser_verdicts(self, clone: Path, commands: list[list[str]]) -> list[bool]:
        out = self.run([sys.executable, "-I", "-B", "-c", PARSE_SNIPPET, str(clone / "deploy"), json.dumps(commands)],
                       check="release_parser")[1]
        return json.loads(out)

    def clone(self, tag: str) -> tuple[Path, str]:
        _, out, _ = self.run(["git", "ls-remote", "--tags", GIT_URL, f"refs/tags/{tag}", f"refs/tags/{tag}^{{}}"],
                             NET_TIMEOUT_S, check="git_ls_remote", error=Blocked)
        refs = dict(reversed(line.split("\t")) for line in out.splitlines())
        commit = refs.get(f"refs/tags/{tag}^{{}}") or refs.get(f"refs/tags/{tag}")
        if not commit:
            raise Fail("tag_not_published", tag=tag)
        target = self.work / f"src-{tag}"
        self.run(["git", "clone", "--quiet", "--depth", "1", "--branch", tag, GIT_URL, str(target)], 90,
                 check="git_clone", error=Blocked)
        head = self.run(["git", "-C", str(target), "rev-parse", "HEAD"], check="git_rev_parse")[1].strip()
        if head != commit:
            raise Fail("clone_not_at_tag", tag=tag, head=head, commit=commit)
        return target, commit

    def pull(self, digest: str, commit: str) -> str:
        """Pull by digest and require the image to be built from the tag's commit."""
        ref = f"{IMAGE}@{digest}"
        self.claim(ref, lambda: self.docker("pull", "--quiet", ref, cap=SETUP_TIMEOUT_S, error=Blocked))
        env = json.loads(self.docker("image", "inspect", "--format", "{{json .Config.Env}}", ref))
        if f"AIRA_BUILD_SHA={commit}" not in env:
            raise Fail("image_not_built_from_tag", image=ref)
        return self.image_id(ref)

    def image_refs(self) -> dict[str, str]:
        """Every tag and digest reference. A failed listing stops the caller; it never reads as absent."""
        out = self.docker("image", "ls", "--no-trunc", "--digests", "--format",
                          "{{.Repository}} {{.Tag}} {{.Digest}} {{.ID}}")
        refs = {}
        for line in out.splitlines():
            repo, tag, digest, image = line.split()
            if repo != "<none>":
                refs.update({ref: image for part, ref in ((tag, f"{repo}:{tag}"), (digest, f"{repo}@{digest}"))
                             if part != "<none>"})
        return refs

    def claim(self, ref: str, action):
        """Run the action; the reference is ours only if it was absent before and the action succeeded."""
        absent = ref not in self.image_refs()
        result = action()
        current = self.image_refs().get(ref)
        if absent and current:
            self.owned[ref] = current
        return result

    def image_id(self, ref: str) -> str:
        return self.docker("image", "inspect", "--format", "{{.Id}}", ref)

    # Stages.

    def check_host(self) -> None:
        native = {"x86_64": "amd64", "aarch64": "arm64"}.get(platform.machine())
        if platform.system() != "Linux" or native is None or os.geteuid() == 0:
            raise Blocked("needs_native_linux_and_non_root")
        for args in (("info", "--format", "{{.ServerVersion}}"), ("compose", "version", "--short")):
            self.docker(*args, cap=30, error=Blocked)

    def inputs(self):
        self.check_host()
        refs = self.image_refs()
        if not self.release:
            self.release = json.loads(self.fetch(API + "/latest")[0])["tag_name"]
        if not self.previous:
            listed = json.loads(self.fetch(API + "?per_page=50")[0])
            self.previous = previous_release(self.release, [r["tag_name"] for r in listed
                                                            if not r["draft"] and not r["prerelease"]])
        if not self.previous:
            raise Fail("no_previous_release", release=self.release)
        minor = minor_tag(self.release)
        minor_tag(self.previous)
        present = [ref for ref in refs if ref.startswith(AIRA_REFS)]
        if present and not self.allow_existing:
            raise Blocked("aira_images_exist", references=len(present))
        self.ctx["clone"], commit = self.clone(self.release)
        self.ctx["previous_clone"], previous_commit = self.clone(self.previous)
        self.facts.update(release=safe(self.release), previous=safe(self.previous), releaseCommit=safe(commit),
                          previousCommit=safe(previous_commit))

        token = json.loads(self.fetch(f"https://{REGISTRY}/token?scope=repository:{NAME}:pull")[0])["token"]
        digests, platforms = {}, []
        for ref in (self.release, minor, "stable", self.previous):
            body, headers = self.fetch(f"https://{REGISTRY}/v2/{NAME}/manifests/{ref}",
                                       {"Authorization": "Bearer " + token, "Accept": INDEX_TYPES})
            digests[ref] = headers.get("Docker-Content-Digest") or "sha256:" + hashlib.sha256(body).hexdigest()
            if ref == self.release:
                platforms = sorted({f"{m['platform']['os']}/{m['platform']['architecture']}"
                                    for m in json.loads(body).get("manifests", [])} - {"unknown/unknown"})
        self.facts.update(digests={safe(tag): safe(digest) for tag, digest in digests.items()},
                          imagePlatforms=[safe(item) for item in platforms], arm64Listed="linux/arm64" in platforms)
        problem = compare_digests(self.release, digests)
        if problem:
            raise Fail(problem, release=self.release)
        if "linux/amd64" not in platforms:
            raise Fail("amd64_not_published")
        for tag in ("stable", self.release, self.previous):
            current = refs.get(f"{IMAGE}:{tag}")
            if current and current != refs.get(f"{IMAGE}@{digests[tag]}"):
                raise Blocked("public_tag_is_not_the_published_image", tag=tag)
        self.clean = not present
        self.ctx["release_image"] = self.pull(digests[self.release], commit)
        self.ctx["previous_image"] = self.pull(digests[self.previous], previous_commit)
        self.facts.update(imageId=safe(self.ctx["release_image"]), previousImageId=safe(self.ctx["previous_image"]))
        return note("inputs_agree", release=self.release, commit=commit, digest=digests["stable"], platforms=platforms)

    def guide(self):
        self.need("clone")
        clone = self.ctx["clone"]
        version = self.run([str(clone / "aira"), "--version"], cwd=clone, check="aira_version")[1]
        match = re.fullmatch(r"aira (\d+\.\d+\.\d+)", version.strip())
        if not match:
            raise Fail("launcher_version_unreadable")
        guide = (REPO_ROOT / "docs" / "INSTALL.md").read_text(encoding="utf-8")
        readme = quick_start((REPO_ROOT / "README.md").read_text(encoding="utf-8"))
        commands = guide_commands(guide) + guide_commands(readme)
        if not guide_commands(guide) or not guide_commands(readme):
            raise Fail("no_documented_commands")
        branches = clone_branches(guide) + clone_branches(readme)
        if not branches or any(branch not in (self.release, "vX.Y.Z") for branch in branches):
            raise Fail("documented_clone_is_not_the_release", branches=branches, release=self.release)
        marked = unreleased(guide, self.release)
        check_guide(commands, marked, lambda argvs: self.parser_verdicts(clone, argvs))
        self.facts.update(launcherVersion=match.group(1), unreleasedCommands=[safe(name) for name in sorted(marked)])
        return note("guide_matches_release", commands=len(commands), unreleased=sorted(marked))

    def setup(self):
        self.need("clone", "release_image")
        held, occupied = [], []
        try:
            for port in (smoke.SITE_WANT, smoke.CORE_WANT):
                try:
                    held.append(smoke.hold_port(port))
                except smoke.SmokeError:
                    occupied.append(port)
            clone = self.ctx["clone"]
            result, degraded = self.claim(f"{IMAGE}:stable",
                                          lambda: self.setup_service("./aira", ["--no-open"], cwd=clone))
        finally:
            for sock in held:
                sock.close()
        self.ctx["installed"] = True
        owner, gateway = self.token(), self.token(which="gateway")
        state = self.snapshot()
        expected = self.ctx["release_image"]
        self.facts["runtimeSha256"] = self.expect_runtime(self.release)
        if owner == gateway:
            raise Fail("credentials_identical")
        if result.get("imageId") != expected or self.manifest()["imageId"] != expected or state["image"] != expected:
            raise Fail("installed_image_is_not_the_release")
        if {smoke.SITE_WANT, smoke.CORE_WANT} & set(state["ports"]):
            raise Fail("occupied_port_used", ports=state["ports"])
        if not os.access(self.launcher(), os.X_OK):
            raise Fail("no_launcher")
        if degraded:
            raise Blocked("persistence_degraded")
        return note("installed_on_loopback", ports=state["ports"], occupied=occupied)

    def sign_in(self):
        self.need("installed")
        state = self.snapshot()
        reveal = [str(self.launcher()), "dashboard", "--show-token"]
        # A terminal for the first two, so that only the flag under test can refuse.
        for flag in ("--json", "--non-interactive"):
            code, shown = self.pty_output([reveal[0], flag, *reveal[1:]])
            if flag == "--json":
                line = next((line for line in shown.splitlines() if line.startswith("{")), "")
                expect("dashboard", code, self.envelope(line, code, "dashboard"), exit=4, error="owner_auth_failed")
            elif code != 4 or "error [owner_auth_failed]:" not in shown:
                raise Fail("non_interactive_not_refused", exit=code)
            if state["token"] in shown:
                raise Fail("refusal_printed_the_token")
        code, out, err = self.run(reveal)
        if code != 4 or "error [owner_auth_failed]:" not in err or state["token"] in out + err:
            raise Fail("no_terminal_not_refused", exit=code)
        code, shown = self.pty_output(reveal)
        if code != 0 or "ok: dashboard" not in shown or "service=running" not in shown:
            raise Fail("terminal_reveal_failed", exit=code)
        if state["token"] not in shown.split():
            raise Fail("terminal_did_not_print_the_token")
        site = state["ports"][0]
        status, _, page = smoke.http_call(site, "GET", "/overview")
        script = re.search(rb'<script[^>]*\ssrc="(/[^"]+)"', page)
        if status != 200 or not script:
            raise Fail("dashboard_page", status=status)
        status, _, body = smoke.http_call(site, "GET", script.group(1).decode("ascii"))
        # A missing file may be answered with the page itself.
        if status != 200 or not body or body.lstrip().startswith(b"<"):
            raise Fail("dashboard_script", status=status)
        anonymous = smoke.http_call(site, "GET", "/owner-api/core/health")[0]
        owner = smoke.http_call(site, "GET", "/owner-api/core/health", token=state["token"])[0]
        if (anonymous, owner) != (401, 200):
            raise Fail("owner_api", without_token=anonymous, with_token=owner)
        return note("token_in_terminal_only_page_and_script_load", without_token=anonymous, with_token=owner)

    def pty_output(self, argv) -> tuple[int, str]:
        deadline = time.monotonic() + self.timeout(CLI_TIMEOUT_S)
        master, slave = pty.openpty()
        proc, chunks = None, []
        try:
            proc = subprocess.Popen(argv, env=self.env(), cwd=self.work, stdin=slave, stdout=slave, stderr=slave,
                                    start_new_session=True)
            os.close(slave)
            slave = -1
            while time.monotonic() < deadline:
                if select.select([master], [], [], 0.2)[0]:
                    try:
                        data = os.read(master, 4096)
                    except OSError:
                        break
                    if not data:
                        break
                    chunks.append(data)
                elif proc.poll() is not None:
                    break
            proc.wait(timeout=10)
        except subprocess.TimeoutExpired:
            raise Fail("terminal_timeout") from None
        finally:
            if proc and proc.poll() is None:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
            if slave >= 0:
                os.close(slave)
            os.close(master)
        text = b"".join(chunks).decode("utf-8", "replace")
        self.outputs.append("" if "--show-token" in argv and proc.returncode == 0 else text)
        return proc.returncode, text

    def stopped(self):
        self.need("installed")
        before = self.snapshot()
        self.docker("stop", self.container()["Id"], cap=90)
        for args, wanted in ((["status"], {}),
                             (["dashboard", "--no-open"], {"exit": 1, "error": "service_stopped"}),
                             (["update"], {"exit": 1, "error": "health_timeout"})):
            expect(args[0], *self.cli(self.launcher(), args), service="stopped", **wanted)
            if self.container()["State"]["Running"]:
                raise Fail("stopped_service_started", command=args[0])
        _, degraded = self.setup_service(self.launcher(), ["--no-open"])
        self.expect_runtime(self.release)
        self.expect_intact(before, before["image"])
        if degraded:
            raise Blocked("persistence_degraded")
        return note("stayed_stopped_until_setup_resumed", ports=before["ports"])

    def upgrade(self):
        self.need("release_image", "previous_image", "previous_clone")
        home, ref, image = "previous-home", f"{IMAGE}:{self.previous}", self.ctx["previous_image"]
        (self.work / home).mkdir(mode=0o700)
        if self.image_refs().get(ref, image) != image:
            raise Blocked("previous_tag_names_another_image", tag=ref)
        self.claim(ref, lambda: self.docker("tag", image, ref))
        _, degraded = self.setup_service("./aira", ["--no-open", "--image", ref], home, self.ctx["previous_clone"])
        launcher = self.expect_runtime(self.previous, home)
        self.expect_ok(self.launcher(home), ["config", "set-character", "--level", "global", "--pack", "example"], home)
        before = self.snapshot(home)
        if "example" not in json.dumps(before["settings"]):
            raise Fail("owner_setting_not_saved")
        if before["image"] != image or image == self.ctx["release_image"]:
            raise Fail("previous_install_has_the_wrong_image")
        result = self.claim(f"{IMAGE}:stable",
                            lambda: self.expect_ok(self.launcher(home), ["update"], home, UPDATE_TIMEOUT_S))
        if (result.get("imageId"), result.get("previousImageId")) != (self.ctx["release_image"], image):
            raise Fail("update_reported_other_images")
        self.expect_intact(before, self.ctx["release_image"], home)
        unchanged = self.bundle_sha(home) == launcher
        self.facts.update(previousRuntimeSha256=launcher, launcherUnchangedByUpdate=unchanged)
        if not unchanged:
            raise Fail("update_replaced_the_launcher")
        if degraded:
            raise Blocked("persistence_degraded")
        return note("updated_to_the_release_image", previous=self.previous, launcher_unchanged=unchanged)

    def derivative(self, kind: str, broken: bool) -> str:
        """A local image from the release image; `broken` fails only the isolated deploy probe."""
        ref, name = f"aira-public-path-{kind}:{self.id}", f"aira-public-path-{kind}-{self.id}"
        self.docker("create", "--name", name, "--label", f"{FIXTURE_LABEL}={self.id}", self.ctx["release_image"])
        try:
            if broken:
                # The receipt on the data mount shows that this probe itself ran inside the candidate.
                probe = self.work / "probe-failure.js"
                probe.write_text("import { writeFileSync } from 'node:fs'\n"
                                 f"writeFileSync('/data/public-path-probe-{self.id}', '{self.id}', {{ flag: 'wx' }})\n"
                                 "process.exit(1)\n", encoding="utf-8")
                probe.chmod(0o644)
                self.docker("cp", str(probe), f"{name}:/app/dist/scripts/deploy-turn-probe.js")
            # The label carries the run ID into the image, so teardown finds it without any record.
            self.docker("commit", "--change", f"LABEL {FIXTURE_LABEL}={self.id}", name, ref, cap=120)
        finally:
            self.docker("rm", "-v", name)
        return ref

    def saved_state(self) -> dict:
        self.expect_ok(self.launcher(), ["config", "set-character", "--level", "global", "--pack", "example"])
        state = self.snapshot()
        if state["image"] != self.ctx["release_image"]:
            raise Blocked("install_left_the_release_image")
        if "example" not in json.dumps(state["settings"]):
            raise Fail("owner_setting_not_saved")
        return state

    def rolled_back(self, args, candidate: str, cause: str, stage: str) -> None:
        """`update` restored the release image after this candidate failed for exactly this recorded cause."""
        code, result = self.cli(self.launcher(), args, cap=UPDATE_TIMEOUT_S)
        expect("update", code, result, exit=1, error="update_rolled_back", cause=cause, stage=stage, service="running")
        if (result.get("candidateImageId"), result.get("previousImageId")) != (candidate, self.ctx["release_image"]):
            raise Fail("rollback_names_other_images")

    def failed_probe(self):
        self.need("installed", "release_image")
        before = self.saved_state()
        bad = self.derivative("bad", broken=True)
        receipt = self.install_dir() / "data" / f"public-path-probe-{self.id}"
        if os.path.lexists(receipt):
            raise Fail("probe_receipt_exists_early")
        # The updater names the same cause when Compose refuses to run the probe, hence the receipt.
        self.rolled_back(["update", "--image", bad], self.image_id(bad), "synthetic_turn_failed", "verify")
        if not receipt.is_file() or receipt.read_text(encoding="utf-8") != self.id:
            raise Fail("probe_never_ran")
        self.expect_intact(before, before["image"])
        return note("probe_failed_and_rolled_back", cause="synthetic_turn_failed", stage="verify")

    def running_image(self) -> str:
        """Image of the running project container, or "" while Compose replaces it."""
        ids = self.docker("ps", "-q", "--no-trunc", "--filter",
                          f"label=com.docker.compose.project={self.manifest()['project']}").split()
        return self.docker("inspect", "--format", "{{.Image}}", ids[0], check=False) if len(ids) == 1 else ""

    def interrupted(self):
        self.need("installed", "release_image")
        before = self.saved_state()
        candidate = self.derivative("next", broken=False)
        candidate_id = self.image_id(candidate)
        journal, log = self.install_dir() / "update.json", self.work / "interrupted.log"
        deadline = time.monotonic() + self.timeout(UPDATE_TIMEOUT_S)
        with log.open("wb") as sink:
            proc = subprocess.Popen(
                [str(self.launcher()), "--non-interactive", "--json", "update", "--image", candidate],
                env=self.env(), cwd=self.work, stdin=subprocess.DEVNULL, stdout=sink, stderr=sink,
                start_new_session=True)
            try:
                started = False
                while proc.poll() is None and time.monotonic() < deadline and not started:
                    started = journal.exists() and self.running_image() == candidate_id
            finally:
                # The process group, so no orphaned Compose child races the recovery.
                if proc.poll() is None:
                    os.killpg(proc.pid, signal.SIGKILL)
                proc.wait(timeout=30)
        self.outputs.append(log.read_text(encoding="utf-8", errors="replace"))
        if not started:
            raise Fail("candidate_never_started")
        if proc.returncode != -signal.SIGKILL or not journal.exists() or self.manifest()["imageId"] == candidate_id:
            raise Blocked("update_finished_before_the_kill")
        self.rolled_back(["update"], candidate_id, "operation_interrupted", "recover")
        if journal.exists():
            raise Fail("journal_left_behind")
        self.expect_intact(before, before["image"])
        return note("killed_with_candidate_running_then_rolled_back", cause="operation_interrupted")

    def attempt(self, argv, errors: list[str]) -> str:
        """One teardown command; a failure is recorded and the rest of teardown goes on."""
        try:
            code, out, _ = self.run(["docker", *argv], 60)
        except Stop:
            code, out = 1, ""
        if code != 0:
            errors.append(argv[-1] if "rm" in argv[:2] else argv[0])
        return out

    def resources(self, projects: set[str], errors: list[str]) -> list[tuple[list[str], str]]:
        """This run's containers, networks and volumes by exact label: (remove command, name)."""
        found = []
        fixtures = self.attempt(["ps", "-a", "--filter", f"label={FIXTURE_LABEL}={self.id}", "--format",
                                 "{{.Names}}"], errors).split()
        found += [(["rm", "-f", "-v"], name) for name in fixtures]
        for project in sorted(projects):
            label = f"label=com.docker.compose.project={project}"
            for listing, remove, field in ((["ps", "-a"], ["rm", "-f", "-v"], "{{.Names}}"),
                                           (["network", "ls"], ["network", "rm"], "{{.Name}}"),
                                           (["volume", "ls"], ["volume", "rm"], "{{.Name}}")):
                names = self.attempt([*listing, "--filter", label, "--format", field], errors).split()
                found += [(remove, name) for name in names if (remove, name) not in found]
        return found

    def projects(self, errors: list[str]) -> tuple[set[str], set[str]]:
        """Compose projects and install IDs of this run, from the manifests and from the containers themselves."""
        projects, installs = set(), set()
        for home in ("home", "previous-home"):
            # Compose records the install folder, which still names a project whose manifest is lost.
            folder = f"label=com.docker.compose.project.working_dir={self.install_dir(home)}"
            found = self.attempt(["ps", "-a", "--filter", folder, "--format",
                                  '{{.Label "com.docker.compose.project"}}'], errors).split()
            try:
                if os.path.lexists(self.install_dir(home) / "install.json"):
                    manifest = self.manifest(home)
                    found.append(manifest["project"])
                    if not INSTALL_ID_RE.fullmatch(manifest["installId"]):
                        raise ValueError
                    installs.add(manifest["installId"])
            except (OSError, ValueError, KeyError, TypeError):
                errors.append("manifest")
            projects.update(project for project in found if PROJECT_RE.fullmatch(project))
        return projects, installs

    def listed(self, errors: list[str]) -> dict[str, str]:
        """image_refs for teardown: a failure is recorded, so an empty answer never means gone."""
        try:
            return self.image_refs()
        except Stop:
            errors.append("image_ls")
            return {}

    def derived(self, errors: list[str]) -> list[str]:
        """Images that carry this run's label, recorded or not, under every tag."""
        out = self.attempt(["image", "ls", "--all", "--no-trunc", "--filter", f"label={FIXTURE_LABEL}={self.id}",
                            "--format", "{{.Repository}} {{.Tag}} {{.ID}}"], errors)
        rows = [line.split() for line in out.splitlines()]
        return [image if tag == "<none>" else f"{repo}:{tag}" for repo, tag, image in rows]

    def remove_images(self, installs: set[str], errors: list[str]) -> list[str]:
        """Only for a run that started without any AIRA image. Returns the AIRA references that remain."""
        for ref in self.derived(errors):
            self.attempt(["image", "rm", ref], errors)
        # A launcher pin is ours by the random ID of an install under --work.
        pins = tuple(f"aira-standalone-{install[:12]}:" for install in installs)
        for ref in sorted(self.listed(errors)):
            if pins and ref.startswith(pins):
                self.attempt(["image", "rm", ref], errors)
        # Tags sort before digest references of the same repository.
        for ref, image in sorted(self.owned.items()):
            refs = self.listed(errors)
            held = "@" in ref and any(value == image for name, value in refs.items() if name.startswith(IMAGE + ":"))
            if refs.get(ref) == image and not held:
                self.attempt(["image", "rm", ref], errors)
        return sorted({ref for ref in self.listed(errors) if ref.startswith(AIRA_REFS)} | set(self.derived(errors)))

    def teardown(self):
        if self.clean is None:
            return note("nothing_created")
        # Teardown keeps its own budget, so an exhausted run still cleans up.
        self.deadline, self.interrupted_by_user = time.monotonic() + TEARDOWN_S, False
        errors: list[str] = []
        projects, installs = self.projects(errors)
        for remove, name in self.resources(projects, errors):
            self.attempt([*remove, name], errors)
        left = self.remove_images(installs, errors) if self.clean else []
        left += [name for _, name in self.resources(projects, errors)]
        if errors or left:
            raise Fail("teardown_incomplete", failed=errors, left=left)
        return note("removed", projects=len(projects), images_kept=not self.clean)

    def stage(self, name: str, expected: str, function) -> None:
        start = time.monotonic()
        sys.stderr.write(f"public-path: {name}\n")
        try:
            observed, result = function(), "pass"
        except Blocked as exc:
            observed, result = exc.observed, "blocked"
        except Fail as exc:
            observed, result = exc.observed, "fail"
        except smoke.SmokeError as exc:
            observed, result = note("smoke_error", code=exc.code), "fail"
        except KeyboardInterrupt:
            observed, result = "interrupted", "blocked"
            self.interrupted_by_user = True
        except Exception as exc:  # A harness fault is a failure, never a pass.
            observed, result = note("harness_fault", type=type(exc).__name__), "fail"
        if any(secret in output for secret in self.secrets for output in self.outputs):
            observed, result = "credential_in_cli_output", "fail"
        self.rows.append({"stage": name, "expected": expected, "observed": observed, "result": result,
                          "seconds": round(time.monotonic() - start, 1)})
        sys.stderr.write(f"public-path: {name}: {result}: {observed}\n")

    def stage_list(self):
        return (
            ("inputs", "tag, clone, image build and three image tags agree; amd64 listed", self.inputs),
            ("guide", "the release parser accepts every documented command", self.guide),
            ("setup", "fresh keyless setup on loopback, free ports, release image and runtime", self.setup),
            ("sign-in", "token only in a terminal; page and script load; API 401 then 200", self.sign_in),
            ("stopped", "a stopped service stays stopped until setup resumes it", self.stopped),
            ("upgrade", "previous release updates to stable and keeps ports, token and settings", self.upgrade),
            ("failed-probe", "the probe fails on a started candidate and the previous image returns",
             self.failed_probe),
            ("interrupted", "aira update rolls back a killed update to a verified service", self.interrupted),
        )

    def execute(self) -> None:
        try:
            for step in self.stage_list():
                self.stage(*step)
        except KeyboardInterrupt:
            self.interrupted_by_user = True  # Between two stages; the missing rows make the run blocked.
        finally:
            received: list[int] = []
            handlers = {number: signal.signal(number, lambda got, _frame: received.append(got))
                        for number in (signal.SIGINT, signal.SIGTERM)}
            try:
                self.stage("teardown", "only this run's Docker resources are removed", self.teardown)
            finally:
                for number, handler in handlers.items():
                    signal.signal(number, handler)
                self.signalled = bool(received)


def os_release() -> str:
    try:
        text = Path("/etc/os-release").read_text(encoding="utf-8")
    except OSError:
        text = ""
    fields = [re.search(rf'^{key}="?([^"\n]*)', text, re.M) for key in ("ID", "VERSION_ID")]
    kernel = re.match(r"\d+\.\d+\.\d+", platform.release())
    values = [safe(match.group(1)) if match else "unknown" for match in fields]
    return f"{values[0]} {values[1]}; kernel {kernel.group(0) if kernel else 'unknown'}"


class Parser(argparse.ArgumentParser):
    def error(self, message):  # argparse would echo the argument, which may be a private path.
        self.exit(2, "public-path: invalid_arguments\n")


def parse_args(argv=None):
    parser = Parser(description="Prove what a new user gets from the public AIRA release.")
    parser.add_argument("--work", required=True, type=Path, help="Fresh private directory for this run.")
    parser.add_argument("--release", help="Release tag vX.Y.Z (default: latest published non-prerelease).")
    parser.add_argument("--previous", help="Earlier release tag (default: the published release before it).")
    parser.add_argument("--report", type=Path, help="New JSON report (default: <work>/public-path-report.json).")
    parser.add_argument("--allow-existing-images", action="store_true",
                        help="Run although AIRA images exist on this machine; then no image is removed.")
    args = parser.parse_args(argv)
    for tag in (args.release, args.previous):
        if tag and not TAG_RE.fullmatch(tag):
            parser.error("release tags look like vX.Y.Z")
    return args


def interrupt(*_):
    raise KeyboardInterrupt


def refuse(message: str, code: int = 2) -> int:
    sys.stderr.write(f"public-path: {message}\n")
    return code


def prepare(args) -> tuple[Path, int] | str:
    """The empty work folder and the new report file, or why the run cannot start."""
    work = args.work.expanduser().resolve()
    os.umask(0o077)
    if inside_checkout(work):
        return "--work must be outside every AIRA checkout"
    work.mkdir(mode=0o700, parents=True, exist_ok=True)
    info = work.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077 or any(work.iterdir()):
        return "--work must be an empty directory, owned by you, with mode 0700"
    try:
        sink = create_report(args.report.expanduser() if args.report else work / "public-path-report.json")
    except OSError:
        return "--report must be a new file in an existing directory"
    (work / "home").mkdir(mode=0o700)
    return work, sink


def rehearse(args, work: Path, sink: int) -> int:
    signal.signal(signal.SIGTERM, interrupt)
    signal.signal(signal.SIGINT, interrupt)
    started, start = datetime.now(timezone.utc).isoformat(timespec="seconds"), time.monotonic()
    run = Run(work, args.release, args.previous, args.allow_existing_images)
    run.execute()
    head = subprocess.run(["git", "-C", str(REPO_ROOT), "rev-parse", "HEAD"], capture_output=True, text=True,
                          timeout=30, check=False)
    code = exit_code(run.rows) or (2 if run.signalled else 0)
    report = {"schemaVersion": 1, "revision": safe(head.stdout.strip()) if head.returncode == 0 else "unknown",
              **run.facts, "platform": f"{platform.system().lower()}/{safe(platform.machine())}",
              "osRelease": os_release(), "startedAt": started, "totalSeconds": round(time.monotonic() - start, 1),
              "existingImagesAllowed": run.allow_existing, "signalDuringTeardown": run.signalled,
              "exitCode": code, "stages": run.rows}
    text = json.dumps(report, indent=2) + "\n"
    try:
        with os.fdopen(sink, "w", encoding="utf-8") as handle:
            handle.write(text)
        sys.stdout.write(text)
    except OSError:
        return refuse("report_not_written", 1)
    return code


def main(argv=None) -> int:
    """No error leaves as a traceback: it would print private paths."""
    args, prepared = parse_args(argv), None
    try:
        prepared = prepare(args)
        return refuse(prepared) if isinstance(prepared, str) else rehearse(args, *prepared)
    except KeyboardInterrupt:
        return refuse("interrupted")
    except Exception as exc:
        stage = "startup_failed" if prepared is None else "harness_fault"
        return refuse(note(stage, type=type(exc).__name__), 2 if prepared is None else 1)


if __name__ == "__main__":
    sys.exit(main())
