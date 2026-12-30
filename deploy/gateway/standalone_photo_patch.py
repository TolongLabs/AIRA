"""Exact public v0.23.4 photo insertion, preserving the typed and scheduler baselines."""

from __future__ import annotations
import hashlib
from . import patches, standalone_patch, standalone_scheduler_patch

VERSION = "hermes-v0.23.4"
VERIFIED_HELPER_DIGESTS = (
    "e4bc436c875f988a44572b753e35739126e3d489c52036919770576086741087",
    "04bb30f8e0c6f2cf9a6c6839f051f4bcea8e8c9e24805a531d1658eaf47ec165",
    "242542edd6da639f51815037c034e85029b1536e91dd6b0371bcd6a8c5159d3d",
    "13edcad3574b1fe084a0ebcb332049f66f983cad6e2155672b7252dc343e8185",
    "07dce533cfc4f362718c7a8860f6583f4690560dea9bd18a422d0c52b187ce2f",
    "7afc97b584abaa6aa4b2bebb83aa586550ac73a0278dc86f4159d7e3a747825d",
)
SOURCE_REVISION = "8fc0374447313e276f6b9a2764bfc750190c966a"
CONSUMER = standalone_patch.TARGET
ADAPTER = standalone_scheduler_patch.TARGET
BRIDGE = "scripts/whatsapp-bridge/bridge_helpers.js"
BRIDGE_SHA256 = "93e3e7500c37f9f7b665e4c76fbc84caea66e5fa9bba4e60f8ac02b5704f3ffc"
CONSUMER_FIND = b'''                        from gateway.aira_transport import route_typed as _aira_route
                        return True, await _aira_route(_aira_marker, event, source, runner)
'''
CONSUMER_REPLACE = b'''                        # AIRA: the separate native photo generation owns exact admitted events.
                        from gateway.aira_photo_transport import route_photo
                        if await route_photo(_aira_marker, event, source, runner):
                            return True, None
                        from gateway.aira_transport import route_typed as _aira_route
                        return True, await _aira_route(_aira_marker, event, source, runner)
'''
START = standalone_scheduler_patch.START_ANCHOR
STOP = standalone_scheduler_patch.STOP_ANCHOR
START_PHOTO = START + b'''        # AIRA: restart recovery for the selected photo generation.
        from gateway.aira_photo_transport import start_photo
        start_photo(self, self._profile_home / "aira-transport.json")
'''
STOP_PHOTO = STOP + b'''        from gateway.aira_photo_transport import stop_photo
        await stop_photo(self)
'''
BATCH = b'''            if event.message_type == MessageType.TEXT:
                self._enqueue_text_event(event)
'''
BATCH_PHOTO = b'''            from gateway.aira_photo_transport import isolate_text
            if event.message_type == MessageType.TEXT and not isolate_text(self, event):
                self._enqueue_text_event(event)
'''

def _replace(body, before, after):
    if body.count(before) != 1:
        raise ValueError("photo patch anchor mismatch")
    return body.replace(before, after, 1)

def patch_consumer(body):
    if standalone_patch.classify_source(body) != "typed":
        raise ValueError("photo generation needs the exact typed consumer")
    return _replace(body, CONSUMER_FIND, CONSUMER_REPLACE)

def patch_adapter(body):
    if standalone_scheduler_patch.classify_source(body) not in ("original", "patched"):
        raise ValueError("photo generation needs the exact public native adapter")
    for before, after in ((START, START_PHOTO), (STOP, STOP_PHOTO), (BATCH, BATCH_PHOTO)):
        body = _replace(body,before,after)
    return body

def patch_bridge(body):
    if hashlib.sha256(body).hexdigest() != BRIDGE_SHA256:
        raise ValueError("unverified public bridge producer")
    return _replace(body, patches.PHOTO_ORIGIN_FIND.encode(), patches.PHOTO_ORIGIN_REPLACE.encode().replace(b"legacy-photo:", b"standalone-photo:"))

def restore_consumer(body):
    original = _replace(body, CONSUMER_REPLACE, CONSUMER_FIND)
    if patch_consumer(original) != body:
        raise ValueError("foreign photo consumer")
    return original

def restore_adapter(body):
    original = body
    for before, after in ((BATCH_PHOTO,BATCH),(STOP_PHOTO,STOP),(START_PHOTO,START)):
        original = _replace(original,before,after)
    if patch_adapter(original)!=body:
        raise ValueError("foreign photo adapter")
    return original

def restore_bridge(body):
    original=_replace(body, patches.PHOTO_ORIGIN_REPLACE.encode().replace(b"legacy-photo:",b"standalone-photo:"), patches.PHOTO_ORIGIN_FIND.encode())
    if patch_bridge(original)!=body:
        raise ValueError("foreign photo producer")
    return original

def helper_digest(common, helper):
    return hashlib.sha256(common+b"\0"+helper).hexdigest()


def verified_helper_digest(common, helper):
    digest = helper_digest(common, helper)
    if digest not in VERIFIED_HELPER_DIGESTS:
        raise ValueError("unverified photo helper pair")
    return digest
