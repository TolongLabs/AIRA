"""Host photo overlay transactions; never operate on a real installation."""
import contextlib
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from deploy.cli import standalone_photo as photos
from deploy.cli.result import CommandError
from deploy.gateway import standalone_photo_patch as source

PARENT="00000000-0000-4000-8000-000000000001"
ROUTE="00000000-0000-4000-8000-000000000002"

class PhotoAttachmentTests(unittest.TestCase):
    def fixture(self, root):
        home=root/"install"
        private=home/"data/standalone"
        private.mkdir(parents=True,mode=0o700)
        profile=root/"profile"
        profile.mkdir(mode=0o700)
        checkout=root/"source"
        checkout.mkdir()
        paths={name:checkout/name for name in ("consumer","native","producer","common","helper")}
        paths["marker"]=profile/"aira-photo-transport.json"
        original={name:None for name in paths}
        for name in ("consumer","native","producer"):
            paths[name].write_bytes(b"old")
            original[name]=(b"old",0o644)
        desired={name:(b"new",0o644) for name in ("consumer","native","producer","common","helper")}
        plan={"home":home,"sourceDir":checkout,"profile":"fixture","running":False,
              "report":{"state":{"service":"running"},"dashboard":{}}}
        base={"schemaVersion":3,"adapterVersion":source.VERSION,"profile":"fixture","parentRouteId":PARENT,"helperSha256":"a"*64}
        args=SimpleNamespace(apply=True,dry_run=False,disable=False,yes=True)
        return plan,paths,original,desired,base,args

    def test_connect_writes_verified_private_marker_and_keeps_existing_parent(self):
        with TemporaryDirectory() as folder:
            plan,paths,original,desired,base,args=self.fixture(Path(folder))
            with patch.object(photos,"_plan",return_value=(plan,paths,original,desired,base,None)), \
                 patch.object(photos.install,"DeployLock",side_effect=lambda _:contextlib.nullcontext()), \
                 patch.object(photos.hermes,"SourceLock",side_effect=lambda _:contextlib.nullcontext()), \
                 patch.object(photos,"_post",return_value={"routeId":ROUTE,"profile":"fixture","mimes":photos.MIMES}) as post:
                photos.run_attach(args,"photo-test")
                post.assert_called_once_with(plan,{**base,"action":"connect","mimes":photos.MIMES})
                value=json.loads(paths["marker"].read_text())
                self.assertEqual(value["routeId"],ROUTE)
                self.assertEqual(value["parentRouteId"],PARENT)
                self.assertEqual(paths["marker"].stat().st_mode & 0o777,0o600)
                self.assertTrue(all(paths[name].read_bytes()==b"new" for name in desired))

    def test_revoke_keeps_ingress_suppression_and_retries_uncertain_disconnect(self):
        with TemporaryDirectory() as folder:
            plan,paths,original,desired,base,args=self.fixture(Path(folder))
            marker={"schemaVersion":3,"state":"revoked","profile":"fixture","parentRouteId":PARENT,
                    "routeId":ROUTE,"helperSha256":base["helperSha256"],"mimes":photos.MIMES}
            paths["marker"].write_text(json.dumps(marker))
            paths["marker"].chmod(0o600)
            original["marker"]=(paths["marker"].read_bytes(),0o600)
            receipt=plan["home"]/"data/standalone/hermes-photo.json"
            receipt.write_text(json.dumps({**base,"routeId":ROUTE,"mimes":photos.MIMES}))
            receipt.chmod(0o600)
            args.disable=True
            def disconnect(_plan,body):
                self.assertEqual(json.loads(paths["marker"].read_text())["state"],"revoked")
                self.assertEqual(body,{**base,"action":"disconnect","routeId":ROUTE})
                return None
            with patch.object(photos,"_plan",return_value=(plan,paths,original,desired,base,marker)), \
                 patch.object(photos.install,"DeployLock",side_effect=lambda _:contextlib.nullcontext()), \
                 patch.object(photos.hermes,"SourceLock",side_effect=lambda _:contextlib.nullcontext()), \
                 patch.object(photos,"_post",side_effect=disconnect) as post:
                photos.run_attach(args,"photo-revoke")
                self.assertEqual(post.call_count,1)
                self.assertEqual(paths["consumer"].read_bytes(),b"old")

    def test_running_gateway_cannot_change_pair(self):
        with TemporaryDirectory() as folder:
            plan,paths,original,desired,base,args=self.fixture(Path(folder))
            plan["running"]=True
            with patch.object(photos,"_plan",return_value=(plan,paths,original,desired,base,None)),patch.object(photos,"_post") as post:
                with self.assertRaises(CommandError):
                    photos.run_attach(args,"photo-running")
                post.assert_not_called()
                self.assertFalse(paths["marker"].exists())

    def test_existing_overlay_reuses_installed_digest_on_reapply_and_revoke(self):
        repo = Path(__file__).resolve().parents[2]
        templates = repo / "deploy/gateway"
        new_pair = ((templates / "legacy_photo.py").read_bytes(), (templates / "standalone_photo_adapter.py").read_bytes())
        old_pair = (b"# synthetic old common", b"# synthetic old public")
        old_digest = "e4bc436c875f988a44572b753e35739126e3d489c52036919770576086741087"
        real_digest = source.helper_digest

        def digest(common, public):
            # Model the historical exact-byte pair without shipping a second copy of the helper.
            return old_digest if (common, public) == old_pair else real_digest(common, public)

        for pair in (old_pair, new_pair):
            with self.subTest(digest=digest(*pair)), TemporaryDirectory() as folder:
                plan, _, _, _, _, args = self.fixture(Path(folder))
                src, profile = plan["sourceDir"], Path(folder) / "profile"
                plan.update(profileDir=profile, photoOverlay=True)
                args.repo_root = repo
                host = {"profile": "fixture", "routeId": PARENT}
                paths = [src / name for name in (source.CONSUMER, source.ADAPTER, source.BRIDGE,
                         "gateway/aira_legacy_photo.py", "gateway/aira_photo_transport.py")]
                for path, data in zip(paths, (b"# consumer", b"# native", b"# bridge", *pair)):
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_bytes(data)
                marker = profile / "aira-photo-transport.json"
                marker.write_text(json.dumps({"schemaVersion": 3, "state": "active", "profile": "fixture",
                    "parentRouteId": PARENT, "routeId": ROUTE, "helperSha256": digest(*pair), "mimes": photos.MIMES}))
                marker.chmod(0o600)
                receipt = plan["home"] / "data/standalone/hermes-photo.json"
                receipt.write_text(marker.read_text())
                receipt.chmod(0o600)
                before = {path: path.read_bytes() for path in paths}
                with patch.object(photos, "_parent", return_value=(plan, host)), \
                     patch.object(source, "helper_digest", side_effect=digest), \
                     patch.object(photos.install, "DeployLock", side_effect=lambda _: contextlib.nullcontext()), \
                     patch.object(photos.hermes, "SourceLock", side_effect=lambda _: contextlib.nullcontext()), \
                     patch.object(photos, "_post", return_value={"routeId": ROUTE, "profile": "fixture", "mimes": photos.MIMES}) as post:
                    photos.run_attach(args, "photo-repeat")
                    self.assertEqual(post.call_args.args[1]["helperSha256"], digest(*pair))
                    self.assertEqual(json.loads(marker.read_text())["routeId"], ROUTE)
                    args.disable = True
                    post.return_value = None
                    photos.run_attach(args, "photo-disable")
                    self.assertEqual(post.call_args.args[1]["helperSha256"], digest(*pair))
                    self.assertEqual(json.loads(marker.read_text())["state"], "revoked")
                    self.assertEqual({path: path.read_bytes() for path in paths}, before)
                    paths[-1].write_bytes(pair[-1] + b"\n# foreign")
                    with self.assertRaises(ValueError):
                        photos._plan(args)

    def test_new_overlay_installs_current_templates_and_digest(self):
        repo = Path(__file__).resolve().parents[2]
        templates = repo / "deploy/gateway"
        pair = ((templates / "legacy_photo.py").read_bytes(), (templates / "standalone_photo_adapter.py").read_bytes())
        with TemporaryDirectory() as folder:
            plan, _, _, _, _, args = self.fixture(Path(folder))
            src, profile = plan["sourceDir"], Path(folder) / "profile"
            plan.update(profileDir=profile, photoOverlay=False)
            args.repo_root = repo
            host = {"profile": "fixture", "routeId": PARENT}
            for rel in (source.CONSUMER, source.ADAPTER, source.BRIDGE):
                path = src / rel
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(b"# original fixture")
            with patch.object(photos, "_parent", return_value=(plan, host)), \
                 patch.object(source, "patch_consumer", return_value=b"# patched consumer"), \
                 patch.object(source, "patch_adapter", return_value=b"# patched native"), \
                 patch.object(source, "patch_bridge", return_value=b"// patched bridge"):
                _, _, _, desired, base, marker = photos._plan(args)
                self.assertEqual((desired["common"][0], desired["helper"][0]), pair)
                self.assertEqual(base["helperSha256"], source.helper_digest(*pair))
                self.assertIsNone(marker)
                self.assertNotEqual(base["helperSha256"], "e4bc436c875f988a44572b753e35739126e3d489c52036919770576086741087")

    def test_release_helper_digest_is_exact(self):
        root=Path(__file__).resolve().parents[2]
        digest=source.helper_digest((root/"deploy/gateway/legacy_photo.py").read_bytes(),
                                    (root/"deploy/gateway/standalone_photo_adapter.py").read_bytes())
        pins = (root/"src/gateway/standalone-photo-pin.ts").read_text()
        self.assertIn(digest, pins)
        self.assertIn("e4bc436c875f988a44572b753e35739126e3d489c52036919770576086741087", pins)

if __name__=="__main__":
    unittest.main()
