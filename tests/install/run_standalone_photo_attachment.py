"""Exercise the shipped separate attachment CLI against an existing disposable smoke install."""
from __future__ import annotations

import argparse
import json
import time
from pathlib import Path

from smoke import (SECRETS, STEP_TIMEOUT_S, SETUP_TIMEOUT_S, check, compose_base, discover_launcher, http_call,
                   http_gateway, read_private, run, run_json, note)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, required=True)
    parser.add_argument("--profile-home", type=Path, required=True)
    parser.add_argument("--bad-image", required=True)
    args = parser.parse_args()
    home = args.home.resolve(strict=True)
    profile = args.profile_home.resolve(strict=True)
    source = profile / "hermes-agent"
    # Only the explicitly disposable installation created by the preceding smoke may be used.
    manifest = json.loads((home / "install.json").read_text())
    check(home.name == "aira-install" and profile.name == "aira-hermes-profile"
          and manifest.get("mode") == "standalone" and source.is_dir(),
          "photo_fixture", "Select the disposable smoke installation and its pinned profile.")
    launcher = discover_launcher()
    owner = read_private(home / "data/standalone/owner.token", "Fixture owner token")
    token = read_private(home / "data/standalone/gateway.token", "Fixture gateway token")
    SECRETS.extend([owner, token])
    site, core = manifest["sitePort"], manifest["corePort"]
    project = manifest["project"]
    try:
        code, setup = run_json(launcher, ["setup", "--home", str(home), "--no-open"], SETUP_TIMEOUT_S)
        check(code == 0 and setup.get("state", {}).get("service") == "running"
              and setup.get("imageId") == manifest["imageId"], "photo_setup",
              f"Fixture did not resume its verified image: {setup.get('error', {}).get('code', code)}.")
        attach = ["attach-hermes", "--home", str(home), "--profile", "default", "--hermes-dir", str(source), "--hermes-home", str(profile)]
        code, _ = run_json(launcher, [*attach, "--apply", "--yes"], STEP_TIMEOUT_S)
        check(code == 0, "photo_parent", "Could not reselect the original attachment.")
        code, result = run_json(launcher, [*attach, "--protocol", "v2", "--apply", "--yes"], STEP_TIMEOUT_S)
        check(code == 0 and result.get("attach", {}).get("protocol") == "v2", "photo_parent", "Could not select the typed parent.")
        parent_marker = profile / "aira-transport.json"
        parent_bytes = parent_marker.read_bytes()
        parent_route = json.loads(parent_bytes)["routeId"]
        photo = ["attach-web-photos", "--home", str(home)]
        marker = profile / "aira-photo-transport.json"
        activation = home / "data/web-photo-activation.json"
        route_receipt = home / "data/standalone/hermes-photo.json"
        code, plan = run_json(launcher, [*photo, "--dry-run"], STEP_TIMEOUT_S)
        check(code == 0 and plan.get("attach", {}).get("dryRun") is True and not marker.exists(),
              "photo_dry_run", "Separate dry-run changed the selected profile.")
        code, applied = run_json(launcher, [*photo, "--apply", "--yes"], STEP_TIMEOUT_S)
        check(code == 0 and applied.get("outcome") == "ok", "photo_apply", "Separate installed attachment failed.")
        value = json.loads(marker.read_text())
        route = value["routeId"]
        check(value["state"] == "active" and value["parentRouteId"] == parent_route and route != parent_route
              and marker.stat().st_mode & 0o777 == 0o600 and parent_marker.read_bytes() == parent_bytes,
              "photo_pair", "Separate attachment changed or mismatched its typed parent.")
        status, health, _ = http_call(site, "GET", "/owner-api/core/health", token=owner)
        check(status == 200 and health.get("capabilities", {}).get("outboundPhotos") is True,
              "photo_health", "The candidate did not report the negotiated outbound capability.")
        marker_bytes = marker.read_bytes()
        code, _ = run_json(launcher, [*photo, "--apply", "--yes"], STEP_TIMEOUT_S)
        check(code == 0 and marker.read_bytes() == marker_bytes, "photo_repeat", "Identical attachment rotated the generation.")
        def passes(mid, generation):
            event = {"schemaVersion": 3, "routeId": generation, "profile": "default", "platform": "whatsapp",
                     "kind": "dm", "chat": "photo-smoke-fixture", "sender": "photo-smoke-fixture", "mid": mid,
                     "text": "synthetic ordinary pending message", "provenance": "authored", "eventAtMs": int(time.time()) * 1000}
            status, reply = http_gateway(core, "/v3/aira/photo/ingress", token, event)
            check(status == 200 and reply == {"schemaVersion": 3,"disposition":"pass","phase":"final","deliveries":[]},
                  "photo_pass", "The separate route did not explicitly pass a new pending event.")
            typed = {k: v for k, v in event.items() if k not in ("provenance", "eventAtMs")}
            typed.update(schemaVersion=2, routeId=parent_route)
            status, reply = http_gateway(core, "/v2/aira/turn", token, typed)
            check(status == 200 and reply == {"schemaVersion": 2,"disposition":"no_reply","deliveries":[]},
                  "photo_parent", "Ordinary typed pending ingress changed.")
        passes("active-pass", route)
        # Simulate the exact missing activation proof of a portable restore in this disposable fixture.
        activation.unlink()
        passes("restored-pass", route)
        code, _ = run_json(launcher, [*photo, "--apply", "--yes"], STEP_TIMEOUT_S)
        new_route = json.loads(marker.read_text())["routeId"]
        check(code == 0 and new_route != route and activation.is_file(), "photo_restore", "Restored route was not explicitly rotated.")
        code, refused = run_json(launcher, ["update", "--home", str(home), "--image", args.bad_image], STEP_TIMEOUT_S)
        check(code != 0 and refused.get("error", {}).get("code") == "capability_revocation_required",
              "photo_update_guard", "Image switch was not gated on separate revocation.")
        code, _ = run_json(launcher, [*photo, "--disable", "--apply", "--yes"], STEP_TIMEOUT_S)
        check(code == 0 and json.loads(marker.read_text())["state"] == "revoked"
              and json.loads(route_receipt.read_text()) == {"schemaVersion":3,"state":"disconnected"}
              and parent_marker.read_bytes() == parent_bytes, "photo_revoke", "Paired revocation did not preserve the parent.")
        passes("revoked-pass", new_route)
        code, failed = run_json(launcher, ["update", "--home", str(home), "--image", args.bad_image], 300)
        check(code == 1 and failed.get("error", {}).get("code") == "update_rolled_back", "photo_rollback", "Revoked pair did not survive tested rollback.")
        passes("rollback-pass", new_route)
        note("separate photo CLI: exact install, repeat, restore fencing, revocation and rollback passed")
    finally:
        code, _, _ = run([*compose_base(home, project), "down"], STEP_TIMEOUT_S)
        check(code == 0, "photo_teardown", "Could not tear down the disposable photo fixture.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
