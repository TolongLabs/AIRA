"""A core restart must not lose ordinary messages (issue 657). Real loopback sockets, synthetic identities.

The helper's waits run at a tenth of their real length: 1.3 s here is a 13 s restart.
"""
import asyncio
import json
import os
import socket
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from deploy.gateway import legacy_photo

REAL = {name: getattr(legacy_photo, name) for name in ("HOLD_SECONDS", "POST_SECONDS")}
SCALED = {"HOLD_SECONDS": 2.2, "RETRY_SECONDS": 0.1, "INLINE_SECONDS": 0.3, "POST_SECONDS": 0.5}
ROUTE = "12345678-1234-4123-8123-123456789abc"
TOKEN = "synthetic-token-for-loopback-fixture"
PHOTO = "show me a photo of a seedling"  # a cue the core owns; it leaves a /photo command to Hermes
# A shared runner can pause a test for some tenths of a second. Every limit leaves room for that.
TAKE_SECONDS = 1.5  # the most one take may last; under the scaled HOLD_SECONDS, which a full wait for the core lasts


def event(mid, chat="fixture-chat@lid", body="ordinary words"):
    raw = {"chatId": chat, "senderId": "fixture-member@lid", "messageId": mid, "isGroup": False, "fromOwner": False,
           "body": body, "nativeType": "conversation", "hasQuotedMessage": False,
           "readReceiptKey": {"id": mid, "fromMe": False},
           "airaPhotoOrigin": {"text": body, "provenance": "authored", "fromMe": False, "forwarded": False,
                               "quoted": False}}
    source = SimpleNamespace(platform=SimpleNamespace(value="whatsapp"), chat_id=chat, user_id=raw["senderId"],
                             chat_type="dm", profile=None, is_bot=False, user_id_alt=None)
    return SimpleNamespace(source=source, message_id=mid, raw_message=raw, text=body, message_type="text",
                           reply_to_message_id=None, reply_to_text=None, reply_to_is_own_message=False)


class Native:
    def __init__(self):
        self.released, self.lines, self.bubbles = [], [], []
        self._shutting_down = False
        self._text_batch_delay_seconds = 0.6

    def _is_sender_authorized(self, *_):
        return True

    def _enqueue_text_event(self, event):
        self.released.append(event.message_id)

    async def handle_message(self, event):
        self.released.append(event.message_id)

    async def send(self, chat, content, reply_to=None):
        self.lines.append((chat, reply_to))

    def _outgoing_chunk_limit(self):
        return 4096

    async def _aira_photo_send_bubble(self, chat, bubble):
        self.bubbles.append((chat, bubble))
        return SimpleNamespace(success=True, message_id=f"native-{len(self.bubbles)}")


class Core:
    """The core behaviour: ingress is idempotent by (chat, mid), and a photo cue without /photo is owned."""

    def __init__(self):
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            self.port = probe.getsockname()[1]
        self.server = None
        self.thawed = threading.Event()
        self.thawed.set()
        self.events, self.ingresses = {}, []

    def up(self):
        core = self

        class Endpoint(BaseHTTPRequestHandler):
            def log_message(self, *_):
                pass

            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                core.thawed.wait()
                action = self.path.rsplit("/", 1)[1]
                reply = {"schemaVersion": 3, "accepted": True}
                if action in ("ingress", "resume"):
                    if action == "ingress":
                        core.ingresses.append(body["mid"])
                        owned = "photo" in body["text"] and "/photo" not in body["text"]
                        core.events.setdefault(body["mid"], "owned" if owned else "pass")
                    disposition = core.events.get(body["mid"])
                    if disposition is None:
                        self.send_response(409)
                        self.end_headers()
                        return
                    items = [{"id": "text-" + body["mid"], "kind": "text"}] if disposition == "owned" else []
                    reply = {"schemaVersion": 3, "disposition": disposition, "phase": "final", "deliveries": items}
                elif action == "claim":
                    reply = {"schemaVersion": 3, "delivery": {"id": body["id"], "kind": "text", "bubbles": ["result"]}}
                data = json.dumps(reply).encode()
                try:
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:
                    pass

        self.server = ThreadingHTTPServer(("127.0.0.1", self.port), Endpoint)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()

    def close(self):
        self.thawed.set()
        if self.server is not None:
            self.server.shutdown()
            self.server.server_close()
            self.server = None


class RestartTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve()
        token = self.home / "gateway.token"
        token.write_text(TOKEN)
        token.chmod(0o600)
        self.core = Core()
        self.addCleanup(self.core.close)
        env = patch.dict(os.environ, {"AIRA_CORE_URL": f"http://127.0.0.1:{self.core.port}",
                                      "AIRA_PHOTO_ROUTE_ID": ROUTE, "AIRA_PHOTO_PROFILE": "default",
                                      "AIRA_PHOTO_TOKEN_FILE": str(token)}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        exact = patch.object(legacy_photo, "_exact_native_text", return_value=False)
        exact.start()
        self.addCleanup(exact.stop)
        scaled = patch.multiple(legacy_photo, **SCALED)
        scaled.start()
        self.addCleanup(scaled.stop)
        self.native = Native()
        self.helper = legacy_photo.LegacyPhoto(self.native, self.home)

    async def asyncTearDown(self):
        self.core.thawed.set()
        await self.helper.stop()

    async def take(self, item):
        """What the patched poll loop does with one native event."""
        started = time.monotonic()
        if not await self.helper.handle(item):
            self.native.released.append(item.message_id)
        self.helper.start()
        return time.monotonic() - started

    async def until(self, predicate, seconds):
        deadline = time.monotonic() + seconds
        while not predicate():
            self.assertLess(time.monotonic(), deadline, f"released={self.native.released} lines={self.native.lines}")
            await asyncio.sleep(0.05)

    async def settle(self):
        await asyncio.sleep(1.2)  # longer than one recovery pass

    async def restart(self, seconds):
        for index, chat in enumerate(("a@lid", "a@lid", "b@lid", "c@lid")):
            self.assertLess(await self.take(event(f"m{index}", chat)), TAKE_SECONDS)
        self.assertLess(await self.take(event("p", "c@lid", PHOTO)), TAKE_SECONDS)
        self.assertEqual(self.native.released, [])
        await asyncio.sleep(seconds)
        self.core.up()
        await self.until(lambda: len(self.native.released) == 4 and self.native.bubbles, 12)
        await self.settle()
        self.assertEqual(sorted(self.native.released), ["m0", "m1", "m2", "m3"])
        self.assertLess(self.native.released.index("m0"), self.native.released.index("m1"))
        self.assertEqual(self.native.bubbles, [("c@lid", "result")])
        self.assertEqual(self.native.lines, [])

    async def test_refused_core_back_after_3_seconds(self):
        await self.restart(0.3)

    async def test_refused_core_back_after_13_seconds(self):
        await self.restart(1.3)

    async def test_frozen_core_neither_stalls_other_chats_nor_loses_the_message(self):
        self.core.up()
        self.core.thawed.clear()
        # Waits far apart: a pause stays inside a limit, and a wait for the frozen core (one POST) does not.
        with patch.multiple(legacy_photo, INLINE_SECONDS=1.0, POST_SECONDS=3, HOLD_SECONDS=10):
            self.assertLess(await self.take(event("m0", "a@lid")), 2.5)
            for index in range(1, 4):
                self.assertLess(await self.take(event(f"m{index}", f"chat{index}@lid")), 0.7)
            await asyncio.sleep(3.2)  # every first POST times out
            self.core.thawed.set()
            await self.until(lambda: len(self.native.released) == 4, 12)
        await self.settle()
        self.assertEqual(sorted(self.native.released), ["m0", "m1", "m2", "m3"])

    async def test_core_that_never_returns_gives_one_line_and_never_releases(self):
        with patch.object(legacy_photo, "HOLD_SECONDS", 0.2):
            await self.take(event("m0"))
            await self.take(event("m1"))
            await self.until(lambda: self.native.lines, 8)
            await self.settle()
        self.assertEqual(self.native.lines, [("fixture-chat@lid", "m0")])
        self.core.up()
        await self.settle()
        await self.take(event("m0"))
        await self.settle()
        self.assertEqual(self.native.released, [])
        self.assertEqual(len(self.native.lines), 1)

    async def test_photo_request_outlives_the_hold_and_is_delivered_once(self):
        with patch.object(legacy_photo, "HOLD_SECONDS", 0.2):
            await self.take(event("p", body=PHOTO))
            await self.until(lambda: self.native.lines, 8)
        self.core.up()
        await self.until(lambda: self.native.bubbles, 8)
        await self.settle()
        self.assertEqual(len(self.native.bubbles), 1)
        self.assertEqual(self.native.released, [])

    async def test_redelivery_during_and_after_the_wait_is_consumed(self):
        await self.take(event("m0"))
        await self.take(event("m0"))
        self.core.up()
        await self.until(lambda: self.native.released, 8)
        await self.take(event("m0"))
        await self.settle()
        self.assertEqual(self.native.released, ["m0"])

    async def test_a_full_memory_of_waits_still_consumes_a_recent_redelivery(self):
        for index in range(legacy_photo.MAX_EVENTS):
            self.helper._remember([f"old-{index}"])
        await self.take(event("m0"))
        self.core.up()
        await self.until(lambda: self.native.released, 8)
        await self.settle()
        await self.take(event("m0"))
        await self.settle()
        self.assertEqual(self.native.released, ["m0"])
        self.assertLessEqual(len(self.helper.seen), legacy_photo.MAX_EVENTS)

    async def test_gateway_stop_says_so_and_the_next_gateway_stays_quiet(self):
        await self.take(event("m0"))
        await self.take(event("p", "c@lid", PHOTO))
        self.native._shutting_down = True
        started = time.monotonic()
        await self.helper.stop()
        self.assertLess(time.monotonic() - started, 2)
        self.assertEqual(sorted(self.native.lines), [("c@lid", "p"), ("fixture-chat@lid", "m0")])
        self.native._shutting_down = False
        self.core.up()
        self.helper = legacy_photo.LegacyPhoto(self.native, self.home)
        self.helper.start()
        await self.settle()
        self.assertEqual(self.native.released, [])
        self.assertEqual(len(self.native.lines), 2)

    async def test_messages_that_skip_admission_do_not_overtake_a_waiting_one(self):
        await self.take(event("m0"))
        self.helper.preflight = lambda _event: "defer"
        await self.take(event("deferred"))
        self.helper.preflight = None
        with patch.object(legacy_photo, "MAX_PENDING", 1):
            await self.take(event("capped"))
        await self.take(event("deferred"))
        self.assertEqual(self.native.released, [])
        self.core.up()
        await self.until(lambda: len(self.native.released) == 3, 8)
        await self.settle()
        self.assertEqual(self.native.released, ["m0", "deferred", "capped"])

    async def test_gateway_stop_during_the_first_inline_wait_still_says_so(self):
        self.core.up()
        self.core.thawed.clear()
        taking = asyncio.create_task(self.take(event("m0")))
        await asyncio.sleep(0.1)
        self.native._shutting_down = True
        await self.helper.stop()
        self.assertEqual(self.native.lines, [("fixture-chat@lid", "m0")])
        taking.cancel()  # disconnect cancels the poll loop next
        await asyncio.gather(taking, return_exceptions=True)
        self.assertEqual(self.native.released, [])
        self.assertEqual(len(self.native.lines), 1)

    async def test_standalone_route_still_takes_a_slow_pass_as_before(self):
        self.core.up()
        self.core.thawed.clear()
        self.helper = legacy_photo.LegacyPhoto(self.native, self.home, configuration=lambda: legacy_photo._config())
        asyncio.get_running_loop().call_later(0.4, self.core.thawed.set)
        self.assertFalse(await self.helper.handle(event("m0")))
        self.helper.start()
        await asyncio.sleep(1)
        self.assertFalse((self.home / "gateway-helper.json").exists())

    async def test_real_waits_cover_the_gateways_last_retry(self):
        self.assertGreater(REAL["HOLD_SECONDS"], 14 + REAL["POST_SECONDS"])
        self.assertEqual(REAL["POST_SECONDS"], 5)

    async def test_running_helper_refreshes_evidence_beside_the_route_credential(self):
        beat = self.home / "gateway-helper.json"
        self.helper.start()
        await self.until(beat.exists, 3)
        self.assertEqual(json.loads(beat.read_text()), {"schemaVersion": 1, "routeId": ROUTE, "profile": "default"})
        first = beat.stat().st_mtime_ns
        with patch.object(legacy_photo, "BEAT_SECONDS", 0.1):
            await self.until(lambda: beat.stat().st_mtime_ns > first, 8)
        await self.helper.stop()
        last = beat.stat().st_mtime_ns
        await asyncio.sleep(1)
        self.assertEqual(beat.stat().st_mtime_ns, last)


if __name__ == "__main__":
    unittest.main()
