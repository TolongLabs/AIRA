"""Run the standalone agents fixture on an isolated copy of the reviewed public source."""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT))
from deploy.cli import hermes_versions
from deploy.gateway import standalone_agents_patch as agents
from deploy.gateway import standalone_photo_patch as photo


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="Disposable pinned public Hermes checkout or exact source archive")
    parser.add_argument("--python", type=Path, required=True)
    args = parser.parse_args()
    source = args.source.resolve(strict=True)
    python = args.python.absolute()
    if (source / ".git").exists():
        head = subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=source, text=True).strip()
        if head != agents.SOURCE_REVISION:
            raise ValueError("unreviewed public Hermes revision")
    with tempfile.TemporaryDirectory(prefix="aira-standalone-agents-fixture-") as directory:
        root = Path(directory).resolve()
        home = root / "home"
        home.mkdir(mode=0o700)
        tree = root / "hermes-agent"
        shutil.copytree(source, tree, ignore=shutil.ignore_patterns(
            ".git", ".venv", "venv", "node_modules", "__pycache__", ".env"))
        adapter = tree / agents.ADAPTER
        before = photo.patch_adapter(adapter.read_bytes())
        after = agents.patch_adapter(before)
        if agents.restore_adapter(after) != before:
            raise ValueError("agents patch inverse mismatch")
        adapter.write_bytes(after)
        bridge = tree / photo.BRIDGE
        bridge.write_bytes(photo.patch_bridge(bridge.read_bytes()))
        gateway = ROOT / "deploy/gateway"
        common = (gateway / "aira_agents.py").read_bytes()
        helper = (gateway / "standalone_agents_adapter.py").read_bytes()
        agents.verified_helper_digest(common, helper)
        for name, content in (
                ("aira_agents.py", common), ("aira_agents_transport.py", helper),
                ("aira_legacy_photo.py", (gateway / "legacy_photo.py").read_bytes()),
                ("aira_photo_transport.py", (gateway / "standalone_photo_adapter.py").read_bytes()),
                ("aira_transport.py", hermes_versions.render_document_helper(
                    (gateway / "standalone_adapter.py").read_bytes(),
                    (gateway / "standalone_document_adapter.py").read_bytes(), agents.VERSION))):
            (tree / "gateway" / name).write_bytes(content)
        subprocess.run(["node", "--check", str(bridge)], check=True)
        test = tree / "tests/gateway/test_aira_standalone_agents.py"
        shutil.copyfile(ROOT / "tests/install/hermes_standalone_agents_fixture.py", test)
        env = {"PATH": os.environ["PATH"], "HOME": str(home), "HERMES_HOME": str(home), "PYTHONDONTWRITEBYTECODE": "1",
               "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1", "LC_ALL": "C.UTF-8"}
        version = subprocess.check_output(
            [str(python), "-S", "-c", "import sys;print('%d.%d'%sys.version_info[:2])"], env=env, text=True).strip()
        packages = python.parent.parent / "lib" / ("python" + version) / "site-packages"
        env["PYTHONPATH"] = os.pathsep.join((str(tree), str(packages)))
        subprocess.run([str(python), "-S", "-m", "pytest", "-q", "--basetemp", str(root / "pytest-tmp"),
                        "-o", "cache_dir=" + str(root / "pytest-cache"), str(test.relative_to(tree))],
                       cwd=tree, env=env, check=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
