"""Tests for AIRA's brain.context. Run: python3 -m unittest tests/test_context.py"""

import asyncio
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from brain import context  # noqa: E402

GROUP = "12345678901@g.us"
OTHER = "123456789012@g.us"
DM = "fixture-dm@s.whatsapp.net"


class _Response(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *args):
        self.close()


class ContextTest(unittest.TestCase):
    def test_context_bearer_is_sent_only_on_original_loopback_request(self):
        path = Path(self.dir.name) / "agents/gateway.token"
        path.parent.mkdir(mode=0o700)
        path.write_text("a" * 64 + "\n")
        path.chmod(0o600)
        seen = []

        def opener(request, timeout):
            seen.append(request)
            return _Response(b"{}")

        with mock.patch.dict(os.environ, {"AIRA_CORE_URL": "http://localhost:1@invalid.invalid"}):
            self.assertTrue(context._post_context({}, opener=opener))
        self.assertEqual(seen[0].full_url, "http://127.0.0.1:9881/v1/aira/context")
        self.assertEqual(seen[0].get_header("Authorization"), "Bearer " + "a" * 64)
        self.assertNotIn("Authorization", seen[0].headers)

    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.dir.cleanup)
        (Path(self.dir.name) / "gateway").mkdir()
        flags = {
            "version": 1,
            "chats": {
                GROUP: {"context": True},
                OTHER: {"context": False},
                DM: {"context": True},
                "123@broadcast": {"context": True},
                "status@broadcast": {"context": True},
            },
        }
        (Path(self.dir.name) / "gateway" / "chats.json").write_text(json.dumps(flags), encoding="utf-8")
        patcher = mock.patch.dict(os.environ, {"AIRA_HOST_DATA_DIR": self.dir.name, "AIRA_CORE_URL": ""})
        patcher.start()
        self.addCleanup(patcher.stop)
        context._queues.clear()
        context._workers.clear()

    def message(self, **overrides):
        data = {
            "isGroup": True,
            "chatId": GROUP,
            "messageId": "mid-1",
            "senderId": "sender-1@lid",
            "senderName": "Alice",
            "body": "hello group",
            "fromMe": False,
            "fromOwner": False,
        }
        data.update(overrides)
        return data

    def test_skip_rules(self):
        self.assertIsNone(context._build_payload("not a dict", addressed=False))
        self.assertIsNone(context._build_payload(None, addressed=True))
        self.assertIsNone(context._build_payload(self.message(isGroup=False, chatId=DM), addressed=False))
        self.assertIsNone(context._build_payload(self.message(isGroup="false"), addressed=False))
        self.assertIsNone(context._build_payload(self.message(fromMe=True), addressed=False))
        self.assertIsNone(context._build_payload(self.message(fromMe="true"), addressed=False))
        self.assertIsNone(context._build_payload(self.message(fromOwner=True), addressed=False))
        self.assertIsNone(context._build_payload(self.message(fromOwner="1"), addressed=True))
        self.assertIsNone(context._build_payload(self.message(chatId=""), addressed=False))
        self.assertIsNone(context._build_payload(self.message(chatId=None), addressed=False))
        self.assertIsNone(context._build_payload(self.message(chatId=OTHER), addressed=False))
        self.assertIsNone(context._build_payload(self.message(chatId="missing@g.us"), addressed=False))
        self.assertIsNone(context._build_payload(self.message(chatId="123@broadcast"), addressed=False))
        self.assertIsNone(context._build_payload(self.message(chatId="status@broadcast"), addressed=True))
        self.assertIsNone(context._build_payload(self.message(messageId=""), addressed=False))
        self.assertIsNone(context._build_payload(self.message(messageId=None), addressed=True))
        self.assertIsNone(context._build_payload(self.message(senderId=""), addressed=False))
        self.assertIsNone(context._build_payload(self.message(senderId=None), addressed=True))
        self.assertIsNone(context._build_payload(self.message(body=""), addressed=False))
        self.assertIsNone(context._build_payload(self.message(body="   \n\t "), addressed=False))
        self.assertIsNone(context._build_payload(self.message(body="/help"), addressed=False))
        self.assertIsNone(context._build_payload(self.message(body="  /status"), addressed=False))

    def test_payload_shape_truncation_and_addressed_fields(self):
        unaddressed = context._build_payload(
            self.message(body="x" * 4500, senderName=" " + ("A" * 250) + " "),
            addressed=False,
        )
        self.assertRegex(unaddressed.pop("receivedAt"), r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$")
        self.assertEqual(
            unaddressed,
            {
                "chat": GROUP,
                "sender": "sender-1@lid",
                "mid": "mid-1",
                "name": "",
                "text": "x" * 4000,
                "addressed": False,
            },
        )

        addressed = context._build_payload(
            self.message(body="/help", senderName="Alice"),
            addressed=True,
        )
        addressed.pop("receivedAt")
        self.assertEqual(
            addressed,
            {
                "chat": GROUP,
                "sender": "sender-1@lid",
                "mid": "mid-1",
                "name": "",
                "text": "",
                "addressed": True,
            },
        )

    def test_post_context_timeout_and_refusal_swallowed_without_logging_pii(self):
        seen = {}

        def opener(request, timeout):
            seen["url"] = request.full_url
            seen["body"] = json.loads(request.data.decode("utf-8"))
            seen["timeout"] = timeout
            return _Response(b'{"accepted": true}')

        payload = {"chat": GROUP, "sender": "s1", "mid": "m1", "name": "Alice", "text": "hi", "addressed": False}
        with mock.patch.dict(os.environ, {"AIRA_CORE_URL": "http://127.0.0.1:9999/"}):
            self.assertTrue(context._post_context(payload, opener=opener))
        self.assertEqual(seen["url"], "http://127.0.0.1:9999/v1/aira/context")
        self.assertEqual(seen["body"], payload)
        self.assertEqual(seen["timeout"], 3.0)

        secret_payload = {
            "chat": GROUP,
            "sender": "secret-sender",
            "mid": "secret-mid",
            "name": "SecretName",
            "text": "secret body text",
            "addressed": False,
        }
        with self.assertLogs("aira.context", level="WARNING") as logs:
            self.assertFalse(
                context._post_context(
                    secret_payload,
                    opener=lambda r, timeout: (_ for _ in ()).throw(ConnectionRefusedError("refused")),
                )
            )
            self.assertFalse(
                context._post_context(
                    secret_payload,
                    opener=lambda r, timeout: (_ for _ in ()).throw(TimeoutError("timed out")),
                )
            )
        joined = "\n".join(logs.output)
        self.assertNotIn(GROUP, joined)
        self.assertNotIn("secret-sender", joined)
        self.assertNotIn("secret-mid", joined)
        self.assertNotIn("SecretName", joined)
        self.assertNotIn("secret body text", joined)

    def test_per_chat_order_and_queue_cleanup(self):
        delivered = []
        active_per_chat = 0
        max_active = 0
        lock = threading.Lock()

        def fake_post(payload):
            nonlocal active_per_chat, max_active
            with lock:
                active_per_chat += 1
                max_active = max(max_active, active_per_chat)
            delivered.append(payload["mid"])
            with lock:
                active_per_chat -= 1
            return True

        async def scenario():
            with mock.patch.object(context, "_post_context", side_effect=fake_post):
                for i in range(5):
                    context.offer(self.message(messageId=f"m-{i}", body=f"msg {i}"), addressed=False)
                context.offer(self.message(messageId="m-5", body="@aira"), addressed=True)
                worker = context._workers.get(GROUP)
                if worker is not None:
                    await worker

        asyncio.run(scenario())
        self.assertEqual(delivered, ["m-0", "m-1", "m-2", "m-3", "m-4", "m-5"])
        self.assertEqual(max_active, 1)
        self.assertEqual(context._queues, {})
        self.assertEqual(context._workers, {})

    def test_queue_bound_drops_oldest_when_full(self):
        delivered = []

        async def scenario():
            gate = threading.Event()

            def fake_post(payload):
                if payload["mid"] == "m-0":
                    gate.wait(timeout=2.0)
                delivered.append(payload["mid"])
                return True

            with mock.patch.object(context, "_post_context", side_effect=fake_post):
                # First message starts the worker and blocks on gate inside to_thread.
                context.offer(self.message(messageId="m-0", body="first"), addressed=False)
                await asyncio.sleep(0.02)
                # Queue 55 more while m-0 is in flight; maxlen=50 drops m-1..m-5.
                for i in range(1, 56):
                    context.offer(self.message(messageId=f"m-{i}", body=f"msg {i}"), addressed=False)
                self.assertEqual(len(context._queues[GROUP]), 50)
                gate.set()
                worker = context._workers.get(GROUP)
                if worker is not None:
                    await worker

        asyncio.run(scenario())
        self.assertEqual(delivered[0], "m-0")
        self.assertEqual(delivered[1:], [f"m-{i}" for i in range(6, 56)])
        self.assertEqual(context._queues, {})

    def test_skips_own_read_receipt_keys(self):
        self.assertIsNone(context._build_payload(self.message(readReceiptKey={"fromMe": True}), addressed=False))
        self.assertIsNone(
            context._build_payload(self.message(readReceiptKey={"remoteJid": "status@broadcast"}), addressed=False)
        )

    def test_failed_post_drops_the_rest_of_the_queue(self):
        delivered = []

        def fake_post(payload):
            delivered.append(payload["mid"])
            return payload["mid"] != "m-1"

        async def scenario():
            with mock.patch.object(context, "_post_context", side_effect=fake_post):
                for i in range(4):
                    context.offer(self.message(messageId=f"m-{i}", body=f"msg {i}"), addressed=False)
                worker = context._workers.get(GROUP)
                if worker is not None:
                    await worker

        asyncio.run(scenario())
        self.assertEqual(delivered, ["m-0", "m-1"])
        self.assertEqual(context._queues, {})
        self.assertEqual(context._workers, {})

    def test_offer_outside_event_loop_never_raises(self):
        context.offer(self.message(), addressed=False)
        self.assertEqual(context._queues, {})


if __name__ == "__main__":
    unittest.main()
