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

    def test_release_helper_digest_is_exact(self):
        root=Path(__file__).resolve().parents[2]
        digest=source.helper_digest((root/"deploy/gateway/legacy_photo.py").read_bytes(),
                                    (root/"deploy/gateway/standalone_photo_adapter.py").read_bytes())
        self.assertIn(digest,(root/"src/gateway/standalone-photo-pin.ts").read_text())

if __name__=="__main__":
    unittest.main()
