"""Run separate native photo fixture on an isolated copy of the reviewed public source."""
import argparse
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT=Path(__file__).resolve().parents[2]
sys.path.insert(0,str(ROOT))
from deploy.gateway import standalone_photo_patch as photo, standalone_patch, patches
from deploy.cli import hermes_versions


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument("source",type=Path,help="Disposable pinned public Hermes checkout or exact source archive")
    p.add_argument("--python",type=Path,required=True)
    args=p.parse_args()
    source=args.source.resolve(strict=True)
    python=args.python.absolute()
    if (source/".git").exists():
        head=subprocess.check_output(["git","rev-parse","HEAD"],cwd=source,text=True).strip()
        if head!=photo.SOURCE_REVISION:
            raise ValueError("unreviewed public Hermes revision")
    with tempfile.TemporaryDirectory(prefix="aira-standalone-photo-fixture-") as directory:
        root=Path(directory)
        home=root/"home"
        home.mkdir(mode=0o700)
        tree=root/"hermes-agent"
        shutil.copytree(source,tree,ignore=shutil.ignore_patterns(".git",".venv","venv","node_modules","__pycache__",".env"))
        consumer=tree/photo.CONSUMER
        before=consumer.read_bytes()
        if standalone_patch.classify_source(before)=="original":
            before=standalone_patch.patch_source(before,2)
        elif standalone_patch.classify_source(before)=="patched":
            before=standalone_patch.select_protocol(before,2)
        consumer.write_bytes(photo.patch_consumer(before))
        adapter=tree/photo.ADAPTER
        adapter.write_bytes(photo.patch_adapter(adapter.read_bytes()))
        bridge=tree/photo.BRIDGE
        bridge.write_bytes(photo.patch_bridge(bridge.read_bytes()))
        gateway=ROOT/"deploy/gateway"
        common=(gateway/"legacy_photo.py").read_bytes()
        helper=(gateway/"standalone_photo_adapter.py").read_bytes()
        (tree/"gateway/aira_legacy_photo.py").write_bytes(common)
        (tree/"gateway/aira_photo_transport.py").write_bytes(helper)
        (tree/"gateway/aira_transport.py").write_bytes(hermes_versions.render_document_helper(
            (gateway/"standalone_adapter.py").read_bytes(),(gateway/"standalone_document_adapter.py").read_bytes(),photo.VERSION))
        test=tree/"tests/gateway/test_aira_standalone_photo.py"
        shutil.copyfile(ROOT/"tests/install/hermes_standalone_photo_fixture.py",test)
        env={"PATH":os.environ["PATH"],"HOME":str(home),"HERMES_HOME":str(home),"PYTHONDONTWRITEBYTECODE":"1",
             "PYTEST_DISABLE_PLUGIN_AUTOLOAD":"1","LC_ALL":"C.UTF-8"}
        version=subprocess.check_output([str(python),"-S","-c","import sys;print('%d.%d'%sys.version_info[:2])"],env=env,text=True).strip()
        packages=python.parent.parent/"lib"/("python"+version)/"site-packages"
        env["PYTHONPATH"]=os.pathsep.join((str(tree),str(packages)))
        subprocess.run(["node","--input-type=module","-e",patches.PHOTO_ORIGIN_TEST],cwd=tree,env=env,check=True)
        subprocess.run([str(python),"-S","-m","pytest","-p","pytest_asyncio.plugin","-q","--basetemp",str(root/"pytest-tmp"),
            "-o","cache_dir="+str(root/"pytest-cache"),str(test.relative_to(tree))],cwd=tree,env=env,check=True)
    return 0

if __name__=="__main__":
    sys.exit(main())
