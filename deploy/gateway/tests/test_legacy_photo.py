"""Synthetic loopback protocol tests for the owner legacy photo adapter."""
import base64
import asyncio
import hashlib
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from deploy.gateway import legacy_photo, patches
from tests.install.run_hermes_legacy_photo_fixture import copy_owner_baseline

ROUTE = "12345678-1234-4123-8123-123456789abc"
TOKEN = "synthetic-token-for-loopback-fixture"
IMAGE = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGOUbLjDwMDAxMDAwMDAAAAQ4wF5F9HjJgAAAABJRU5ErkJggg==")

STICKER = base64.b64decode("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEAAUAmJaQAA3AA/v89WQAA")

def sticker(data=STICKER):
    return {"sha256": hashlib.sha256(data).hexdigest(), "base64": base64.b64encode(data).decode()}


def event(mid="fixture-mid", **raw):
    data = {"chatId": "fixture-chat@lid", "senderId": "fixture-member@lid", "messageId": mid,
            "isGroup": False, "fromOwner": False, "body": "/photo fixture",
            "nativeType": "conversation", "hasQuotedMessage": False,
            "readReceiptKey": {"id": mid, "fromMe": False},
            "airaPhotoOrigin": {"text": "/photo fixture", "provenance": "authored", "fromMe": False,
                                "forwarded": False, "quoted": False}, **raw}
    source = SimpleNamespace(platform=SimpleNamespace(value="whatsapp"), chat_id=data["chatId"],
                             user_id=data["senderId"], chat_type="group" if data["isGroup"] else "dm",
                             profile=None, is_bot=False, user_id_alt=None)
    return SimpleNamespace(source=source, message_id=mid, raw_message=data, text="scope-stamped text",
                           reply_to_message_id=None, reply_to_text=None, reply_to_is_own_message=False)


def manifest(phase, deliveries=(), disposition="owned"):
    return {"schemaVersion": 3, "disposition": disposition, "phase": phase, "deliveries": list(deliveries)}


class TimestampEvidenceTests(unittest.TestCase):
    def test_only_native_timestamp_is_used_and_long_is_decoded(self):
        for raw in (1796240000, "1796240000", {"low":1796240000,"high":0,"unsigned":True}):
            self.assertEqual(legacy_photo._ingress(event(timestamp=raw))["eventAtMs"],1796240000000)
        for raw in (None, True, -1, {"low":1,"high":2,"unsigned":True}):
            self.assertNotIn("eventAtMs",legacy_photo._ingress(event(timestamp=raw)))


class OwnerBaselineFixtureTests(unittest.TestCase):
    def test_both_validators_require_exact_overlays_across_all_seven_sources(self):
        registry = {p["name"]: p for p in patches.patches()}
        photo = registry["legacy-photo"]
        independent = [registry[name] for name in ("context-from-core", "agents-first", "bridge-mentions")]

        def edits(overlay):
            targets = overlay.get("targets") or [overlay["target"]] * len(overlay["edits"])
            return zip(targets, overlay["edits"])

        baseline = {rel: b"fixture\n" for rel in patches.PHOTO_FILES}
        for overlay in [photo, *independent]:
            for rel, (before, _) in edits(overlay):
                baseline[rel] += before.encode() + b"\n"
        with tempfile.TemporaryDirectory() as directory, patch.object(
            patches.subprocess, "check_output", return_value=patches.PHOTO_PIN
        ), patch.object(patches, "PHOTO_BASELINES", ((), patches.photo_hashes(baseline))):
            source, tree = Path(directory) / "source", Path(directory) / "tree"
            for rel in baseline:
                for root in (source, tree):
                    (root / rel).parent.mkdir(parents=True, exist_ok=True)
                    (root / rel).touch()
            (source / "gateway/aira_legacy_photo.py").write_bytes(Path(legacy_photo.__file__).read_bytes())

            for revision in (photo["previous"], photo):
                for order in ([revision, *independent], [*independent, revision]):
                    files = baseline.copy()
                    for overlay in order:
                        for rel, (before, after) in edits(overlay):
                            self.assertEqual(files[rel].count(before.encode()), 1)
                            files[rel] = files[rel].replace(before.encode(), after.encode())
                    for rel, data in files.items():
                        (source / rel).write_bytes(data)

                    def supported():
                        texts = {rel: (source / rel).read_bytes().decode() for rel in revision["targets"]}
                        return patches._photo_source_supported(revision, source, texts)

                    self.assertTrue(supported())
                    installed = source / "gateway/aira_agents.py"

                    def check_agent():
                        return patches.apply_patch(registry["agents-first"], source, check_only=True, python="python3")

                    installed.write_bytes(b"wrong revision")
                    self.assertFalse(check_agent())
                    installed.write_bytes((Path(patches.__file__).parent / "aira_agents.py").read_bytes())
                    self.assertTrue(check_agent())
                    copy_owner_baseline(source, tree)
                    self.assertEqual({rel: (tree / rel).read_bytes() for rel in baseline}, baseline)
                    for rel, data in files.items():
                        (source / rel).write_bytes(data + b" ")
                        self.assertFalse(supported(), rel)
                        self.assertFalse(check_agent(), rel)
                        with self.assertRaises(ValueError):
                            copy_owner_baseline(source, tree)
                        (source / rel).write_bytes(data)
                    for overlay in independent:
                        rel, (_, after) = next(edits(overlay))
                        changed = files[rel].replace(after.encode(), after.replace("[aira]", "[aira] ", 1).encode())
                        (source / rel).write_bytes(changed)
                        self.assertFalse(supported(), overlay["name"])
                        with self.assertRaises(ValueError):
                            copy_owner_baseline(source, tree)
                        (source / rel).write_bytes(files[rel])

    def test_copy_requires_the_complete_owner_tuple_and_only_reviewed_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            owner, tree = root / "owner", root / "tree"
            reviewed, original = [], []
            for index, rel in enumerate(patches.PHOTO_FILES):
                source, target = owner / rel, tree / rel
                source.parent.mkdir(parents=True, exist_ok=True)
                target.parent.mkdir(parents=True, exist_ok=True)
                data = f"fixture-owner-{index}".encode()
                stock = f"fixture-stock-{index}".encode()
                source.write_bytes(data)
                target.write_bytes(stock)
                reviewed.append(hashlib.sha256(data).hexdigest())
                original.append(hashlib.sha256(stock).hexdigest())
            (owner / "unreviewed.txt").write_text("fixture only")
            with patch.object(patches, "PHOTO_BASELINES", (tuple(original), tuple(reviewed))):
                with self.assertRaisesRegex(ValueError, "exact reviewed owner baseline"):
                    copy_owner_baseline(tree, tree)
                self.assertEqual(tuple(hashlib.sha256((tree / rel).read_bytes()).hexdigest()
                                       for rel in patches.PHOTO_FILES), tuple(original))
                copy_owner_baseline(owner, tree)
                self.assertEqual(tuple(hashlib.sha256((tree / rel).read_bytes()).hexdigest()
                                       for rel in patches.PHOTO_FILES), tuple(reviewed))
            self.assertFalse((tree / "unreviewed.txt").exists())


class Native:
    def __init__(self):
        self.calls = []
        self.authorized = True
        self.result = SimpleNamespace(success=True, message_id="fixture-native-id")

    def _is_sender_authorized(self, *_):
        return self.authorized

    async def send_image_file(self, chat, path):
        file = Path(path)
        self.calls.append(("sticker", chat, file.read_bytes(), file.parent.name, file.name, file.stat().st_mode & 0o777)
                          if file.suffix == ".webp" else
                          ("image", chat, file.read_bytes(), file.suffix, file.stat().st_mode & 0o777))
        return self.result

    async def _aira_photo_send_bubble(self, chat, text):
        self.calls.append(("text", chat, text))
        return SimpleNamespace(success=True, message_id=f"fixture-text-{len(self.calls)}")

    def _outgoing_chunk_limit(self):
        return 4095

    async def send_document(self, chat, path, file_name):
        self.calls.append(("document", chat, Path(path).read_bytes(), file_name))
        return self.result


class LegacyPhotoTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        token = self.home / "secret"
        token.write_text(TOKEN)
        token.chmod(0o600)
        self.calls = []
        self.native = Native()
        self.responses = []

        owner = self

        class Endpoint(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                owner.assertEqual(self.headers.get("Authorization"), "Bearer " + TOKEN)
                owner.calls.append((self.path.rsplit("/", 1)[1], json.loads(self.rfile.read(int(self.headers["Content-Length"])))))
                if not owner.responses:
                    self.send_response(503)
                    self.end_headers()
                    return
                response = owner.responses.pop(0)
                status, value = response if isinstance(response, tuple) else (200, response)
                data = json.dumps(value).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Endpoint)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(thread.join)
        self.addCleanup(server.shutdown)
        env = patch.dict(os.environ, {"AIRA_CORE_URL": f"http://127.0.0.1:{server.server_port}",
                                     "AIRA_PHOTO_ROUTE_ID": ROUTE, "AIRA_PHOTO_PROFILE": "default",
                                     "AIRA_PHOTO_TOKEN_FILE": str(token)}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        exact = patch.object(legacy_photo, "_exact_native_text", return_value=True, create=True)
        exact.start()
        self.addCleanup(exact.stop)
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)

    async def test_claim_before_native_effect_and_ack_then_resume_final(self):
        self.responses = [manifest("prepared", [{"id": "fixture-image", "kind": "image"}]),
                          {"schemaVersion": 3, "delivery": {"id": "fixture-image", "kind": "image",
                            "mime": "image/png", "sha256": hashlib.sha256(IMAGE).hexdigest(),
                            "base64": base64.b64encode(IMAGE).decode()}},
                          {"schemaVersion": 3, "accepted": True},
                          manifest("final", [{"id": "fixture-text", "kind": "text"}]),
                          {"schemaVersion": 3, "delivery": {"id": "fixture-text", "kind": "text",
                                                             "bubbles": ["fourth", "Photo sent."]}},
                          {"schemaVersion": 3, "accepted": True}]
        self.assertTrue(await self.adapter.handle(event()))
        await self.adapter.advance()
        await self.adapter.advance()
        self.assertEqual([action for action, _ in self.calls], ["ingress", "claim", "ack", "resume", "claim", "ack"])
        self.assertEqual(self.native.calls, [("image", "fixture-chat@lid", IMAGE, ".png", 0o600),
                                            ("text", "fixture-chat@lid", "fourth"),
                                            ("text", "fixture-chat@lid", "Photo sent.")])
        self.assertEqual(self.calls[0][1]["text"], "/photo fixture")
        self.assertEqual(self.calls[0][1]["provenance"], "authored")
        self.assertEqual(self.calls[2][1]["outcome"], "confirmed")
        self.assertEqual(self.calls[2][1]["nativeId"], "fixture-native-id")
        self.assertEqual(self.calls[5][1]["textReceipts"], [
            {"nativeMid": "fixture-text-2", "bubbleIndex": 0, "textSha256": hashlib.sha256(b"fourth").hexdigest()},
            {"nativeMid": "fixture-text-3", "bubbleIndex": 1, "textSha256": hashlib.sha256(b"Photo sent.").hexdigest()}])
        self.assertTrue(await self.adapter.handle(event()))
        await self.adapter.advance()
        self.assertEqual(len(self.native.calls), 3)

    async def test_text_then_one_sticker_survives_lost_ack_and_restart(self):
        item = {"id": "fixture-text", "kind": "text"}
        final = manifest("final", [item])
        self.responses = [final, {"schemaVersion": 3, "delivery": {**item,
                          "bubbles": ["first", "second"], "sticker": sticker()}},
                          {"schemaVersion": 3, "accepted": False}]
        self.assertTrue(await self.adapter.handle(event()))
        await self.adapter.advance()
        self.assertEqual(self.native.calls, [("text", "fixture-chat@lid", "first"),
                                            ("text", "fixture-chat@lid", "second"),
                                            ("sticker", "fixture-chat@lid", STICKER, "stickers", "selected.webp", 0o600)])
        self.assertEqual(self.calls[-1][1]["outcome"], "confirmed")
        self.assertNotIn("nativeId", self.calls[-1][1])
        journal = json.loads(self.adapter.path.read_text())
        record = next(iter(journal.values()))
        receipts = [{"nativeMid": "fixture-text-1", "bubbleIndex": 0, "textSha256": hashlib.sha256(b"first").hexdigest()},
                    {"nativeMid": "fixture-text-2", "bubbleIndex": 1, "textSha256": hashlib.sha256(b"second").hexdigest()}]
        self.assertEqual(self.calls[-1][1]["textReceipts"], receipts)
        self.assertEqual(record["attempts"], {"fixture-text": {"kind": "text", "outcome": "confirmed", "acked": False,
                                                                "textReceipts": receipts}})
        self.assertNotIn(sticker()["base64"], self.adapter.path.read_text())
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
        self.responses = [{"schemaVersion": 3, "accepted": True}, final]
        await self.adapter.advance()
        self.assertEqual([action for action, _ in self.calls], ["ingress", "claim", "ack", "ack", "resume"])
        self.assertEqual(self.calls[2], self.calls[3])
        self.assertEqual(len(self.native.calls), 3)
        # A drained journal uses the historical tombstone shape, readable by the prior helper.
        self.assertEqual(set(next(iter(json.loads(self.adapter.path.read_text()).values()))), {"created"})

    async def test_malformed_sticker_claim_fails_before_any_native_effect(self):
        valid = sticker()
        for index, invalid in enumerate((None, [], {**valid, "filename": "other.webp"},
                {**valid, "sha256": "0" * 64}, {**valid, "base64": valid["base64"] + "="},
                sticker(b"RIFF0000WAVE"), sticker(b"not RIFF"), sticker(STICKER + b"x" * 500_000))):
            with self.subTest(index=index):
                item = {"id": f"text-{index}", "kind": "text"}
                self.responses = [manifest("final", [item]), {"schemaVersion": 3, "delivery": {**item,
                                  "bubbles": ["fixture"], "sticker": invalid}}, {"schemaVersion": 3, "accepted": True}]
                self.assertTrue(await self.adapter.handle(event(f"invalid-{index}")))
                await self.adapter.advance()
                self.assertEqual(self.calls[-1][1]["outcome"], "failed")
        self.assertEqual(self.native.calls, [])

    async def test_standalone_custom_configuration_accepts_only_original_text_claim(self):
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home, configuration=lambda: legacy_photo._config())
        for index, extension in enumerate(({}, {"sticker": sticker()})):
            item = {"id": f"text-{index}", "kind": "text"}
            self.responses = [manifest("final", [item]), {"schemaVersion": 3, "delivery": {**item,
                              "bubbles": ["fixture"], **extension}}, {"schemaVersion": 3, "accepted": True}]
            self.assertTrue(await self.adapter.handle(event(f"standalone-{index}")))
            await self.adapter.advance()
            self.assertEqual(self.calls[-1][1]["outcome"], "failed" if extension else "confirmed")
        self.assertEqual(self.native.calls, [("text", "fixture-chat@lid", "fixture")])

    async def test_unproven_native_text_projection_confirms_without_quote_receipts(self):
        item = {"id": "fixture-text", "kind": "text"}
        final = manifest("final", [item])
        self.responses = [final,
                          {"schemaVersion": 3, "delivery": {**item, "bubbles": ["exact text"]}},
                          {"schemaVersion": 3, "accepted": False}]
        with patch.object(legacy_photo, "_exact_native_text", return_value=False):
            self.assertTrue(await self.adapter.handle(event()))
            await self.adapter.advance()
        self.assertEqual(self.calls[-1][1]["outcome"], "confirmed")
        self.assertNotIn("textReceipts", self.calls[-1][1])
        # The upgraded helper still recovers a historical outcome-only pending journal record.
        old_ack = self.calls[-1]
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
        self.responses = [{"schemaVersion": 3, "accepted": True}, final]
        await self.adapter.advance()
        self.assertEqual(self.calls[-2], old_ack)
        self.assertEqual(len(self.native.calls), 1)

    async def test_sticker_uncertainty_does_not_resend_or_change_image_evidence(self):
        for index, result in enumerate((None, SimpleNamespace(success=True, message_id=None),
                                        RuntimeError("synthetic native uncertainty"))):
            with self.subTest(index=index):
                self.native.calls.clear()
                image, text = {"id": f"image-{index}", "kind": "image"}, {"id": f"text-{index}", "kind": "text"}
                final = manifest("final", [text])
                self.responses = [manifest("prepared", [image]), {"schemaVersion": 3, "delivery": {**image,
                                  "mime": "image/png", "sha256": hashlib.sha256(IMAGE).hexdigest(),
                                  "base64": base64.b64encode(IMAGE).decode()}}, {"schemaVersion": 3, "accepted": True},
                                  final, {"schemaVersion": 3, "delivery": {**text, "bubbles": ["fixture"],
                                  "sticker": sticker()}}, {"schemaVersion": 3, "accepted": False}]
                original = Native.send_image_file

                async def send(chat, path):
                    sent = await original(self.native, chat, path)
                    if Path(path).suffix != ".webp":
                        return sent
                    if isinstance(result, Exception):
                        raise result
                    return result

                self.native.send_image_file = send
                self.assertTrue(await self.adapter.handle(event(f"uncertain-sticker-{index}")))
                await self.adapter.advance()
                await self.adapter.advance()
                self.assertEqual([call[0] for call in self.native.calls], ["image", "text", "sticker"])
                image_ack, text_ack = [body for action, body in self.calls if action == "ack"][-2:]
                self.assertEqual((image_ack["outcome"], image_ack["nativeId"]), ("confirmed", "fixture-native-id"))
                self.assertEqual(text_ack["outcome"], "unknown")
                self.assertNotIn("nativeId", text_ack)
                self.assertNotIn("textReceipts", text_ack)
                self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
                self.responses = [{"schemaVersion": 3, "accepted": True}, final]
                await self.adapter.advance()
                self.assertEqual(self.calls[-2][1], text_ack)
                self.assertEqual(len(self.native.calls), 3)

    async def test_no_second_image_when_resume_changes_delivery_id(self):
        image = lambda ident: {"schemaVersion": 3, "delivery": {"id": ident, "kind": "image",
            "mime": "image/png", "sha256": hashlib.sha256(IMAGE).hexdigest(), "base64": base64.b64encode(IMAGE).decode()}}
        self.responses = [manifest("prepared", [{"id": "image-one", "kind": "image"}]), image("image-one"),
                          {"schemaVersion": 3, "accepted": True}, manifest("prepared", [{"id": "image-two", "kind": "image"}]),
                          image("image-two"), {"schemaVersion": 3, "accepted": True}]
        self.assertTrue(await self.adapter.handle(event()))
        await self.adapter.advance()
        await self.adapter.advance()
        self.assertEqual(len(self.native.calls), 1)

    async def test_lost_ack_survives_restart_and_reuses_same_evidence(self):
        self.responses = [manifest("prepared", [{"id": "fixture-image", "kind": "image"}]),
                          {"schemaVersion": 3, "delivery": {"id": "fixture-image", "kind": "image",
                            "mime": "image/png", "sha256": hashlib.sha256(IMAGE).hexdigest(), "base64": base64.b64encode(IMAGE).decode()}},
                          {"schemaVersion": 3, "accepted": False}]
        self.assertTrue(await self.adapter.handle(event()))
        await self.adapter.advance()
        self.assertEqual(len(self.native.calls), 1)
        self.assertEqual(self.adapter.path.stat().st_mode & 0o777, 0o600)
        journal = self.adapter.path.read_text()
        self.assertNotIn(TOKEN, journal)
        self.assertNotIn("/photo fixture", journal)
        self.assertNotIn(base64.b64encode(IMAGE).decode(), journal)
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
        self.responses = [{"schemaVersion": 3, "accepted": True}, manifest("final")]
        await self.adapter.advance()
        self.assertEqual(self.calls[2], self.calls[3])
        self.assertEqual(len(self.native.calls), 1)
        self.assertTrue(await self.adapter.handle(event(senderId="fixture-other@lid")))
        self.assertEqual(len(self.calls), 5)

    async def test_ambiguous_ingress_never_passes_on_same_event_recovery(self):
        self.responses = [{"schemaVersion": 3, "disposition": "pass", "phase": "pending", "deliveries": []},
                          manifest("final", disposition="pass")]
        with patch.object(legacy_photo, "HOLD_SECONDS", 0):  # the wait is over; only recovery remains
            self.assertTrue(await self.adapter.handle(event()))
            await asyncio.gather(*self.adapter.drains.values())
        await self.adapter.advance()
        self.assertTrue(await self.adapter.handle(event()))
        self.assertEqual([call[0] for call in self.calls], ["ingress", "resume"])
        self.assertEqual(self.native.calls, [])

    async def test_dormant_unauthorized_and_explicit_pass_are_not_consumed(self):
        with patch.dict(os.environ, {"AIRA_CORE_URL": os.environ["AIRA_CORE_URL"]}, clear=True):
            self.assertFalse(await self.adapter.handle(event()))
        self.native.authorized = False
        self.assertFalse(await self.adapter.handle(event()))
        self.native.authorized = True
        self.responses = [manifest("final", disposition="pass")]
        self.assertFalse(await self.adapter.handle(event()))
        self.assertEqual(len(self.calls), 1)

    async def test_only_explicit_pass_can_release_stale_route_ingress(self):
        passed = manifest("final", disposition="pass")
        self.responses = [passed, (409, passed)]
        self.assertFalse(await self.adapter.handle(event("explicit-pass")))
        self.assertTrue(await self.adapter.handle(event("ambiguous-route")))
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
        self.assertTrue(await self.adapter.handle(event("ambiguous-route")))
        self.assertEqual(len(self.calls), 2)

    async def test_verified_group_mentions_are_removed_at_either_end(self):
        bot = "fixture-bot@lid"
        for index, (text, mentions, expected) in enumerate((
                ("@fixture-bot: /photo fixture", [bot], ("authored", "/photo fixture")),
                ("/photo fixture @fixture-bot", [bot], ("authored", "/photo fixture")),
                ("@fixture-bot /photo fixture", [], ("unknown", "")),
                ("/photo fixture @fixture-bot", ["fixture-bot@s.whatsapp.net"], ("unknown", "")),
                ("/photo fixture @fixture-bot-other", [bot], ("unknown", "")),
        )):
            with self.subTest(text=text, mentions=mentions):
                self.responses = [manifest("final", disposition="pass")]
                message = event(f"group-{index}", isGroup=True, body=text, nativeType="extendedTextMessage",
                                botIds=[bot], mentionedIds=mentions,
                                airaPhotoOrigin={"text": text, "provenance": "authored", "fromMe": False,
                                                 "forwarded": False, "quoted": False})
                self.assertFalse(await self.adapter.handle(message))
                payload = self.calls[-1][1]
                self.assertEqual((payload["provenance"], payload["text"]), expected)

    async def test_native_mention_canonicalizes_only_a_numeric_linked_device_suffix(self):
        for index, (bot, mention, expected) in enumerate((
                ("fixture-bot@12@lid", "fixture-bot@lid", ("authored", "/photo fixture")),
                ("fixture-bot:12@s.whatsapp.net", "fixture-bot@s.whatsapp.net", ("authored", "/photo fixture")),
                ("fixture-bot@lid", "fixture-bot@7@lid", ("authored", "/photo fixture")),
                ("fixture-bot@12@lid", "fixture-bot@s.whatsapp.net", ("unknown", "")),
                ("fixture-bot@not-a-device@lid", "fixture-bot@lid", ("unknown", "")),
        )):
            with self.subTest(bot=bot, mention=mention):
                self.responses = [manifest("final", disposition="pass")]
                text = "@fixture-bot /photo fixture"
                message = event(f"linked-device-{index}", isGroup=True, body=text,
                                nativeType="extendedTextMessage", botIds=[bot], mentionedIds=[mention],
                                airaPhotoOrigin={"text": text, "provenance": "authored", "fromMe": False,
                                                 "forwarded": False, "quoted": False})
                self.assertFalse(await self.adapter.handle(message))
                payload = self.calls[-1][1]
                self.assertEqual((payload["provenance"], payload["text"]), expected)

    async def test_fresh_alias_uses_ordinary_path_but_known_event_is_suppressed(self):
        fresh = event("fresh-alias", body="Hello")
        fresh.source.user_id_alt = "fixture-alternate@lid"
        self.assertFalse(await self.adapter.handle(fresh))
        self.assertEqual(self.calls, [])
        self.assertTrue(await self.adapter.handle(event("uncertain")))
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
        replay = event("uncertain", chatId="fixture-alternate@lid")
        replay.source.chat_id_alt = "fixture-chat@lid"
        self.assertTrue(await self.adapter.handle(replay))
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.native.calls, [])

    async def test_full_journal_preserves_fresh_ordinary_path_and_old_fence(self):
        for cap in ("MAX_EVENTS", "MAX_PENDING"):
            with self.subTest(cap=cap), patch.object(legacy_photo, cap, 1), patch.object(legacy_photo, "HOLD_SECONDS", 0):
                self.assertTrue(await self.adapter.handle(event("uncertain")))
                await asyncio.gather(*self.adapter.drains.values())
                self.assertFalse(await self.adapter.handle(event("fresh-ordinary", body="Hello")))
                self.assertFalse(await self.adapter.handle(event("fresh-photo")))
                self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
                self.assertTrue(await self.adapter.handle(event("uncertain")))
                self.assertEqual(len(self.calls), 1)
                self.assertEqual(self.native.calls, [])
            # The same durable uncertainty fence is retained for the next cap check.

    async def test_invalid_digest_is_definite_pre_native_failure(self):
        self.responses = [manifest("prepared", [{"id": "fixture-image", "kind": "image"}]),
                          {"schemaVersion": 3, "delivery": {"id": "fixture-image", "kind": "image",
                            "mime": "image/png", "sha256": "0" * 64, "base64": base64.b64encode(IMAGE).decode()}},
                          {"schemaVersion": 3, "accepted": True}]
        self.assertTrue(await self.adapter.handle(event()))
        await self.adapter.advance()
        self.assertEqual(self.native.calls, [])
        self.assertEqual(self.calls[2][1]["outcome"], "failed")

    async def test_missing_native_id_is_unknown_never_retried(self):
        self.native.result = SimpleNamespace(success=True, message_id=None)
        image = {"id": "fixture-image", "kind": "image"}
        self.responses = [manifest("prepared", [image]), {"schemaVersion": 3, "delivery": {**image,
                            "mime": "image/png", "sha256": hashlib.sha256(IMAGE).hexdigest(), "base64": base64.b64encode(IMAGE).decode()}},
                          {"schemaVersion": 3, "accepted": True}, manifest("prepared", [image])]
        self.assertTrue(await self.adapter.handle(event()))
        await self.adapter.advance()
        await self.adapter.advance()
        self.assertEqual(len(self.native.calls), 1)
        self.assertEqual(self.calls[2][1]["outcome"], "unknown")
        self.assertNotIn("nativeId", self.calls[2][1])

    async def test_owner_is_excluded_without_changing_the_ordinary_path(self):
        self.assertFalse(await self.adapter.handle(event(fromOwner=True)))
        self.assertEqual(self.calls, [])

    async def test_missing_owner_or_native_type_proof_cannot_authorize(self):
        self.responses = [manifest("final", disposition="pass"), manifest("final", disposition="pass")]
        self.assertFalse(await self.adapter.handle(event(nativeType="pollUpdateMessage")))
        self.assertFalse(await self.adapter.handle(event("another-mid", readReceiptKey={})))
        self.assertEqual([body["provenance"] for _, body in self.calls], ["unknown", "unknown"])
        self.assertEqual([body["text"] for _, body in self.calls], ["", ""])

    async def test_final_phase_cannot_regress_to_prepared_image(self):
        item = {"id": "fixture-text", "kind": "text"}
        self.responses = [manifest("final", [item]), {"schemaVersion": 3, "delivery": {**item, "bubbles": ["fourth"]}},
                          {"schemaVersion": 3, "accepted": False},
                          {"schemaVersion": 3, "accepted": True},
                          manifest("prepared", [{"id": "late-image", "kind": "image"}]),
                          {"schemaVersion": 3, "delivery": {"id": "late-image", "kind": "image", "mime": "image/png",
                            "sha256": hashlib.sha256(IMAGE).hexdigest(), "base64": base64.b64encode(IMAGE).decode()}},
                          {"schemaVersion": 3, "accepted": True}]
        self.assertTrue(await self.adapter.handle(event()))
        await self.adapter.advance()
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
        await self.adapter.advance()
        self.assertEqual(self.native.calls, [("text", "fixture-chat@lid", "fourth")])

    async def test_no_native_effect_after_route_revocation(self):
        self.responses = [manifest("prepared", [{"id": "image", "kind": "image"}])]
        self.assertTrue(await self.adapter.handle(event()))
        with patch.dict(os.environ, {"AIRA_PHOTO_ROUTE_ID": "12345678-1234-4123-8123-123456789abd"}):
            await self.adapter.advance()
            self.assertTrue(await self.adapter.handle(event()))
        self.assertEqual(len(self.calls), 1)
        self.assertEqual(self.native.calls, [])

    async def test_recovery_does_not_race_original_ingress(self):
        # Simulate a slow ingress response using the real journal and helper seam.
        entered = asyncio.Event()
        release = asyncio.Event()

        async def post(_fn, _config, action, _payload):
            self.assertEqual(action, "ingress")
            entered.set()
            await release.wait()
            return manifest("final", disposition="pass")

        with patch.object(legacy_photo.asyncio, "to_thread", side_effect=post):
            pending = asyncio.create_task(self.adapter.handle(event()))
            await entered.wait()
            await self.adapter.advance()
            release.set()
            self.assertFalse(await pending)
        self.assertEqual(self.native.calls, [])

    async def test_forwarded_event_cannot_claim_an_image(self):
        self.responses = [manifest("prepared", [{"id": "image", "kind": "image"}])]
        self.assertTrue(await self.adapter.handle(event(airaPhotoOrigin={
            "text": "", "provenance": "forwarded", "fromMe": False, "forwarded": True, "quoted": False})))
        await self.adapter.advance()
        self.assertEqual([action for action, _ in self.calls], ["ingress"])
        self.assertEqual(self.native.calls, [])

    async def test_cancelled_after_native_entry_recovers_unknown_not_another_attempt(self):
        image = {"id": "fixture-image", "kind": "image"}
        self.responses = [manifest("prepared", [image]), {"schemaVersion": 3, "delivery": {**image,
                            "mime": "image/png", "sha256": hashlib.sha256(IMAGE).hexdigest(), "base64": base64.b64encode(IMAGE).decode()}}]
        entered = asyncio.Event()
        original = self.native.send_image_file

        async def blocked(chat, path):
            await original(chat, path)
            entered.set()
            await asyncio.Future()

        self.native.send_image_file = blocked
        self.assertTrue(await self.adapter.handle(event()))
        task = asyncio.create_task(self.adapter.advance())
        await asyncio.wait_for(entered.wait(), 2)
        task.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await task
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
        self.responses = [{"schemaVersion": 3, "accepted": True}, manifest("final")]
        await self.adapter.advance()
        self.assertEqual(len(self.native.calls), 1)
        self.assertEqual(self.calls[2][1]["outcome"], "unknown")

    async def test_partial_text_is_unknown_and_document_claim_still_delivers_once(self):
        text, report = {"id": "fixture-text", "kind": "text"}, {"id": "fixture-report", "kind": "document"}
        document = b"# Synthetic report\n"
        self.responses = [manifest("final", [text, report]),
                          {"schemaVersion": 3, "delivery": {**text, "bubbles": ["fourth", "Result"]}},
                          {"schemaVersion": 3, "accepted": True},
                          {"schemaVersion": 3, "delivery": {**report, "mime": "text/markdown", "filename": "report.md",
                              "sha256": hashlib.sha256(document).hexdigest(), "base64": base64.b64encode(document).decode()}},
                          {"schemaVersion": 3, "accepted": True}]
        original = self.native._aira_photo_send_bubble

        async def partial(chat, bubble):
            result = await original(chat, bubble)
            return result if bubble == "fourth" else SimpleNamespace(success=True, message_id=None)

        self.native._aira_photo_send_bubble = partial
        self.assertTrue(await self.adapter.handle(event()))
        await self.adapter.advance()
        self.assertTrue(await self.adapter.handle(event()))
        await self.adapter.advance()
        self.assertEqual(self.native.calls, [("text", "fixture-chat@lid", "fourth"),
                                            ("text", "fixture-chat@lid", "Result"),
                                            ("document", "fixture-chat@lid", document, "report.md")])
        self.assertEqual([body["outcome"] for action, body in self.calls if action == "ack"], ["unknown", "confirmed"])
        self.assertTrue(all("textReceipts" not in body for action, body in self.calls if action == "ack"))

    async def test_definite_text_preflight_refusal_is_failed_only_before_first_bubble(self):
        original = self.native._aira_photo_send_bubble
        for index, refused in enumerate(("first", "second")):
            item = {"id": f"text-{index}", "kind": "text"}
            self.responses = [manifest("final", [item]), {"schemaVersion": 3, "delivery": {**item,
                              "bubbles": ["first", "second"]}}, {"schemaVersion": 3, "accepted": True}]

            async def preflight(chat, bubble):
                return None if bubble == refused else await original(chat, bubble)

            self.native._aira_photo_send_bubble = preflight
            self.assertTrue(await self.adapter.handle(event(f"preflight-{index}")))
            await self.adapter.advance()
            self.assertEqual(self.calls[-1][1]["outcome"], "failed" if index == 0 else "unknown")
        self.assertEqual(self.native.calls, [("text", "fixture-chat@lid", "first")])

    async def test_partial_configuration_or_insecure_credential_never_falls_through(self):
        with patch.dict(os.environ, {"AIRA_PHOTO_PROFILE": ""}):
            self.assertTrue(await self.adapter.handle(event()))
        Path(os.environ["AIRA_PHOTO_TOKEN_FILE"]).chmod(0o644)
        self.assertTrue(await self.adapter.handle(event()))
        self.assertEqual(self.calls, [])

    async def test_incompatible_plugin_refuses_new_active_route_and_pending_claim(self):
        self.responses = [manifest("prepared", [{"id": "image", "kind": "image"}])]
        self.assertTrue(await self.adapter.handle(event()))
        self.adapter.compatible = lambda: False
        await self.adapter.advance()
        self.assertFalse(await self.adapter.handle(event("plugin-mid")))
        self.assertTrue(await self.adapter.handle(event()))
        self.assertEqual([action for action, _ in self.calls], ["ingress"])
        self.assertEqual(self.native.calls, [])

    async def test_matching_redelivery_restores_lost_ingress_after_restart(self):
        self.assertTrue(await self.adapter.handle(event()))  # endpoint unavailable
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
        self.assertTrue(await self.adapter.handle(event()))
        self.responses = [None, manifest("final", disposition="pass")]
        await self.adapter.advance()
        self.assertEqual([action for action, _ in self.calls], ["ingress", "resume", "ingress"])
        self.assertEqual(self.calls[0][1], self.calls[2][1])
        self.assertTrue(await self.adapter.handle(event()))  # ambiguous original never falls through

    async def test_changed_redelivery_cannot_replace_original_ingress(self):
        self.assertTrue(await self.adapter.handle(event()))
        self.adapter = legacy_photo.LegacyPhoto(self.native, self.home)
        changed = event(airaPhotoOrigin={"text": "/photo a changed subject", "provenance": "authored",
                                       "fromMe": False, "forwarded": False, "quoted": False})
        self.assertTrue(await self.adapter.handle(changed))
        await self.adapter.advance()
        self.assertEqual([action for action, _ in self.calls], ["ingress", "resume"])
