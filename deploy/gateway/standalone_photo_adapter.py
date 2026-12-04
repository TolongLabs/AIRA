"""Opt-in, post-admission native web-photo transport for the pinned public Hermes profile.

Installed beside the existing typed helper. Reuses the private event journal and claim protocol
without changing v1/v2 schemas. Only the exact separately negotiated profile can prepare images.
"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

from gateway import aira_legacy_photo as common
from gateway.aira_transport import read_typed_marker

MARKER = "aira-photo-transport.json"
MIMES = ["image/jpeg", "image/png"]


def helper_digest():
    # The release allowlist covers both installed modules, not an adapter's self-declared capability.
    root = Path(__file__).resolve().parent
    return hashlib.sha256((root / "aira_legacy_photo.py").read_bytes() + b"\0" + Path(__file__).read_bytes()).hexdigest()


def read_photo_marker(parent):
    path = Path(parent).parent / MARKER
    value = json.loads(common._read_private(path, 4096), object_pairs_hook=common._unique)
    required = {"schemaVersion", "state", "profile", "parentRouteId", "routeId", "helperSha256", "mimes"}
    if (not isinstance(value, dict) or set(value) != required or value["schemaVersion"] != 3
            or value["state"] not in ("active", "revoked") or not common._matches(common.PROFILE, value["profile"])
            or not common._matches(common.ROUTE, value["routeId"]) or not common._matches(common.ROUTE, value["parentRouteId"])
            or value["routeId"] == value["parentRouteId"] or value["helperSha256"] != helper_digest()
            or value["mimes"] != MIMES):
        raise ValueError("invalid photo marker")
    return value


def active(parent):
    try:
        return read_photo_marker(parent)["state"] == "active"
    except FileNotFoundError:
        return False
    except Exception:
        return True  # malformed selected marker must never authorize old-path replay


def configuration(parent):
    photo = read_photo_marker(parent)
    typed = read_typed_marker(parent)
    if (photo["state"] != "active" or typed["state"] != "active"
            or photo["profile"] != typed["profile"] or photo["parentRouteId"] != typed["routeId"]):
        raise ValueError("photo marker is not paired to the current typed route")
    return {"routeId": photo["routeId"], "profile": photo["profile"], "port": typed["port"], "token": typed["token"]}


def ingress_evidence(event):
    evidence = common._ingress(event)
    if evidence["provenance"] != "authored":
        return evidence
    raw = event.raw_message
    # The pinned native producer preserved original text. Any post-admission rewrite or merge
    # that isn't the stock mention normalization loses photo authority.
    if (event.text != common._stock_text(raw)
            or getattr(event, "internal", False) or getattr(event, "reply_expected", None) is False):
        evidence.pop("quote", None)
        evidence.update(text="", provenance="unknown")
    return evidence


class NativeAdapter:
    """The same checked native methods as the public typed adapter, one attempt per claimed item."""
    def __init__(self, target):
        self.target = target

    def __getattr__(self, name):
        return getattr(self.target, name)

    async def _aira_photo_send_bubble(self, chat, content):
        from plugins.platforms.whatsapp.adapter import to_whatsapp_jid
        from gateway.platforms.base import SendResult
        if (not content or len(content.encode("utf-16-le")) // 2 > min(4095, self._outgoing_chunk_limit())
                or await self.target._bridge_unavailable()):
            return None  # definite refusal before calling the bridge
        result = await self.target._post_bridge_message("send", {"chatId": to_whatsapp_jid(chat), "message": content}, timeout=30)
        response = getattr(result, "raw_response", None)
        if isinstance(response, dict):
            ids = response.get("messageIds")
            native_id = getattr(result, "message_id", None)
            if (response.get("success") is False or (ids is not None and ids != [native_id])
                    or ("messageId" in response and response["messageId"] != native_id)):
                return SendResult(success=False)
        return result


def _instance(adapter, parent):
    parent = Path(parent).absolute()
    helper = getattr(adapter, "_aira_photo_helper", None)
    if helper is None:
        helper = common.LegacyPhoto(NativeAdapter(adapter), parent.parent,
            configuration=lambda: configuration(parent), active=lambda: active(parent), ingress=ingress_evidence)
        adapter._aira_photo_helper = helper
    elif helper.home != parent.parent:
        raise ValueError("foreign photo profile")
    return helper


def isolate_text(adapter, event):
    # Core batches ordinary passed events itself. Keep the individual native MID intact
    # through the public post-admission boundary while the photo generation is selected.
    parent = Path(adapter._profile_home) / "aira-transport.json"
    if active(parent):
        return True
    if not (parent.parent / "aira-photo-journal.json").exists():
        return False
    # Revocation keeps tombstones authoritative: do not merge their MIDs
    # into an ordinary event that could pass the old typed route.
    try:
        records = _instance(adapter, parent)._load()
        return any(key in records for key in common._possible_keys(event))
    except Exception:
        return True


def start_photo(adapter, parent):
    helper = _instance(adapter, parent)
    helper.start()
    return helper


async def stop_photo(adapter):
    helper = getattr(adapter, "_aira_photo_helper", None)
    if helper is not None:
        await helper.stop()


async def route_photo(parent, event, source, runner):
    """True consumed; False allows the unchanged typed route. Called inside routed post-admission."""
    if not active(parent) and not (Path(parent).parent / "aira-photo-journal.json").exists():
        return False
    target = runner._delivery_adapter_for(source)
    if target is None:
        return True
    helper = _instance(target, parent)
    raw = getattr(event, "raw_message", None)
    # Only text with original native binding can enter this new capability. All other
    # media retains the existing typed path, unless the event has an owned tombstone.
    known = any(key in helper._load() for key in common._possible_keys(event))
    if not known and (not isinstance(raw, dict) or raw.get("nativeType") not in ("conversation", "extendedTextMessage")):
        return False
    consumed = await helper.handle(event)
    helper.start()
    return consumed
