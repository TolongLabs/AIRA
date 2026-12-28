"""Run the owner legacy photo test on an isolated copy of the exact Git pin.

Supply a local public Hermes Git object repository and a compatible installed
Python interpreter. Its site-packages are used without executing .pth entries.
An optional owner baseline supplies only the seven digest-pinned source files.
Never uses a real Hermes home, service, account or project environment.
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from deploy.gateway import patches

PIN = patches.PHOTO_PIN


def run(args, cwd, env):
    return subprocess.run(args, cwd=cwd, env=env, check=True)


def copy_owner_baseline(source, tree):
    """Copy the reviewed seven-source baseline or undo an exact known overlay on the copy."""
    source = Path(source).resolve(strict=True)
    reviewed = {}
    for rel in patches.PHOTO_FILES:
        path = source / rel
        if path.resolve(strict=True) != path or not path.is_file():
            raise ValueError("owner fixture contains an indirect or missing reviewed source")
        reviewed[rel] = path.read_bytes()

    current = next(p for p in patches.patches() if p["name"] == "legacy-photo")
    for overlay in (current, current["previous"]):
        try:
            original = patches.photo_originals(reviewed, overlay)
        except ValueError:
            continue
        if patches.photo_hashes(original) == patches.PHOTO_BASELINES[1]:
            reviewed = original
            break
    else:
        raise ValueError("owner fixture does not match the exact reviewed owner baseline")
    for rel in reviewed:
        target = tree / rel
        if target.resolve(strict=True) != target or not target.is_file():
            raise ValueError("isolated pinned fixture is missing a reviewed source target")
    for rel, data in reviewed.items():
        (tree / rel).write_bytes(data)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Local Git repository containing the reviewed public legacy pin")
    parser.add_argument("--python", type=Path, default=Path(sys.executable), help="Interpreter with Hermes fixture dependencies")
    parser.add_argument("--owner-baseline", type=Path,
                        help="Explicit directory with only the reviewed owner-patched source targets")
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    python = args.python.absolute()
    with tempfile.TemporaryDirectory(prefix="aira-legacy-photo-fixture-") as directory:
        root = Path(directory)
        home = root / "home"
        home.mkdir(mode=0o700)
        tree = root / "hermes-agent"
        env = {"PATH": os.environ["PATH"], "HOME": str(home), "HERMES_HOME": str(home),
               "PYTHONDONTWRITEBYTECODE": "1", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": os.devnull,
               "GIT_ALLOW_PROTOCOL": "file", "GIT_NO_LAZY_FETCH": "1",
               "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "LC_ALL": "C.UTF-8"}
        run(["git", "clone", "--quiet", "--shared", "--no-checkout", str(source), str(tree)], root, env)
        run(["git", "-c", "core.hooksPath=/dev/null", "checkout", "--quiet", "--detach", PIN], tree, env)
        if args.owner_baseline is not None:
            copy_owner_baseline(args.owner_baseline, tree)
            brain = home / "scripts/brain"
            brain.mkdir(parents=True)
            (brain / "__init__.py").touch()
            shutil.copyfile(ROOT / "deploy/gateway/brain/bubbles.py", brain / "bubbles.py")
            # The actual registry independently checks the same complete tuple,
            # Git pin and installed helper before applying any native patch.
        # Do not traverse user profile configuration or execute editable-install .pth files.
        version = subprocess.check_output([str(python), "-S", "-c",
            "import sys; print('%d.%d' % sys.version_info[:2])"], env=env, text=True).strip()
        packages = python.parent.parent / "lib" / ("python" + version) / "site-packages"
        if not packages.is_dir():
            raise ValueError("select a fixture virtual environment with installed Hermes dependencies")
        env["PYTHONPATH"] = os.pathsep.join((str(tree), str(home / "scripts"), str(packages)))
        shutil.copyfile(ROOT / "deploy/gateway/legacy_photo.py", tree / "gateway/aira_legacy_photo.py")
        shutil.copyfile(ROOT / "deploy/gateway/aira_agents.py", tree / "gateway/aira_agents.py")
        run([str(python), "-S", "-c", "from gateway import aira_agents; assert callable(aira_agents.before_hermes)"],
            tree, env)
        patch = [sys.executable, str(ROOT / "deploy/gateway/patches.py"), "--hermes-agent", str(tree),
                 "--only", "legacy-photo", "--python", str(python)]
        def apply_agents():
            for name in ("agents-first", "bridge-mentions"):
                command = [name if arg == "legacy-photo" else arg for arg in patch]
                run(command, root, env)
                target = tree / (patches.ADAPTER if name == "agents-first" else patches.BRIDGE + "/bridge.js")
                installed = target.read_bytes()
                run(command, root, env)
                if target.read_bytes() != installed:
                    raise ValueError(f"{name} changed on repeat")

        def remove_agents():
            files = {rel: (tree / rel).read_bytes() for rel in patches.PHOTO_FILES}
            for rel, data in patches.photo_originals(files).items():
                if files[rel] != data:
                    (tree / rel).write_bytes(data)

        apply_agents()
        remove_agents()
        # Exercise the exact older overlay already present on an upgraded owner.
        old = next(p for p in patches.patches() if p["name"] == "legacy-photo")["previous"]
        for rel, (before, after) in zip(old["targets"], old["edits"]):
            target = tree / rel
            body = target.read_bytes()
            if body.count(before.encode()) != 1:
                raise ValueError("prior legacy patch anchor mismatch")
            target.write_bytes(body.replace(before.encode(), after.encode(), 1))
        apply_agents()
        if subprocess.run([*patch, "--check"], cwd=root, env=env).returncode != 1:
            raise ValueError("earlier overlay mistaken for the ordinary receipt revision")
        test = tree / "tests/gateway/test_aira_legacy_photo_fixture.py"
        shutil.copyfile(ROOT / "tests/install/hermes_legacy_photo_fixture.py", test)
        pytest = [str(python), "-S", "-m", "pytest", "-p", "pytest_asyncio.plugin", "-q",
                  "--basetemp", str(root / "pytest-tmp"), "-o", "cache_dir=" + str(root / "pytest-cache")]
        bridge_fixture = ROOT / "tests/install/legacy_ordinary_bridge_fixture.mjs"
        env["AIRA_FIXTURE_BRIDGE"] = str(bridge_fixture)
        baseline = root / "ordinary-two-bubbles.json"
        env["AIRA_FIXTURE_ORDINARY_BASELINE"] = str(baseline)
        run([*pytest, str(test.relative_to(tree)) + "::test_ordinary_reply_and_receipt_are_independent[two-bubbles]"],
            tree, {**env, "AIRA_FIXTURE_CAPTURE_BASELINE": "1"})
        print("Prior ordinary route emitted", len(json.loads(baseline.read_text())), "native message(s) for two source bubbles.", flush=True)
        run(patch, root, env)
        run([*patch, "--check"], root, env)
        # Reapply on the current photo revision from its exact, agent-free bytes.
        remove_agents()
        apply_agents()
        run([*patch, "--check"], root, env)
        run(["node", str(bridge_fixture)], tree, env)
        # The pristine source pin is not enough: unrelated bridge drift must also refuse.
        bridge = tree / "scripts/whatsapp-bridge/bridge.js"
        original = bridge.read_bytes()
        bridge.write_bytes(original + b"\n// synthetic source drift\n")
        try:
            result = subprocess.run([*patch, "--check"], cwd=root, env=env, check=False)
            if result.returncode != 1:
                raise ValueError("unreviewed bridge bytes were accepted")
        finally:
            bridge.write_bytes(original)
        # Verify the pristine legacy-photo source tuple and drift refusal before composing
        # the independently tested sticker patch on a disposable public fixture only.
        if args.owner_baseline is None:
            run([sys.executable, str(ROOT / "deploy/gateway/patches.py"), "--hermes-agent", str(tree),
                 "--only", "sticker-media-type", "--python", str(python)], root, env)
        run([*pytest, str(test.relative_to(tree))], tree, env)
    return 0


if __name__ == "__main__":
    sys.exit(main())
