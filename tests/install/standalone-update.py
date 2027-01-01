#!/usr/bin/env python3
"""Standalone automatic updates against real containers (docs/trd/deployment.md#standalone-automatic-updates).

    python3 tests/install/standalone-update.py --image <image of this checkout> --work <new folder>

The installation, the updater, the installer in each release's own tree, Compose, the backups, the rollback, the pulls
by digest and the removal of what is no longer kept are real. A throwaway registry on loopback stands in for the public
one, the releases and their signature are fakes, and stub `systemctl` and `loginctl` stand in for the user manager, so
that no timer or unit reaches this computer's systemd. Releases are images made from `--image`: one whose probe fails,
and two whose installer kills itself at one point of the switch, beside one that does so after the commit.
"""

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.request
import uuid
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "deploy"))

from cli import auto, compose, install  # noqa: E402

UPDATE = "/app/host/deploy/cli/update.py"
# The line of update.py before which a release's installer dies.
KILLS = {
    "before-stop": '            stage = "stop"',
    "between-stop-and-start": '            progress("Starting the candidate image.")',
    "after-commit": "            if run and not any(w.endswith(NOT_MOVED) for w in warnings):",
}
STUB = """#!/bin/sh
case "$*" in
  *"is-enabled docker.service"*) echo enabled ;;
  *show-user*) echo Linger=yes ;;
esac
"""


def check(condition, message):
    if not condition:
        raise AssertionError(message)


def run(*argv, **kwargs):
    done = subprocess.run(argv, capture_output=True, text=True, timeout=600, **kwargs)
    check(done.returncode == 0, f"{' '.join(argv[:4])} failed: {done.stderr[-2000:]}")
    return done.stdout.strip()


def inspect(name):
    """The image id behind a name, or None."""
    done = subprocess.run(["docker", "image", "inspect", "--format", "{{.Id}}", name], capture_output=True, text=True,
                          timeout=60)
    return done.stdout.strip() if done.returncode == 0 else None


# The candidate image's own release check, over a fixed list of releases. Only GitHub and the signature are faked.
WALK = """
import { find } from '/app/dist/scripts/updater/find.js'
let text = ''
for await (const chunk of process.stdin) text += chunk
const { request, releases } = JSON.parse(text)
const fetch = async (url) => {
  const { pathname } = new URL(url)
  if (pathname.endsWith('/releases'))
    return Response.json(releases.map((item) => ({
      tag_name: item.tag, draft: false, prerelease: false, body: '',
      assets: [{ name: 'release-record.json', browser_download_url: `http://releases.invalid/asset/${item.tag}` }]
    })))
  if (pathname.startsWith('/asset/'))
    return new Response(JSON.stringify(releases.find((item) => pathname.endsWith(item.tag))))
  const predicate = releases.find((item) => item.digest === decodeURIComponent(pathname.split('/').at(-1)))
  return Response.json({ attestations: [{ bundle: predicate }] })
}
const verifier = async () => async (bundle) => ({ predicate: bundle, digest: bundle.digest })
console.log(JSON.stringify(await find(request, { api: 'http://releases.invalid', fetch, verifier })))
"""


class Releases:
    """Images in a loopback registry that stand for published releases, and the chain that the release check walks."""

    def __init__(self, base, work):
        self.base, self.context, self.tags = base, work / "context", []
        self.run = "au" + uuid.uuid4().hex[:8]
        self.chain = []  # Newest first. A published record never changes.
        self.references, self.images = {}, {}
        self.context.mkdir()
        self.registry = f"aira-registry-{self.run}"
        run("docker", "run", "-d", "--name", self.registry, "-p", "127.0.0.1::5000", "registry:2")
        port = run("docker", "port", self.registry, "5000/tcp").split("\n")[0].rpartition(":")[2]
        self.repository = f"127.0.0.1:{port}/aira-{self.run}"
        for _ in range(100):
            try:
                urllib.request.urlopen(f"http://127.0.0.1:{port}/v2/", timeout=2)
                return
            except OSError:
                time.sleep(0.1)
        raise AssertionError("the registry did not answer")

    def build(self, name, version, command="", local=False):
        """Push one release. Only `local` stays on this computer, as what a setup had pulled."""
        tag, remote = f"aira-standalone-fixture:{self.run}-{name}", f"{self.repository}:{name}"
        package = json.dumps({"type": "module", "version": version})
        steps = f"printf '%s' '{package}' > /app/host/package.json" + (f" && {command}" if command else "")
        (self.context / "Dockerfile").write_text(f"FROM {self.base}\nUSER root\nRUN {steps}\nUSER node\n")
        self.tags += [tag, remote]  # Also of a release that fails half way.
        run("docker", "build", "-q", "-t", tag, str(self.context))
        run("docker", "tag", tag, remote)
        run("docker", "push", "-q", remote)
        digests = json.loads(run("docker", "image", "inspect", "--format", "{{json .RepoDigests}}", remote))
        reference = next(d for d in digests if d.startswith(self.repository + "@"))
        image_id = inspect(remote)
        self.references[name], self.images[name] = reference, image_id
        if not local:
            run("docker", "image", "rm", tag, remote)
            check(inspect(reference) is None, f"{name} is still on this computer")
        return name

    def publish(self, version, name, after):
        """`after` is the predecessor as (version, name)."""
        digest = lambda release: self.references[release].partition("@")[2]
        self.chain.insert(0, {"version": version, "tag": "v" + version, "commit": "a" * 40, "digest": digest(name),
                              "predecessor": {"version": after[0], "digest": digest(after[1])},
                              "operator": {"manual": [], "afterwards": []}})

    def find(self, image_id, request):
        asked = json.dumps({"request": request, "releases": self.chain})
        done = run("docker", "run", "--rm", "-i", "--network", "none", "--entrypoint", "node", self.base,
                   "--input-type=module", "-e", WALK, input=asked)
        answer = json.loads(done.split("\n")[-1])
        if "commit" in answer:
            answer["commit"] = None  # The fixture images carry the base's build commit.
        return answer

    def fake(self):
        auto.IMAGE = self.repository
        auto.find = self.find

    def close(self):
        subprocess.run(["docker", "rm", "-f", "-v", self.registry], capture_output=True, timeout=120)


def scenario(args, work, releases, home):
    base = releases.build("base", "9.0.0", local=True)
    for name, version in (("first", "9.1.0"), ("third", "9.3.0"), ("fourth", "9.7.0")):
        releases.build(name, version)
    releases.build("bad", "9.2.0", "echo 'process.exit(1)' > /app/dist/scripts/deploy-turn-probe.js")
    for number, (name, line) in enumerate(KILLS.items()):
        # The installer dies once, so that the same release can be retried. The line must be there exactly once.
        pattern = line.replace('"', '\\"')
        once = f"(home.parent / str({number})).exists() or ((home.parent / str({number})).touch(), os.killpg(0, 9))"
        found = f'$(grep -nxF "{pattern}" {UPDATE} | cut -d: -f1)'
        insert = " " * (len(line) - len(line.lstrip())) + once
        command = f'at={found} && test -n "$at" && sed -i "${{at}}i\\\\{insert}" {UPDATE}'
        releases.build(name, f"9.{4 + number}.0", command)
    images = releases.images

    run(str(REPO / "aira"), "setup", "--home", str(home), "--no-open", "--no-auto-update", "--image",
        releases.tags[0], "--json", "--non-interactive")
    manifest = install.read_manifest(home)
    releases.fake()

    def running():
        core = auto._running(home)
        check(core and core["running"], "the service is not running")
        check(compose.probe_core(manifest.corePort, deadline_s=60)[0] == "ready", "the core is not ready")
        return core["imageId"]

    def outcome(expected, reason=None):
        last = auto.run_once(home)
        check((last["result"], last["reason"]) == (expected, reason),
              f"expected {expected} {reason}, got {last['result']} {last['reason']}: "
              + (auto.folder(home) / "installer.log").read_text()[-2000:])
        print(f"  {expected} {reason or ''}".rstrip(), flush=True)

    def state():
        return auto.load(home)

    print("enrol", flush=True)
    auto.on(home)
    check(state()["verifier"]["imageId"] == images[base] and auto.updating(home), "not enrolled from the running image")

    def apply_over_the_gap(version):
        outcome("hold", "gap")
        hold = state()["hold"]
        check((hold["reason"], hold["version"]) == ("gap", "v" + version), f"not the successor: {hold}")
        auto._request(home, "apply", "v" + version, acceptGap=True)

    def containers():
        return run(*compose.compose_base(home, manifest.project), "ps", "-a", "-q").split()

    print("one unattended update", flush=True)
    releases.publish("9.1.0", "first", ("9.0.0", base))
    outcome("deployed")
    check(running() == images["first"], "another image runs")
    first = state()["made"][0]
    check(state()["pulled"] == [releases.references["first"]], "the pull was not recorded")

    print("a bad release", flush=True)
    releases.publish("9.2.0", "bad", ("9.1.0", "first"))
    outcome("rolled_back", "synthetic_turn_failed")
    check(running() == images["first"] and state()["rejected"] == {"v9.2.0": "rolled_back"}, "not rolled back")
    outcome("hold", "rejected")

    print("its successor is a gap that the owner approves", flush=True)
    releases.publish("9.3.0", "third", ("9.2.0", "bad"))
    apply_over_the_gap("9.3.0")
    outcome("deployed")
    check(running() == images["third"], "the successor did not install")

    print("killed before the stop", flush=True)
    releases.publish("9.4.0", "before-stop", ("9.3.0", "third"))
    outcome("open", "journal_open")
    outcome("failed", "interrupted")
    check(running() == images["third"], "another image runs")
    check("v9.4.0" not in state()["rejected"] and state()["tries"]["v9.4.0"] == 1, "a kill before the stop rejected")
    outcome("deployed")
    check(running() == images["before-stop"], "the retry did not install")

    print("killed between the stop and the start, with both containers left", flush=True)
    releases.publish("9.5.0", "between-stop-and-start", ("9.4.0", "before-stop"))
    outcome("open", "journal_open")
    check(not auto._running(home)["running"], "the kill did not leave the core stopped")
    # What Compose leaves when it dies during a replacement: the new container, and the old one still there.
    run(*compose.compose_base(home, manifest.project), "create", "--no-recreate", "--scale", "aira=2")
    check(len(containers()) == 2, f"not two containers: {containers()}")
    outcome("interrupted")
    check(len(containers()) == 1, f"the extra container stayed: {containers()}")
    check(running() == images["before-stop"] and state()["rejected"]["v9.5.0"] == "interrupted", "not restored")

    print("killed after the commit", flush=True)
    releases.publish("9.6.0", "after-commit", ("9.5.0", "between-stop-and-start"))
    apply_over_the_gap("9.6.0")
    outcome("committed", "host_work_incomplete")
    check(running() == images["after-commit"], "the commit was lost")
    outcome("deployed")

    print("a last update, and what the updater keeps", flush=True)
    check(inspect(images["third"]), "the image that the update before the last left went too early")
    releases.publish("9.7.0", "fourth", ("9.6.0", "after-commit"))
    outcome("deployed")
    check(running() == images["fourth"], "the last update did not install")
    backups = home / "data" / "deploy-recovery"
    made = state()["made"]
    check([entry["committed"] for entry in made] == [True, True], f"more than two updates recorded: {made}")
    check(sorted(p.name for p in backups.iterdir()) == sorted(entry["backupId"] for entry in made),
          "backups beside those of the last two updates")
    check(not (backups / first["backupId"]).exists(), "the oldest backup stayed")
    # Kept: what the last two updates went from and to. What a setup pulled is not the updater's to remove.
    gone = ("first", "bad", "third", "between-stop-and-start")
    kept = ("before-stop", "after-commit", "fourth")
    for name in (*kept, "base"):
        check(inspect(images[name]), f"the image of {name} is gone")
    for name in gone:
        check(not inspect(images[name]) and not inspect(releases.references[name]), f"the image of {name} stayed")
    check(sorted(state()["pulled"]) == sorted(releases.references[n] for n in kept),
          f"other references recorded: {state()['pulled']}")
    print(f"  gone: {', '.join(gone)}; kept: {', '.join(kept)}", flush=True)

    print("removal", flush=True)
    check(not auto.remove(home), "a unit was left")
    check(not auto.folder(home).exists() and not list((work / "config/systemd/user").glob("*")), "not removed")
    check(running() == images["fourth"], "removal touched the service")
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--image", required=True, help="A loaded image built from this checkout.")
    parser.add_argument("--work", required=True, type=Path, help="A new folder, removed at the end.")
    args = parser.parse_args()
    os.umask(0o022)
    work = args.work.absolute()
    work.mkdir(mode=0o700)
    home = work / "aira"
    stubs = work / "bin"
    stubs.mkdir()
    for name in ("systemctl", "loginctl"):
        (stubs / name).write_text(STUB)
        (stubs / name).chmod(0o755)
    os.environ.update(HOME=str(work / "home"), XDG_CONFIG_HOME=str(work / "config"),
                      PATH=f"{stubs}{os.pathsep}{os.environ['PATH']}")
    os.environ.pop("AIRA_HOME", None)
    (work / "home").mkdir(mode=0o700)
    releases = Releases(args.image, work)
    try:
        scenario(args, work, releases, home)
        print("standalone-update: ok")
        return 0
    finally:
        manifest = install.read_manifest(home) if home.exists() else None
        if manifest:
            subprocess.run([*compose.compose_base(home, manifest.project), "down"], capture_output=True, timeout=300)
            pins = subprocess.run(["docker", "image", "ls", "--format", "{{.Repository}}:{{.Tag}}",
                                   f"aira-standalone-{manifest.installId[:12]}"], capture_output=True, text=True)
            releases.tags.extend(pins.stdout.split())
        ours = {image_id for image_id in releases.images.values()}
        listed = subprocess.run(["docker", "image", "ls", "--no-trunc", "--format", "{{.Repository}}:{{.Tag}} {{.ID}}",
                                 "aira-updater"], capture_output=True, text=True).stdout.split("\n")
        releases.tags.extend(line.split()[0] for line in listed if line and line.split()[1] in ours)
        for name in [*releases.tags, *releases.references.values()]:
            subprocess.run(["docker", "image", "rm", name], capture_output=True, timeout=120)
        releases.close()
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
