"""Select/revoke the separately verified public web-photo capability without changing v2."""

from __future__ import annotations

import json
import time
from pathlib import Path
from types import SimpleNamespace

from . import compose, configure, hermes, install
from .result import args_error, conflict_error, operational_error, ok_envelope

photo = hermes.photo_patch_module()

COMMAND = "attach-web-photos"
MIMES = ["image/jpeg", "image/png"]


def _parent(args):
    selected = configure.selected_api(args.home)
    if selected["mode"] != "standalone":
        raise conflict_error("capability_unavailable", "Web-photo attachment requires standalone v2.")
    host = json.loads(install.read_owned_text(selected["home"] / "data/standalone/attach-host.json", 8192))
    if host.get("schemaVersion") != 2 or host.get("adapterVersion") != photo.VERSION:
        raise conflict_error("hermes_unsupported", "First attach the reviewed public Hermes v0.23.4 v2 route.")
    plan = hermes._plan(SimpleNamespace(home=str(selected["home"]), repo_root=args.repo_root, profile=host["profile"],
        hermes_dir=host["sourceDir"], hermes_home=host["hermesHome"], protocol="v2", capabilities=None))
    if any(plan["original"][name] != record for name, record in plan["desired"].items()):
        raise conflict_error("hermes_contract_failed", "The typed parent requires an exact completed attachment.")
    if plan["sourceDir"] != plan["hermesHome"] / "hermes-agent":
        raise conflict_error("hermes_unsupported", "Select an exclusive reviewed Hermes checkout.")
    profiles = [plan["hermesHome"]] + list((plan["hermesHome"] / "profiles").glob("*"))
    if any(path != plan["profileDir"] and (path / "aira-transport.json").exists() for path in profiles):
        raise conflict_error("hermes_contract_failed", "Another profile uses the source checkout.")
    return plan, host


def _post(plan, body):
    token = install.read_owner_token(plan["home"] / "data/standalone/gateway.token")
    raw = json.dumps({**body, "deadlineMs": int(time.time() * 1000) + 9000}, separators=(",", ":")).encode()
    status, data, kind = compose.http_request(
        f"http://127.0.0.1:{plan['manifest'].corePort}/v3/aira/attach-photo", 10,
        {"Authorization": "Bearer " + token, "Content-Type": "application/json"}, "POST", raw,
        response_limit=4096)
    if kind != "ok" or status != 200:
        raise operational_error("hermes_contract_failed", "The core did not confirm the separate web-photo route.", "verify")
    parsed = json.loads(data)
    if not isinstance(parsed, dict) or set(parsed) != {"schemaVersion", "photo"} or parsed["schemaVersion"] != 3:
        raise ValueError("invalid photo negotiation receipt")
    return parsed["photo"]


def _read_marker(path):
    value = hermes._read(path, private=True, optional=True)
    return json.loads(value[0]) if value else None


def _valid_reply(reply, profile):
    from .hermes_versions import valid_route_id
    return (isinstance(reply, dict) and set(reply) == {"routeId", "profile", "mimes"}
            and reply["profile"] == profile and reply["mimes"] == MIMES and valid_route_id(reply["routeId"]))


def _plan(args):
    plan, host = _parent(args)
    # Revoking only withdraws a right and writes no source file, so it stays allowed with agents installed.
    if args.apply and not args.disable:
        hermes.refuse_agents_attached(plan["home"], plan["sourceDir"].parent)  # _parent proved the root.
    src, profile_dir = plan["sourceDir"], plan["profileDir"]
    roots = Path(args.repo_root) / "deploy/gateway" if args.repo_root else Path(__file__).resolve().parents[1] / "gateway"
    common = (roots / "legacy_photo.py").read_bytes()
    public = (roots / "standalone_photo_adapter.py").read_bytes()
    paths = {"consumer": src / photo.CONSUMER, "native": src / photo.ADAPTER,
             "producer": src / photo.BRIDGE, "common": src / "gateway/aira_legacy_photo.py",
             "helper": src / "gateway/aira_photo_transport.py", "marker": profile_dir / "aira-photo-transport.json"}
    original = {name: hermes._read(path, private=name=="marker", optional=name in ("common","helper","marker"))
                for name,path in paths.items()}
    overlay = plan.get("photoOverlay", False)
    if overlay:
        desired = {name: original[name] for name in ("consumer", "native", "producer", "common", "helper")}
    else:
        if args.disable:
            raise conflict_error("capability_unavailable", "No verified photo overlay is installed.")
        if any(original[name] is not None for name in ("common","helper","marker")):
            raise conflict_error("hermes_contract_failed", "An unfamiliar photo file already exists.")
        desired = {"consumer": (photo.patch_consumer(original["consumer"][0]), original["consumer"][1]),
                   "native": (photo.patch_adapter(original["native"][0]), original["native"][1]),
                   "producer": (photo.patch_bridge(original["producer"][0]), original["producer"][1]),
                   "common": (common, 0o644), "helper": (public,0o644)}
    digest = photo.verified_helper_digest(desired["common"][0], desired["helper"][0])
    for name in ("consumer","native","common","helper"):
        compile(desired[name][0],str(paths[name]),"exec")
    marker = _read_marker(paths["marker"])
    base = {"schemaVersion":3,"adapterVersion":photo.VERSION,"profile":host["profile"],
            "parentRouteId":host["routeId"],"helperSha256":digest}
    if marker is not None:
        if (not isinstance(marker,dict) or set(marker)!={"schemaVersion","state","profile","parentRouteId","routeId","helperSha256","mimes"}
                or any(marker.get(k)!=base[k] for k in ("schemaVersion","profile","parentRouteId","helperSha256"))
                or marker.get("mimes")!=MIMES or marker.get("state") not in ("active","revoked")
                or not hermes.hermes_versions.valid_route_id(marker.get("routeId"))):
            raise ValueError("unverified photo marker")
    return plan,paths,original,desired,base,marker


def run_attach(args, op):
    plan,paths,original,desired,base,marker = _plan(args)
    if args.apply and plan["running"]:
        raise conflict_error("hermes_unsupported", "Stop the selected gateway before changing web-photo authority.",
                             recovery="Stop only the selected profile using its supervisor, then retry.")
    detail={"profile":plan["profile"],"dryRun":not args.apply,"action":"revoke" if args.disable else "connect",
            "mimes":MIMES,"adapterVersion":photo.VERSION,"gatewayRunning":plan["running"]}
    if args.dry_run:
        result=ok_envelope(COMMAND,op,plan["report"]["state"],[],[],plan["report"]["dashboard"])
        result["attach"]=detail
        return result
    if not args.yes:
        raise args_error("An explicit --yes is required with --apply.")
    with install.DeployLock(plan["home"]), hermes.SourceLock(plan["sourceDir"]):
        fresh,paths2,original2,desired2,base2,marker2 = _plan(args)
        if fresh["running"] or (paths,original,desired,base,marker)!=(paths2,original2,desired2,base2,marker2):
            raise conflict_error("hermes_contract_failed", "The selected files or gateway state changed; repeat dry-run.")
        backup = plan["home"] / "data/standalone/photo-attach-backups"
        install.ensure_private_dir(backup)
        backup = backup / op
        backup.mkdir(mode=0o700)
        manifest={}
        for name,record in original.items():
            manifest[name]={"present":record is not None,"mode":record[1] if record else None}
            if record: hermes._write(backup / (name+".orig"),(record[0],0o600))
        install.atomic_write_text(backup/"manifest.json",json.dumps(manifest)+"\n")
        if args.disable:
            # Stop new grants at the adapter first. The compatible core settles its checkpoint
            # evidence before revoking; journal and source suppression remain installed for old MIDs.
            if marker is None:
                receipt = _read_marker(plan["home"]/"data/standalone/hermes-photo.json")
                if isinstance(receipt,dict) and receipt.get("routeId"):
                    marker={"schemaVersion":3,"state":"active","profile":base["profile"],
                            "parentRouteId":base["parentRouteId"],"routeId":receipt["routeId"],
                            "helperSha256":base["helperSha256"],"mimes":MIMES}
                else:
                    raise conflict_error("capability_unavailable","No photo route requires revocation.")
            revoked={**marker,"state":"revoked"}
            hermes._write(paths["marker"],((json.dumps(revoked)+"\n").encode(),0o600))
            receipt = _read_marker(plan["home"]/"data/standalone/hermes-photo.json")
            if isinstance(receipt,dict) and receipt.get("routeId"):
                if receipt["routeId"]!=marker["routeId"] or receipt.get("parentRouteId")!=base["parentRouteId"] or receipt.get("helperSha256")!=base["helperSha256"]:
                    raise ValueError("different active photo generation")
                if _post(plan,{**base,"action":"disconnect","routeId":marker["routeId"]}) is not None:
                    raise ValueError("photo route still active")
        else:
            try:
                for name,record in desired.items():
                    if original[name]!=record: hermes._write(paths[name],record)
                    if hermes._read(paths[name])!=record: raise ValueError("photo source readback mismatch")
            except (OSError,ValueError):
                for name in desired: hermes._write(paths[name],original[name])
                raise
            # A lost connect response must not rotate a committed route. Same parent/helper is idempotent.
            # On ambiguous response keep the dormant overlay; retry connect or revoke while stopped.
            reply=_post(plan,{**base,"action":"connect","mimes":MIMES})
            if not _valid_reply(reply,base["profile"]) or reply["routeId"]==base["parentRouteId"]:
                raise ValueError("invalid photo route readback")
            active={"schemaVersion":3,"state":"active","profile":base["profile"],"parentRouteId":base["parentRouteId"],
                    "routeId":reply["routeId"],"helperSha256":base["helperSha256"],"mimes":MIMES}
            hermes._write(paths["marker"],((json.dumps(active)+"\n").encode(),0o600))
            if _read_marker(paths["marker"])!=active: raise ValueError("photo marker readback mismatch")
        detail["backupId"]=backup.name
    result=ok_envelope(COMMAND,op,plan["report"]["state"],[{"name":"photo_route_verified","ok":True}],
                       ["Gateway remains stopped; start its existing supervisor when ready."],plan["report"]["dashboard"])
    result["attach"]=detail
    return result
