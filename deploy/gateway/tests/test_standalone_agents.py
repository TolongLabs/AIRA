"""Standalone agents wrapper and patch. Synthetic events, markers and in-process HTTP doubles only.

Set AIRA_PINNED_HERMES to a public v0.23.4 checkout to also patch the real native adapter.
"""
import asyncio
import hashlib
import hmac
import importlib
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from deploy.cli import hermes_versions
from deploy.gateway import standalone_agents_patch as overlay
from deploy.gateway import standalone_photo_patch as photo
from deploy.gateway import standalone_scheduler_patch

GATEWAY = Path(__file__).resolve().parents[1]
DM, BOT, SENDER = "fixture-chat@lid", "fixture-bot@lid", "fixture-sender@lid"
TOKEN, PARENT, ROUTE = "ab" * 32, "11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222"
OTHER_ROUTE = "44444444-4444-4444-8444-444444444444"
GROUP = "fixture-room@g.us"
MARKS = [{"id": DM, "on": True, "outage": "fixture outage"}]
CARD = {"id": "fixture-delivery", "chat": DM, "text": "fixture card", "goodForMs": 5000}
# The same file runs through the core's parser in tests/unit/agents-adapter-grammar.test.ts.
EXAMPLES = json.loads((Path(__file__).parent / "agent-text-examples.json").read_text("utf-8"))
HELD = [row["text"] for row in EXAMPLES["commands"] if row["held"]]
FREE = [row["text"] for row in EXAMPLES["commands"] if not row["held"]]
LOGINS = [row["text"] for row in EXAMPLES["commands"] if row["core"] == "login"]
COMPLETE, UNRELATED = EXAMPLES["decisions"]["complete"], EXAMPLES["decisions"]["ordinary"]
APPROVAL = [{**MARKS[0], "approval": True}]
GROUP_MARKS = [*MARKS, {"id": GROUP, "on": True, "outage": "fixture group outage"}]


class Refused:
    """The core's final answer for a route that no longer authorizes."""
    def __init__(self, status=403, code="agents_route_refused"):
        self.status, self.body = status, {"error": {"code": code}}


def card_reply(mid="fixture-card-reply", body="fixture answer"):
    return dict(message(body, "fixture-card", mid), chatId=GROUP, isGroup=True)


def install(root):
    """The installed gateway layout, so the wrapper is imported exactly as Hermes imports it."""
    package = root / "gateway"
    package.mkdir()
    (package / "__init__.py").write_text("")
    for source, name in (("aira_agents.py", "aira_agents.py"), ("legacy_photo.py", "aira_legacy_photo.py"),
                         ("standalone_agents_adapter.py", "aira_agents_transport.py")):
        shutil.copyfile(GATEWAY / source, package / name)
    (package / "aira_transport.py").write_bytes(hermes_versions.render_document_helper(
        (GATEWAY / "standalone_adapter.py").read_bytes(),
        (GATEWAY / "standalone_document_adapter.py").read_bytes(), photo.VERSION))


def message(body="/dev", quote=None, mid="fixture-mid"):
    return {"body": body, "messageId": mid, "chatId": DM, "senderId": SENDER, "isGroup": False, "fromOwner": False,
            "nativeType": "extendedTextMessage", "quotedMessageId": quote, "hasQuotedMessage": bool(quote),
            "quotedText": "fixture card", "botIds": [BOT], "timestamp": 123456,
            "readReceiptKey": {"fromMe": False, "id": mid},
            "airaPhotoOrigin": {"fromMe": False, "quoted": bool(quote), "text": body, "provenance": "authored",
                                "forwarded": False}}


class Response:
    def __init__(self, result, status=200):
        self.result, self.status = result, status

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def json(self):
        return self.result


class Slow(Response):
    """A core answer that is still on its way until the gate opens."""

    def __init__(self, result, gate):
        super().__init__(result)
        self.gate = gate

    async def __aenter__(self):
        await self.gate.wait()
        return self


class Session:
    closed = False

    def __init__(self, post):
        self.post = post

    async def close(self):
        self.closed = True


class HelperClock:
    """asyncio as the shared helper sees it, with its one-second waits cut short."""

    def __init__(self, sleep):
        self.cap = sleep

    def __getattr__(self, name):
        return getattr(asyncio, name)

    def sleep(self, seconds):
        return asyncio.sleep(min(seconds, self.cap))

    def wait_for(self, awaitable, timeout):
        return asyncio.wait_for(awaitable, min(timeout, 0.2))


class TransportTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name).resolve()
        install(root)
        saved = {name: sys.modules.pop(name) for name in list(sys.modules)
                 if name == "gateway" or name.startswith("gateway.")}

        def forget():
            for name in [n for n in sys.modules if n == "gateway" or n.startswith("gateway.")]:
                del sys.modules[name]
            sys.modules.update(saved)

        self.addCleanup(forget)
        with patch.object(sys, "path", [str(root), *sys.path]):
            self.wrapper = importlib.import_module("gateway.aira_agents_transport")
        self.home = root / "profiles" / "fixture"
        self.home.mkdir(parents=True)
        # A hostile environment must not reach the standalone transport.
        self.enterContext(patch.dict(os.environ, {"HERMES_HOME": str(root / "foreign"),
                                                  "AIRA_HOST_DATA_DIR": str(root / "foreign"),
                                                  "AIRA_CORE_URL": "http://127.0.0.1:1"}))
        self.typed = {"schemaVersion": 2, "profile": "fixture", "profileHome": str(self.home), "port": 9981,
                      "token": TOKEN, "state": "active", "routeId": PARENT, "capabilities": ["text", "document"]}
        self.marker = {"schemaVersion": 1, "state": "active", "profile": "fixture", "parentRouteId": PARENT,
                       "routeId": ROUTE, "helperSha256": self.wrapper.helper_digest()}
        self.write("aira-transport.json", self.typed)
        self.write(self.wrapper.MARKER, self.marker)
        self.write("aira-agents-chats.json", MARKS)  # as saved by an earlier poll
        self.core, self.bridge, self.sessions, self.routed, self.hermes = [], [], [], [], []
        self.answers = {"poll": {"chats": MARKS, "members": [], "deliveries": []}, "quote": {"is": "agent"},
                        "ingress": {"accepted": True}, "claim": CARD, "ack": {"accepted": True},
                        "send": {"messageId": "fixture-native", "messageIds": ["fixture-native"]}}

        def session():
            self.sessions.append(Session(self.core_post))
            return self.sessions[-1]

        self.wrapper._new_session = session
        self.adapter = SimpleNamespace(_profile_home=self.home, _http_session=SimpleNamespace(post=self.bridge_post),
                                       _bridge_port=9999, _running=True, _shutting_down=False,
                                       _is_sender_authorized=lambda *_: True, _poll_task=None,
                                       _pending_text_batches={}, _process_inbound=self.process_inbound)
        self.addAsyncCleanup(self.wrapper.stop, self.adapter)

    def hurry(self, sleep=0.02):
        """A short retry wait lets the worker poll often, so only tests that do not count polls use it."""
        self.enterContext(patch.object(self.wrapper.agents, "asyncio", HelperClock(sleep)))

    def write(self, name, value, mode=0o600):
        path = self.home / name
        path.write_text(value if isinstance(value, str) else json.dumps(value))
        path.chmod(mode)

    def core_post(self, url, *, json, headers, allow_redirects, timeout):
        prefix = "http://127.0.0.1:9981/v1/aira/agents/"
        self.assertTrue(url.startswith(prefix))
        self.assertEqual(headers.pop("Authorization"), "Bearer " + TOKEN)
        self.assertEqual(list(headers), ["x-aira-agents-route"])
        self.assertFalse(allow_redirects)
        route = url[len(prefix):]
        self.routed.append((route, headers["x-aira-agents-route"]))
        self.core.append((route, json))
        answer = self.answers[route]
        answer = answer() if callable(answer) else answer
        if answer == {"accepted": True} and json.get("approvalOnly"):
            answer = {"accepted": False, "ordinary": True}  # the core rules an unrelated text ordinary
        if isinstance(answer, Exception):
            raise answer
        if isinstance(answer, Slow):
            return answer
        if isinstance(answer, Refused):
            return Response(answer.body, answer.status)
        return Response(dict(answer))

    def bridge_post(self, url, **options):
        self.assertTrue(url.startswith("http://127.0.0.1:9999/"))
        self.assertNotIn("headers", options)  # the adapter session owns the bridge credential
        self.assertNotIn(TOKEN, json.dumps(options["json"]))
        self.bridge.append((url.rsplit("/", 1)[1], options["json"]))
        return Response(self.answers["send"])

    def routes(self, name):
        return [body for route, body in self.core if route == name]

    async def process_inbound(self, data):
        self.hermes.append(data["messageId"])

    async def poll(self, *batch):
        """One poll loop turn: the loop takes every message the helper hands over."""
        return list(await self.wrapper.before_hermes(self.adapter, list(batch)))

    def rotate(self, route=OTHER_ROUTE):
        self.write(self.wrapper.MARKER, {**self.marker, "routeId": route})

    def later(self, seconds):
        clock = self.wrapper.agents.time.monotonic
        stub = SimpleNamespace(monotonic=lambda: clock() + seconds, time=time.time)
        self.enterContext(patch.object(self.wrapper.agents, "time", stub))
        self.enterContext(patch.object(self.wrapper, "time", stub, create=True))

    async def settle(self, done):
        for _ in range(200):
            if done():
                return
            await asyncio.sleep(0.01)
        self.fail("helper did not settle")

    async def test_dm_command_is_consumed_and_text_passes(self):
        ordinary = message("fixture ordinary text", mid="fixture-two")
        self.assertEqual(await self.poll(message(), ordinary), [ordinary])
        [event] = self.routes("ingress")
        self.assertEqual((event["text"], event["provenance"], event["sender"]), ("/dev", "authored", SENDER))
        self.assertEqual(self.routes("poll")[0]["capabilities"],
                         {"send": True, "mentions": False, "groups": False, "resolveLid": False})
        self.assertEqual(self.bridge, [])  # no capability probes

    async def test_reply_to_a_notice_is_ordinary_and_codes_and_commands_are_held(self):
        self.answers["quote"] = {"is": "agent", "ordinary": True}
        chatter = message("fixture chat", "fixture-list", "fixture-chatter")
        held = [message(text, "fixture-list", f"fixture-held-{i}") for i, text in enumerate(
            ("yes\u00a0ab2d", "send\u00a0K7", "cancel\u2003K7", "\ufeff/dev data", "@123,yes 7K4P"))]
        released = await self.poll(chatter, *held)
        await self.settle(lambda: len(self.routes("ingress")) == len(held))
        released += await self.poll()
        self.assertEqual(released, [chatter])
        self.assertEqual(chatter["quotedText"], "")
        self.assertEqual(sorted(e["text"] for e in self.routes("ingress")), sorted(m["body"] for m in held))

    async def test_unquoted_answer_goes_to_core_and_a_code_never_as_one(self):
        self.write("aira-agents-chats.json", APPROVAL)
        self.answers["poll"] = {**self.answers["poll"], "chats": APPROVAL}
        answer, code = message("Water", mid="fixture-water"), message("link\u00a07K4P", mid="fixture-code")
        released = await self.poll(answer, code)
        await self.settle(lambda: len(self.routes("ingress")) == 2)
        released += await self.poll()
        self.assertEqual(released, [answer])  # the double rules an unrelated text ordinary
        self.assertEqual({e["text"]: e.get("approvalOnly") for e in self.routes("ingress")},
                         {"Water": True, "link\u00a07K4P": None})

    async def test_quoted_card_carries_keyed_hash_only(self):
        self.assertEqual(await self.poll(message("fixture answer", "fixture-card")), [])
        [quote] = self.routes("quote")
        self.assertEqual(quote["quotedHash"], hmac.digest(TOKEN.encode(), b"fixture card", "sha256").hex())
        self.assertNotIn("preview", quote)

    async def test_attach_claims_sends_and_acknowledges(self):
        self.answers["poll"] = {"chats": MARKS, "members": ["fixture-room@g.us"], "deliveries": [
            {"id": "fixture-group-delivery", "group": "fixture-room@g.us"}, {"id": "fixture-delivery"}]}
        self.wrapper.start(self.adapter)
        await self.settle(lambda: self.routes("ack"))
        self.assertEqual(self.bridge, [("send", {"chatId": DM, "message": "fixture card"})])
        self.assertEqual(self.routes("claim"), [{"id": "fixture-delivery"}])
        self.assertEqual(self.routes("ack")[0]["nativeIds"], ["fixture-native"])
        self.assertEqual(self.routes("members"), [])
        self.assertTrue((self.home / "aira-agents-chats.json").exists())
        worker = self.adapter._aira_agents.worker
        await self.wrapper.stop(self.adapter)
        self.assertTrue(worker.done())
        self.assertTrue(all(session.closed for session in self.sessions))

    async def test_shutting_down_starts_nothing(self):
        self.adapter._shutting_down = True
        self.assertEqual(await self.poll(message()), [])
        self.assertEqual((self.core, self.sessions), ([], []))

    async def test_revoked_or_absent_follows_saved_marks(self):
        ordinary = message("fixture ordinary text", mid="fixture-two")
        other = dict(message(), chatId="fixture-other@lid")
        for state in ("revoked", None):
            if state:
                self.write(self.wrapper.MARKER, {**self.marker, "state": state})
            else:
                (self.home / self.wrapper.MARKER).unlink()
            with self.subTest(state=state):
                (self.home / "aira-agents-chats.json").unlink(missing_ok=True)
                batch = [message(), ordinary, other]
                self.assertEqual(await self.poll(*batch), batch)
                self.write("aira-agents-chats.json", MARKS)
                self.assertEqual(await self.poll(*batch), [ordinary, other])
                self.wrapper.start(self.adapter)
                self.assertEqual((self.core, self.sessions, self.bridge), ([], [], []))

    async def test_revocation_stops_worker_and_holds_pending(self):
        self.answers["ingress"] = {"accepted": None}  # core not ready: the event stays pending
        self.assertEqual(await self.poll(message()), [])
        worker = self.adapter._aira_agents.worker
        self.write(self.wrapper.MARKER, {**self.marker, "state": "revoked"})
        calls = len(self.core)
        ordinary = message("fixture ordinary text", mid="fixture-two")
        self.assertEqual(await self.poll(ordinary), [ordinary])
        self.assertTrue(worker.done())
        self.assertEqual((self.adapter._aira_agents.pending, len(self.core), self.bridge), ({}, calls, []))

    async def test_bad_or_mismatched_marker_holds_back(self):
        cases = {
            "extra key": {**self.marker, "extra": 1},
            "duplicate key": json.dumps(self.marker)[:-1] + ', "state": "revoked"}',
            "bool version": {**self.marker, "schemaVersion": True},
            "wrong digest": {**self.marker, "helperSha256": "0" * 64},
            "other parent": {**self.marker, "parentRouteId": "33333333-3333-4333-8333-333333333333"},
            "other profile": {**self.marker, "profile": "another"},
            "same route": {**self.marker, "routeId": PARENT},
            "not json": "fixture",
        }
        ordinary = message("fixture ordinary text", mid="fixture-two")
        for name, value in cases.items():
            with self.subTest(name):
                self.write(self.wrapper.MARKER, value)
                self.assertEqual(await self.poll(message(), ordinary), [ordinary])
        self.write(self.wrapper.MARKER, self.marker, mode=0o644)
        self.assertEqual(await self.poll(message()), [])
        self.write(self.wrapper.MARKER, self.marker)
        (self.home / "aira-transport.json").unlink()
        self.assertEqual(await self.poll(message()), [])
        self.assertEqual((self.core, self.bridge), ([], []))

    async def test_unauthorized_or_unknown_sender_never_reaches_core(self):
        for answer in (False, None):
            self.adapter._is_sender_authorized = lambda *_: answer
            # As on the legacy gateway, Hermes's own intake gate then handles the message.
            self.assertEqual(await self.poll(message()), [message()])
        self.assertEqual(self.routes("ingress"), [])


    def command(self, mid, body="/dev"):
        return message(body, mid=mid)

    async def pending_approval(self, *batch):
        """The core is not ready, so an approval candidate stays undecided."""
        self.write("aira-agents-chats.json", [{**MARKS[0], "approval": True}])
        self.answers["poll"] = {**self.answers["poll"], "chats": [{**MARKS[0], "approval": True}]}
        self.answers["ingress"] = {"accepted": None}
        return await self.poll(*batch)

    # Route generations (finding 3).

    async def test_queued_work_never_moves_to_another_route(self):
        self.answers["ingress"] = OSError()
        self.assertEqual(await self.poll(message()), [])
        self.answers["ingress"] = {"accepted": True}
        self.rotate()
        await self.poll()
        await asyncio.sleep(1.2)
        self.assertEqual([route for name, route in self.routed if name == "ingress"], [ROUTE])
        self.assertEqual(await self.poll(), [])

    async def test_ordinary_candidate_survives_a_route_change_without_the_new_route(self):
        self.hurry()
        text = self.command("fixture-time", "2 pm works")
        self.assertEqual(await self.pending_approval(text), [])
        self.answers["ingress"] = {"accepted": True}
        self.rotate()
        released = await self.poll()
        await asyncio.sleep(0.1)
        released += await self.poll()
        self.assertEqual(released, [text])
        self.assertEqual([route for name, route in self.routed if name == "ingress"], [ROUTE])

    async def unanswered_request(self):
        self.write("aira-agents-chats.json", [])
        self.answers["poll"] = {"chats": [], "members": [], "deliveries": [], "requests": [DM]}
        self.wrapper.start(self.adapter)
        await self.settle(lambda: self.adapter._aira_agents.requests)
        self.answers["ingress"] = OSError()
        request = message()
        self.assertEqual(await self.poll(request), [])
        return request

    async def test_unanswered_access_request_survives_the_end_of_the_helper(self):
        await self.unanswered_request()
        await self.wrapper.stop(self.adapter)
        self.assertEqual(self.hermes, ["fixture-mid"])

    async def test_unanswered_access_request_survives_a_mismatched_marker(self):
        request = await self.unanswered_request()
        self.write(self.wrapper.MARKER, "{}")
        self.assertEqual(await self.poll(), [request])

    async def test_unanswered_access_request_survives_a_route_change(self):
        request = await self.unanswered_request()
        self.rotate()
        released = await self.poll()
        await asyncio.sleep(1.2)
        self.assertEqual(released + await self.poll(), [request])
        self.assertEqual({route for name, route in self.routed if name == "ingress"}, {ROUTE})

    def deliveries(self):
        self.answers["poll"] = {"chats": MARKS, "members": [], "deliveries": [{"id": "fixture-delivery"}]}

    async def test_claimed_message_is_checked_again_before_the_bridge(self):
        def during_claim(change):
            def answer():
                change()
                return dict(CARD)
            return answer

        async def during_exit_check():
            self.rotate()

        changes = {
            "rotated at claim": lambda: self.answers.update(claim=during_claim(self.rotate)),
            "removed at claim": lambda: self.answers.update(
                claim=during_claim((self.home / self.wrapper.MARKER).unlink)),
            "rotated at bridge exit check": lambda: setattr(self.adapter, "_check_managed_bridge_exit",
                                                            during_exit_check),
        }
        for name, change in changes.items():
            with self.subTest(name):
                await self.wrapper.stop(self.adapter)
                self.adapter._aira_agents = None
                self.adapter._check_managed_bridge_exit = None
                self.core.clear()
                self.write(self.wrapper.MARKER, self.marker)
                (self.home / "aira-agents-attempts.json").unlink(missing_ok=True)
                self.answers["claim"] = CARD
                self.deliveries()
                change()
                self.wrapper.start(self.adapter)
                await self.settle(lambda: self.routes("claim"))
                await asyncio.sleep(0.1)
                self.assertEqual(self.bridge, [])

    async def test_delivery_announced_on_an_old_route_is_not_claimed_on_the_new(self):
        def poll():
            self.rotate()
            return {"chats": MARKS, "members": [], "deliveries": [{"id": "fixture-delivery"}]}

        self.answers["poll"] = poll
        self.wrapper.start(self.adapter)
        await self.settle(lambda: self.routes("poll"))
        await asyncio.sleep(0.1)
        self.assertEqual((self.routes("claim"), self.bridge), ([], []))

    async def test_document_is_not_sent_after_the_route_changes(self):
        documents = []

        async def send_document(*args, **kwargs):
            documents.append(args)

        def bridge(url, **options):
            self.rotate()
            return self.bridge_post(url, **options)

        self.adapter.send_document = send_document
        self.adapter._http_session = SimpleNamespace(post=bridge)
        self.answers["claim"] = {**CARD, "file": {"name": "report.md", "base64": "Zml4dHVyZQ=="}}
        self.deliveries()
        self.wrapper.start(self.adapter)
        await self.settle(lambda: self.routes("ack"))
        self.assertEqual((documents, self.routes("ack")[0]["outcome"]), ([], "unknown"))

    # Ordinary messages are never lost (finding 5).

    async def test_stop_hands_over_late_released_reply_once(self):
        self.hurry()
        gate = asyncio.Event()
        self.answers["quote"] = {"is": "other"}

        async def slow(adapter, route, body):
            if route == "quote":
                await gate.wait()
            return await real(adapter, route, body)

        real = self.wrapper.agents._post
        with patch.object(self.wrapper.agents, "_post", slow):
            self.assertEqual(await self.poll(message("fixture reply", "fixture-card", "fixture-late")), [])
            gate.set()
            await asyncio.sleep(0.1)
            await self.wrapper.stop(self.adapter)
            await self.wrapper.stop(self.adapter)
        self.assertEqual(self.hermes, ["fixture-late"])

    async def test_stop_hands_over_undecided_ordinary_text_in_order_and_holds_commands(self):
        batch = [self.command("fixture-a", "2 pm works"), self.command("fixture-b"),
                 self.command("fixture-c", "see you there"), self.command("fixture-d", "yes `ab2d`")]
        self.assertEqual(await self.pending_approval(*batch), [])
        await self.wrapper.stop(self.adapter)
        self.assertEqual(self.hermes, ["fixture-a", "fixture-c"])

    async def test_stop_keeps_what_the_poll_loop_had_not_taken(self):
        batch = [self.command(f"fixture-{n}", "fixture ordinary text") for n in "abc"]
        started = asyncio.Event()

        async def loop():
            for data in await self.wrapper.before_hermes(self.adapter, batch):
                if data["messageId"] == "fixture-b":
                    started.set()
                    await asyncio.sleep(60)  # still building the event
                self.hermes.append(data["messageId"])

        self.adapter._poll_task = asyncio.create_task(loop())
        await started.wait()
        await self.wrapper.stop(self.adapter)
        self.assertTrue(self.adapter._poll_task.done())
        self.assertEqual(self.hermes, ["fixture-a", "fixture-b", "fixture-c"])

    async def test_stop_during_a_batch_loses_nothing(self):
        """The poll loop is cancelled while the helper still waits for the core's first answer."""
        self.write("aira-agents-chats.json", [{**MARKS[0], "approval": True}])
        asked = asyncio.Event()

        async def silent(adapter, route, body):
            if route == "poll":
                return await real(adapter, route, body)
            asked.set()
            await asyncio.sleep(60)

        real = self.wrapper.agents._post

        batch = [self.command("fixture-a", "2 pm works"),
                 dict(self.command("fixture-b", "fixture ordinary text"), chatId="fixture-other@lid")]

        async def loop():
            for data in await self.wrapper.before_hermes(self.adapter, batch):
                self.hermes.append(data["messageId"])

        with patch.object(self.wrapper.agents, "_post", silent):
            self.adapter._poll_task = asyncio.create_task(loop())
            await asked.wait()
            await self.wrapper.stop(self.adapter)
        self.assertEqual(self.hermes, ["fixture-a", "fixture-b"])

    async def test_timed_out_approval_check_releases_ordinary_text(self):
        self.hurry()
        for failure in ({"accepted": None}, OSError()):
            with self.subTest(failure=failure):
                text = self.command("fixture-time", "2 pm works")
                self.assertEqual(await self.pending_approval(text), [])
                self.answers["ingress"] = failure
                self.later(31)
                await asyncio.sleep(0.1)
                self.assertEqual(await self.poll(), [text])
                self.assertEqual(self.bridge, [])

    async def test_helper_crash_releases_ordinary_and_keeps_commands(self):
        batch = [self.command("fixture-a", "fixture ordinary text"), self.command("fixture-b")]
        with patch.object(self.wrapper.agents, "before_hermes", AsyncMock(side_effect=RuntimeError)):
            self.assertEqual(await self.poll(*batch), batch[:1])
        with patch.object(self.wrapper.agents, "maybe_agent", side_effect=RuntimeError):
            self.assertEqual(await self.poll(*batch), batch[:1])

    async def test_message_the_loop_failed_on_is_not_replayed_and_the_rest_follow(self):
        batch = [self.command(f"fixture-{n}", "fixture ordinary text") for n in "abc"]
        with self.assertRaises(RuntimeError):
            for data in await self.wrapper.before_hermes(self.adapter, batch):
                if data["messageId"] == "fixture-b":
                    raise RuntimeError
        self.assertEqual(await self.poll(), batch[2:])
        self.assertEqual(await self.poll(), [])

    async def test_held_command_on_an_unchanged_route_still_gets_the_outage_notice(self):
        self.answers["ingress"] = {"accepted": None}
        self.assertEqual(await self.poll(message()), [])
        self.later(31)
        await self.settle(lambda: self.bridge)
        self.assertEqual(self.bridge, [("send", {"chatId": DM, "message": "fixture outage"})])

    # Every fault at every call: ordinary text arrives exactly once, commands never, nothing crosses routes.

    async def test_fault_at_each_call(self):
        self.hurry(1)
        marks = [{**MARKS[0], "approval": True}]
        batch = [self.command("fixture-a", "2 pm works"), self.command("fixture-b"),
                 self.command("fixture-c", "link `7K4P`"),
                 dict(self.command("fixture-d", "fixture ordinary text"), chatId="fixture-other@lid"),
                 message("fixture reply", "fixture-card", "fixture-e"), self.command("fixture-f", "see you")]
        ordinary = ["fixture-a", "fixture-d", "fixture-f"]
        real, faults = self.wrapper.agents._post, ("raise", "rotate", "remove", "hang", "crash")

        for at in range(8):
            for fault in faults:
                with self.subTest(at=at, fault=fault):
                    await self.wrapper.stop(self.adapter)
                    self.adapter._aira_agents = None
                    self.write(self.wrapper.MARKER, self.marker)
                    self.write("aira-agents-chats.json", marks)
                    (self.home / "aira-agents-attempts.json").unlink(missing_ok=True)
                    for log in (self.hermes, self.core, self.bridge, self.routed):
                        log.clear()
                    self.wrapper._POLLED.clear()
                    self.answers.update(poll={"chats": marks, "members": [], "deliveries": [{"id": CARD["id"]}]},
                                        ingress={"accepted": True}, quote={"is": "other"})
                    calls, changed = [], []

                    async def faulty(adapter, route, body):
                        calls.append(route)
                        if len(calls) - 1 == at:
                            if fault == "raise":
                                raise OSError
                            if fault == "crash":
                                raise RuntimeError
                            if fault == "hang":
                                await asyncio.sleep(60)
                            answer = await real(adapter, route, body)
                            changed.append((len(self.routed), len(self.bridge)))
                            if fault == "rotate":
                                self.rotate()
                            else:
                                (self.home / self.wrapper.MARKER).unlink(missing_ok=True)
                            return answer
                        return await real(adapter, route, body)

                    with patch.object(self.wrapper.agents, "_post", faulty):
                        seen = []
                        for turn in (batch, [], []):
                            seen += [m["messageId"] for m in await self.poll(*turn)]
                            await asyncio.sleep(0.02)
                        await self.wrapper.stop(self.adapter)
                    seen += self.hermes
                    for mid in ordinary:
                        self.assertEqual(seen.count(mid), 1, (mid, seen, calls))
                    self.assertFalse({"fixture-b", "fixture-c"} & set(seen), seen)
                    self.assertLessEqual(seen.count("fixture-e"), 1)
                    self.assertTrue({r for name, r in self.routed if name in ("ingress", "quote")} <= {ROUTE})
                    if changed:
                        routed, sent = changed[0]
                        self.assertEqual(len(self.bridge), sent)
                        if fault == "remove":
                            self.assertEqual(self.routed[routed:], [])

    # Sign-in codes (review 2).

    def forget(self):
        """A fresh process: no poll has succeeded yet."""
        self.wrapper._POLLED.clear()
        (self.home / "aira-agents-chats.json").unlink(missing_ok=True)

    async def test_nothing_is_released_as_unmarked_before_the_first_poll(self):
        self.hurry()
        self.forget()
        self.answers["poll"] = OSError()
        batch = [self.command("fixture-a", "link 7K4P"), self.command("fixture-b"),
                 message("fixture reply", "fixture-card", "fixture-c"),
                 self.command("fixture-d", "fixture ordinary text")]
        self.assertEqual(await self.poll(*batch), batch[3:])
        self.assertEqual({name for name, _ in self.routed}, {"poll"})
        self.later(31)
        await asyncio.sleep(0.1)
        # An unquoted /dev is no secret: with no mark at all it becomes ordinary chat, as an unanswered request does.
        self.assertEqual(await self.poll(), [batch[1]])
        self.assertEqual(self.bridge, [])

    async def test_code_that_quotes_is_judged_by_its_content(self):
        self.answers["quote"] = {"is": "other"}
        self.wrapper.start(self.adapter)
        await self.settle(lambda: self.routes("poll"))
        for n, text in enumerate(LOGINS):
            with self.subTest(text=text):
                self.core.clear()
                self.assertEqual(await self.poll(message(text, "fixture-card", f"fixture-{n}")), [])
                await self.settle(lambda: self.routes("ingress"))
                [event] = self.routes("ingress")
                self.assertEqual((event["text"], event["provenance"]), (text, "authored"))
                self.assertNotIn("quotedMid", event)
        forwarded = message("link 7K4P", mid="fixture-forwarded")
        forwarded["airaPhotoOrigin"].update(provenance="unknown", forwarded=True)
        self.core.clear()
        self.assertEqual(await self.poll(forwarded), [])
        self.assertEqual(self.routes("ingress"), [])

    async def test_live_wrapper_reads_the_shared_examples(self):
        for text in HELD + FREE:
            with self.subTest(text=text):
                batch = [self.command("fixture-a", text)]
                self.assertEqual(await self.poll(*batch), batch if text in FREE else [])

    async def test_held_code_is_dropped_when_the_route_ends_before_the_first_poll(self):
        self.hurry()
        for end in ("removed", "revoked", "stop"):
            with self.subTest(end=end):
                await self.wrapper.stop(self.adapter)
                self.adapter._aira_agents = None
                self.write(self.wrapper.MARKER, self.marker)
                self.forget()
                self.hermes.clear()
                self.answers["poll"] = OSError()
                text = self.command("fixture-b", "fixture ordinary text")
                seen = await self.poll(self.command("fixture-a", "link 7K4P"), text)
                if end == "removed":
                    (self.home / self.wrapper.MARKER).unlink()
                elif end == "revoked":
                    self.write(self.wrapper.MARKER, {**self.marker, "state": "revoked"})
                else:
                    await self.wrapper.stop(self.adapter)
                seen += await self.poll()
                await self.wrapper.stop(self.adapter)
                self.assertEqual([m["messageId"] for m in seen] + self.hermes, ["fixture-b"])

    async def test_dev_held_for_the_first_poll_can_still_ask_for_access(self):
        self.hurry()
        self.forget()
        self.answers["poll"] = OSError()
        self.assertEqual(await self.poll(message()), [])
        self.answers["poll"] = {"chats": [], "members": [], "deliveries": [], "requests": [DM]}
        await self.settle(lambda: self.routes("ingress"))
        self.assertEqual(await self.poll(), [])

    # Review 3: marks that could not be saved, per-message first-poll judgement, cards on a fresh profile.

    async def test_marks_that_were_not_saved_are_not_trusted(self):
        self.hurry()
        self.write("aira-agents-chats.json", GROUP_MARKS[1:])
        self.answers["poll"] = {"chats": GROUP_MARKS[1:], "members": [], "deliveries": []}
        self.wrapper.start(self.adapter)
        await self.settle(lambda: self.routes("poll"))
        with patch.object(self.wrapper.agents, "_save", side_effect=OSError):
            self.answers["poll"] = {"chats": MARKS, "members": [], "deliveries": []}
            polls = len(self.routes("poll"))
            await self.settle(lambda: len(self.routes("poll")) > polls + 1)
            code = self.command("fixture-a", "link 7K4P")
            text = self.command("fixture-b", "fixture ordinary text")
            self.assertEqual(await self.poll(code, text, card_reply()), [text])
            self.assertEqual({name for name, _ in self.routed}, {"poll"})
            # Without a route, what was saved last still proves nothing.
            (self.home / self.wrapper.MARKER).unlink()
            self.assertEqual(await self.poll(), [])
            late = [self.command("fixture-c", "link 7K4P"), card_reply("fixture-d")]
            self.assertEqual(await self.poll(*late), [])

    def offline(self, messages):
        """The patched adapter's filter, run on the adapter that the wrapper sees."""
        scope = {"Path": Path, "os": os, "re": re, "logging": logging}
        exec("class Adapter:\n" + overlay.FALLBACK.decode(), scope)
        return scope["Adapter"]._aira_agents_offline(self.adapter, messages)

    async def test_a_later_saved_poll_restores_the_offline_filter(self):
        self.hurry()
        self.write("aira-agents-chats.json", [])
        self.answers["poll"] = {"chats": MARKS, "members": [], "deliveries": []}
        with patch.object(self.wrapper.agents, "_save", side_effect=OSError):
            self.wrapper.start(self.adapter)
            await self.settle(lambda: self.routes("poll"))
            self.assertEqual(self.offline([card_reply()]), [])
        polls = len(self.routes("poll"))
        await self.settle(lambda: len(self.routes("poll")) > polls + 1)
        self.assertEqual(self.offline([card_reply()]), [card_reply()])

    async def test_each_waiting_message_is_judged_again_for_itself(self):
        self.hurry()
        self.forget()
        self.answers["poll"] = OSError()
        batch = [self.command("fixture-a"), self.command("fixture-b")]
        self.assertEqual(await self.poll(*batch), [])
        self.answers["ingress"] = {"accepted": False}  # the core refuses both requests
        self.answers["poll"] = {"chats": [], "members": [], "deliveries": [], "requests": [DM]}
        await self.settle(lambda: len(self.routes("ingress")) == 2)
        self.assertEqual(await self.poll(), batch)

    async def test_card_reply_on_a_fresh_profile_waits_for_the_first_poll(self):
        self.hurry()
        for marks, released in ((GROUP_MARKS, False), ([], True)):
            with self.subTest(released=released):
                await self.wrapper.stop(self.adapter)
                self.adapter._aira_agents = None
                self.forget()
                self.core.clear()
                self.answers.update(poll=OSError(), quote={"is": "agent"})
                reply = card_reply(f"fixture-{released}")
                self.assertEqual(await self.poll(reply), [])
                self.assertEqual(self.routes("quote"), [])
                self.answers["poll"] = {"chats": marks, "members": [], "deliveries": []}
                await asyncio.sleep(0.15)
                self.assertEqual(await self.poll(), [reply] if released else [])
                self.assertEqual(len(self.routes("quote")), 0 if released else 1)
                self.assertEqual((self.routes("ingress"), self.bridge), ([], []))

    async def test_card_reply_is_not_released_at_stop_before_the_first_poll(self):
        self.forget()
        self.answers["poll"] = OSError()
        self.assertEqual(await self.poll(card_reply()), [])
        await self.wrapper.stop(self.adapter)
        self.assertEqual(self.hermes, [])

    # The helper's rule for a code, through this adapter's _post and _marks.

    async def test_code_is_judged_only_by_a_poll_that_started_after_it(self):
        self.hurry()
        unmarked, marked = ({"chats": chats, "members": [], "deliveries": []} for chats in ([], MARKS))
        for case in ("first poll", "route change", "failed save"):
            for after, released in ((marked, False), (unmarked, True)):
                with self.subTest(case=case, released=released):
                    await self.wrapper.stop(self.adapter)
                    self.adapter._aira_agents = None
                    self.write(self.wrapper.MARKER, self.marker)
                    self.forget()
                    gate = asyncio.Event()
                    self.answers["poll"] = Slow(unmarked, gate) if case == "first poll" else unmarked
                    self.wrapper.start(self.adapter)
                    polls = len(self.routes("poll"))
                    await self.settle(lambda: len(self.routes("poll")) > polls)
                    if case != "first poll":
                        await self.settle(lambda: self.wrapper._POLLED)
                        # An answer with older marks is still on its way when the code arrives.
                        self.answers["poll"] = Slow(unmarked, gate)
                        if case == "route change":
                            self.rotate()
                        polls = len(self.routes("poll"))
                        await self.settle(lambda: len(self.routes("poll")) > polls)
                    self.core.clear()
                    self.routed.clear()
                    code = self.command("fixture-a", "link 7K4P")
                    self.assertEqual(await self.poll(code), [])
                    save = self.wrapper.agents._save
                    failing = [case == "failed save"]

                    def flaky(path, data):
                        if failing[0] and path.name == "aira-agents-chats.json":
                            raise OSError
                        save(path, data)

                    with patch.object(self.wrapper.agents, "_save", flaky):
                        newer = asyncio.Event()
                        self.answers["poll"] = Slow(marked if failing[0] else after, newer)
                        gate.set()
                        await asyncio.sleep(0.15)
                        # The older answer alone judges nothing, whatever it says.
                        self.assertEqual((await self.poll(), self.routes("ingress")), ([], []))
                        newer.set()
                        if failing[0]:
                            await asyncio.sleep(0.15)
                            # Marks that were not saved judge nothing.
                            self.assertEqual((await self.poll(), self.routes("ingress")), ([], []))
                            failing[0] = False
                            self.answers["poll"] = after
                        await asyncio.sleep(0.2)
                        seen = await self.poll()
                    self.assertEqual(seen, [code] if released else [])
                    self.assertEqual(len(self.routes("ingress")), 0 if released else 1)
                    if case == "route change" and not released:
                        self.assertEqual({r for name, r in self.routed if name == "ingress"}, {OTHER_ROUTE})

    # Review 4: the first successful poll judges every waiting message, and its verdict stays.

    async def test_poll_verdicts_survive_a_shutdown_and_a_route_change(self):
        self.hurry()
        for end in ("stop", "rotated", "removed"):
            with self.subTest(end=end):
                await self.wrapper.stop(self.adapter)
                self.adapter._aira_agents = None
                self.write(self.wrapper.MARKER, self.marker)
                self.forget()
                self.write("aira-agents-chats.json", [GROUP_MARKS[1]])
                self.hermes.clear()
                self.core.clear()
                self.answers["poll"] = OSError()
                self.answers["ingress"] = {"accepted": None}
                batch = [self.command("fixture-a"), self.command("fixture-b"), card_reply("fixture-c"),
                         card_reply("fixture-d")]
                # The second card reply is in a group that the poll no longer marks.
                batch[3] = dict(batch[3], chatId="fixture-other-room@g.us")
                self.write("aira-agents-chats.json", [GROUP_MARKS[1], {**GROUP_MARKS[1], "id": batch[3]["chatId"]}])
                self.answers["quote"] = OSError()
                seen = await self.poll(*batch)
                self.answers["poll"] = {"chats": [GROUP_MARKS[1]], "members": [], "deliveries": [],
                                        "requests": [DM]}
                await self.settle(lambda: self.routes("ingress"))
                if end == "stop":
                    await self.wrapper.stop(self.adapter)
                elif end == "rotated":
                    self.rotate()
                else:
                    (self.home / self.wrapper.MARKER).unlink()
                for _ in range(3):
                    seen += await self.poll()
                    await asyncio.sleep(0.05)
                await self.wrapper.stop(self.adapter)
                got = sorted([m["messageId"] for m in seen] + self.hermes)
                self.assertEqual(got, ["fixture-a", "fixture-b", "fixture-d"])

    async def test_dev_behind_a_byte_order_mark_can_ask_for_access(self):
        self.write("aira-agents-chats.json", [])
        self.answers["poll"] = {"chats": [], "members": [], "deliveries": [], "requests": [DM]}
        self.wrapper.start(self.adapter)
        await self.settle(lambda: self.adapter._aira_agents.requests)
        self.assertEqual(await self.poll(message("\ufeff/dev")), [])
        self.assertEqual(len(self.routes("ingress")), 1)

    # Review 5: a poll judges its own route only, inside each message's deadline, and a request gets its window.

    def quotes(self):
        return [message("fixture answer", "fixture-card", "fixture-dm"), card_reply("fixture-group")]

    async def first_poll_on_its_way(self, answer, hurry=True):
        """The adapter has started its first poll. ``gate`` lets the answer arrive."""
        if hurry:
            self.hurry()
        self.forget()
        self.write("aira-agents-chats.json", GROUP_MARKS)
        gate = asyncio.Event()
        self.answers["poll"] = Slow(answer, gate)
        self.wrapper.start(self.adapter)
        await self.settle(lambda: self.routes("poll"))
        return gate

    async def test_another_routes_poll_releases_nothing(self):
        unmarked = {"chats": [], "members": [], "deliveries": []}
        for end in ("running", "stop"):
            with self.subTest(end=end):
                await self.wrapper.stop(self.adapter)
                self.adapter._aira_agents = None
                self.write(self.wrapper.MARKER, self.marker)
                self.hermes.clear()
                # The queues keep their one-second wait, so the next route polls before they look again.
                gate = await self.first_poll_on_its_way(OSError(), hurry=False)
                self.answers["quote"] = OSError()
                seen = await self.poll(*self.quotes())
                self.rotate()
                self.answers["poll"] = unmarked
                gate.set()
                await asyncio.sleep(0.05)
                self.adapter._aira_agents.wake.set()
                await self.settle(lambda: self.wrapper._POLLED)
                if end == "stop":
                    await self.wrapper.stop(self.adapter)
                seen += await self.poll()
                await asyncio.sleep(1.1)
                seen += await self.poll()
                await self.wrapper.stop(self.adapter)
                self.assertEqual((seen, self.hermes), ([], []))

    async def test_message_of_a_route_that_has_not_polled_waits_for_its_own_poll(self):
        requests = {"chats": [], "members": [], "deliveries": [], "requests": [DM]}
        gate = await self.first_poll_on_its_way({"chats": [], "members": [], "deliveries": []})
        later = asyncio.Event()
        self.rotate()
        request, reply = self.command("fixture-a"), card_reply("fixture-group")
        self.answers["quote"] = {"is": "agent"}
        self.assertEqual(await self.poll(request, reply), [])
        self.answers["poll"] = Slow(requests, later)
        gate.set()
        await asyncio.sleep(0.15)
        self.assertEqual((await self.poll(), self.routes("ingress"), self.routes("quote")), ([], [], []))
        self.answers["ingress"] = {"accepted": False}
        later.set()
        await self.settle(lambda: self.routes("ingress"))
        await asyncio.sleep(0.05)
        # The poll's marks name no group, so the reply is ordinary.
        self.assertEqual((await self.poll(), self.routes("quote")), ([request, reply], []))

    async def test_a_poll_saved_after_the_deadline_releases_no_quote(self):
        gate = await self.first_poll_on_its_way({"chats": [], "members": [], "deliveries": []})
        self.assertEqual(await self.poll(*self.quotes()), [])
        save = self.wrapper.agents._save

        def slow(path, data):
            save(path, data)
            self.later(31)

        with patch.object(self.wrapper.agents, "_save", slow):
            gate.set()
            await asyncio.sleep(0.2)
            self.assertEqual(await self.poll(), [])
        self.assertEqual(self.routes("quote"), [])

    async def test_a_failed_save_never_returns_a_judged_quote_to_a_poll(self):
        gate = await self.first_poll_on_its_way({"chats": GROUP_MARKS, "members": [], "deliveries": []})
        self.answers["quote"] = OSError()
        self.assertEqual(await self.poll(card_reply("fixture-group")), [])
        gate.set()
        await self.settle(lambda: self.routes("quote"))
        unmarked = {"chats": [], "members": [], "deliveries": []}
        self.answers["poll"] = unmarked
        with patch.object(self.wrapper.agents, "_save", side_effect=OSError):
            await self.settle(lambda: not self.wrapper._POLLED)
            await asyncio.sleep(1.1)  # the queue looks again while the marks are untrusted
        await self.settle(lambda: self.wrapper._POLLED)
        await asyncio.sleep(1.1)
        self.assertEqual(await self.poll(), [])
        await self.wrapper.stop(self.adapter)
        self.assertEqual(self.hermes, [])

    async def test_an_expired_command_in_an_unmarked_chat_is_not_lost_at_shutdown(self):
        for judged in (True, False):
            with self.subTest(judged=judged):
                await self.wrapper.stop(self.adapter)
                self.adapter._aira_agents = None
                self.hermes.clear()
                gate = await self.first_poll_on_its_way({"chats": [], "members": [], "deliveries": []}, hurry=False)
                (self.home / "aira-agents-chats.json").unlink()
                batch = [message(mid="fixture-dev"), message("send K7", mid="fixture-send"),
                         message("link 7K4P", mid="fixture-code")]
                self.assertEqual(await self.poll(*batch), [])
                self.later(31)
                if judged:
                    gate.set()
                    await self.settle(lambda: self.wrapper._POLLED)
                await self.wrapper.stop(self.adapter)
                self.assertEqual(self.hermes, ["fixture-dev", "fixture-send"])

    async def test_an_expired_command_is_not_lost_to_a_route_change(self):
        await self.first_poll_on_its_way(OSError(), hurry=False)
        (self.home / "aira-agents-chats.json").unlink()
        self.assertEqual(await self.poll(message(mid="fixture-dev")), [])
        self.later(31)
        self.rotate()
        await asyncio.sleep(1.1)
        self.assertEqual([m["messageId"] for m in await self.poll()], ["fixture-dev"])

    async def test_a_cancel_while_the_poll_loop_ends_still_cleans_up(self):
        async def slow_to_end():
            try:
                await asyncio.sleep(60)
            finally:
                await asyncio.sleep(0.05)

        self.adapter._poll_task = asyncio.create_task(slow_to_end())
        self.wrapper.start(self.adapter)
        await self.settle(lambda: self.routes("poll"))
        worker = self.adapter._aira_agents.worker
        stopping = asyncio.create_task(self.wrapper.stop(self.adapter))
        await asyncio.sleep(0.01)
        stopping.cancel()
        await asyncio.gather(stopping, return_exceptions=True)
        self.assertTrue(worker.done())
        self.assertTrue(all(session.closed for session in self.sessions))

    async def test_request_gets_its_window_when_its_queue_reaches_it(self):
        off = [{**MARKS[0], "on": False}]
        for between, sent in (("6 s", True), ("31 s", False), ("rotated", False), ("stop", False), ("unsaved", False)):
            with self.subTest(between):
                await self.wrapper.stop(self.adapter)
                self.adapter._aira_agents = None
                self.write(self.wrapper.MARKER, self.marker)
                self.core.clear()
                self.hermes.clear()
                requests = {"chats": off, "members": [], "deliveries": [], "requests": [DM]}
                gate = await self.first_poll_on_its_way(requests)
                self.write("aira-agents-chats.json", off)
                self.answers["quote"] = {"is": "unsettled"}
                batch = [message("fixture answer", "fixture-card", "fixture-quote"), self.command("fixture-a")]
                self.assertEqual(await self.poll(*batch), [])
                gate.set()
                await self.settle(lambda: self.routes("quote"))
                seen = []
                with patch.object(self.wrapper.agents, "_save",
                                  side_effect=OSError if between == "unsaved" else self.wrapper.agents._save):
                    if between == "unsaved":
                        self.answers["poll"] = {**requests, "chats": MARKS}
                        await asyncio.sleep(0.1)
                        self.later(31)
                    elif between == "rotated":
                        self.rotate()
                    elif between == "stop":
                        await self.wrapper.stop(self.adapter)
                    else:
                        self.later(int(between.split()[0]))
                    self.answers["quote"] = {"is": "agent"}
                    await asyncio.sleep(0.2)
                    seen += await self.poll()
                released = [m["messageId"] for m in seen] + self.hermes
                asked = [event for event in self.routes("ingress") if event["mid"] == "fixture-a"]
                self.assertEqual((len(asked), released.count("fixture-a")), (1, 0) if sent else (0, 1))
                self.assertNotIn("fixture-quote", released)

    async def test_stop_leaves_no_notice_task_behind(self):
        asked, never = asyncio.Event(), asyncio.Event()
        real = self.wrapper.agents._post

        async def stubborn(adapter, route, body):
            if route != "ingress":
                return await real(adapter, route, body)
            asked.set()
            try:
                await asyncio.sleep(60)
            except asyncio.CancelledError:
                return {"accepted": False}  # the answer arrives in the same turn as the cancellation

        # The outage notice never comes back from the bridge.
        self.adapter._http_session = SimpleNamespace(post=lambda url, **options: Slow({}, never))
        before = asyncio.all_tasks()
        with patch.object(self.wrapper.agents, "_post", stubborn):
            self.assertEqual(await self.poll(self.command("fixture-a", "link 7K4P")), [])
            await asked.wait()
            await self.wrapper.stop(self.adapter)
        self.assertEqual([task for task in asyncio.all_tasks() - before if not task.done()], [])

    async def test_a_cancel_during_the_cleanup_leaves_nothing_behind(self):
        other = "fixture-other@lid"
        real = self.wrapper.agents._post
        # The outage notice never comes back from the bridge.
        never = asyncio.Event()
        self.adapter._http_session = SimpleNamespace(post=lambda url, **options: Slow({}, never))
        self.answers["poll"] = {"chats": MARKS, "members": [], "deliveries": [], "requests": [other]}
        for turns in range(1, 14):  # a task cancelled before its first step runs nothing at all
            with self.subTest(turns=turns):
                self.adapter._aira_agents = None
                self.adapter._aira_agents_inbox = None
                self.sessions.clear()
                before = asyncio.all_tasks()
                asked = set()

                async def stubborn(adapter, route, body):
                    if route != "ingress":
                        return await real(adapter, route, body)
                    asked.add(body["chat"])
                    try:
                        await asyncio.sleep(60)
                    except asyncio.CancelledError:
                        if body["chat"] != DM:
                            raise
                        return {"accepted": False}  # the answer arrives in the same turn as the cancellation

                with patch.object(self.wrapper.agents, "_post", stubborn):
                    self.wrapper.start(self.adapter)
                    await self.settle(lambda: self.adapter._aira_agents.requests)
                    request = dict(message(mid="fixture-request"), chatId=other)
                    batch = [self.command("fixture-a", "link 7K4P"), request]
                    self.assertEqual(await self.poll(*batch), [])
                    await self.settle(lambda: asked == {DM, other})
                    stopping = asyncio.create_task(self.wrapper.stop(self.adapter))
                    for _ in range(turns):
                        await asyncio.sleep(0)
                    stopping.cancel()
                    await asyncio.gather(stopping, return_exceptions=True)
                if not stopping.cancelled():
                    continue
                for _ in range(5):  # the worker's own pause tasks take a turn to end
                    await asyncio.sleep(0)
                self.assertEqual([task for task in asyncio.all_tasks() - before if not task.done()], [])
                self.assertTrue(all(session.closed for session in self.sessions))
                owed = list(self.adapter._aira_agents_inbox.values())
                self.assertEqual([entry.state for entry in owed], ['released'] * len(owed))

    # A refused route is final (review 2).

    async def test_refused_route_ends_without_a_retry_or_a_message(self):
        self.hurry()
        for at in ("ingress", "poll"):
            with self.subTest(at=at):
                await self.wrapper.stop(self.adapter)
                self.adapter._aira_agents = None
                self.rotate(ROUTE if at == "ingress" else OTHER_ROUTE)
                self.core.clear()
                self.answers.update(poll={"chats": APPROVAL, "members": [], "deliveries": []},
                                    ingress={"accepted": None})
                self.write("aira-agents-chats.json", APPROVAL)
                batch = [self.command(f"fixture-{at}-a", "1"), self.command(f"fixture-{at}-b"),
                         self.command(f"fixture-{at}-c", "2 pm works")]
                self.assertEqual(await self.poll(*batch), [])
                self.answers[at] = Refused()
                await asyncio.sleep(0.15)
                released = await self.poll()
                calls = len(self.core)
                later = [self.command(f"fixture-{at}-d", "see you"), self.command(f"fixture-{at}-e", "link 7K4P")]
                released += await self.poll(*later)
                await asyncio.sleep(0.1)
                self.assertEqual(released, [batch[2], later[0]])
                self.assertEqual((len(self.core), self.bridge), (calls, []))

    async def test_other_failures_keep_the_outage_behaviour(self):
        self.hurry()
        self.answers["ingress"] = Refused(503, "agents_route_waiting")
        self.assertEqual(await self.poll(message()), [])
        self.answers["ingress"] = {"accepted": True}
        await asyncio.sleep(0.1)
        self.assertEqual(len(self.routes("ingress")), 2)

    # Approval answers are never released (review 2).

    async def test_complete_decision_is_never_released(self):
        self.hurry()
        texts = [(text, False) for text in COMPLETE] + [(text, True) for text in UNRELATED if text]
        batch = [self.command(f"fixture-{n}", text) for n, (text, _) in enumerate(texts)]
        ordinary = [item for item, (_, free) in zip(batch, texts) if free]
        for end in ("timeout", "rotated", "removed", "revoked", "stop"):
            with self.subTest(end=end):
                await self.wrapper.stop(self.adapter)
                self.adapter._aira_agents = None
                self.write(self.wrapper.MARKER, self.marker)
                self.hermes.clear()
                seen = await self.pending_approval(*batch)
                self.answers["ingress"] = OSError()
                if end == "timeout":
                    self.later(31)
                elif end == "rotated":
                    self.rotate()
                elif end == "removed":
                    (self.home / "aira-transport.json").unlink()
                elif end == "revoked":
                    self.write(self.wrapper.MARKER, {**self.marker, "state": "revoked"})
                if end == "stop":
                    await self.wrapper.stop(self.adapter)
                for _ in range(3):
                    seen += await self.poll()
                    if end == "stop" or len(seen) + len(self.hermes) >= len(ordinary):
                        break
                    await asyncio.sleep(0.05)
                await self.wrapper.stop(self.adapter)
                got = [m["messageId"] for m in seen] + self.hermes
                self.assertEqual(sorted(got), sorted(m["messageId"] for m in ordinary))
                self.write("aira-transport.json", self.typed)

    # Old group cards (review 2).

    async def test_group_card_reply_is_looked_up_and_never_answered(self):
        self.hurry()
        self.write("aira-agents-chats.json", GROUP_MARKS)
        self.answers["poll"] = {"chats": GROUP_MARKS, "members": [], "deliveries": []}
        plain = dict(message("fixture group text", mid="fixture-plain"), chatId=GROUP, isGroup=True)
        foreign = dict(card_reply("fixture-foreign"), quotedParticipant="fixture-other@lid")
        for n, (answer, released) in enumerate((("other", True), ("agent", False), ("lost", False))):
            with self.subTest(answer=answer):
                self.answers["quote"] = {"is": answer}
                reply = card_reply(f"fixture-{n}")
                self.assertEqual(await self.poll(plain, reply, foreign),
                                 [plain, reply, foreign] if released else [plain, foreign])
        self.answers["quote"] = OSError()
        self.assertEqual(await self.poll(card_reply()), [])
        self.later(31)
        await asyncio.sleep(0.1)
        self.assertEqual(await self.poll(), [])
        self.assertEqual({r for r, _ in self.core}, {"poll", "quote"})
        self.assertEqual(self.bridge, [])

    async def test_group_card_reply_without_a_route_follows_the_saved_marks(self):
        self.write("aira-agents-chats.json", GROUP_MARKS)
        plain = dict(message("fixture group text", mid="fixture-plain"), chatId=GROUP, isGroup=True)
        for state in ("revoked", "bad"):
            with self.subTest(state=state):
                self.write(self.wrapper.MARKER, {**self.marker, "state": state})
                self.assertEqual(await self.poll(plain, card_reply()), [plain])
        self.assertEqual((self.core, self.bridge), ([], []))

    async def test_pending_group_lookup_is_not_released_at_stop(self):
        self.write("aira-agents-chats.json", GROUP_MARKS)
        self.answers["poll"] = {"chats": GROUP_MARKS, "members": [], "deliveries": []}
        self.answers["quote"] = OSError()
        self.assertEqual(await self.poll(card_reply()), [])
        await self.wrapper.stop(self.adapter)
        self.assertEqual(self.hermes, [])

    # Groups (finding 7).

    async def test_group_traffic_is_ordinary_and_never_answered(self):
        marks = [*MARKS, {"id": GROUP, "on": True, "outage": "fixture group outage"}]
        self.write("aira-agents-chats.json", marks)
        self.answers["poll"] = {"chats": marks, "members": [], "deliveries": []}
        self.answers["ingress"] = {"accepted": False}
        batch = [dict(message("fixture answer", mid="fixture-a"), chatId=GROUP, isGroup=True),
                 dict(message(mid="fixture-b"), chatId=GROUP, isGroup=True)]
        self.assertEqual(await self.poll(*batch), batch)
        for state in ("revoked", "bad"):
            self.write(self.wrapper.MARKER, {**self.marker, "state": state})
            self.assertEqual(await self.poll(*batch), batch)
        self.assertEqual((self.routes("ingress"), self.routes("quote"), self.bridge), ([], [], []))

    async def test_no_card_is_sent_to_a_group(self):
        self.answers["claim"] = {**CARD, "chat": GROUP}
        self.answers["poll"] = {"chats": [*MARKS, {"id": GROUP, "on": True, "outage": "x"}], "members": [],
                                "deliveries": [{"id": "fixture-delivery"}]}
        self.wrapper.start(self.adapter)
        await self.settle(lambda: self.routes("ack"))
        self.assertEqual((self.bridge, self.routes("ack")[0]["outcome"]), ([], "failed"))


class PatchTests(unittest.TestCase):
    def check(self, before):
        after = overlay.patch_adapter(before)
        compile(after, "adapter.py", "exec")
        self.assertEqual(overlay.restore_adapter(after), before)
        self.assertEqual(overlay.classify_adapter(before), "photo")
        self.assertEqual(overlay.classify_adapter(after), "patched")
        with self.assertRaises(ValueError):
            overlay.restore_adapter(after.replace(b"agents-first", b"agents-last"))
        with self.assertRaises(ValueError):
            overlay.patch_adapter(after)
        return after

    def test_synthetic_source(self):
        source = (b"import asyncio\n\nclass Adapter:\n    def attach(self):\n" + photo.START
                  + b"\n    async def disconnect(self) -> None:\n" + photo.STOP + overlay.STOP
                  + b"\n    def enqueue(self, event):\n        if True:\n" + photo.BATCH
                  + b"\n    async def poll(self, resp):\n        while True:"
                  b"\n            if True:\n                if True:\n"
                  + b"                    if True:\n" + overlay.FETCH + b"                            pass\n")
        with patch.object(standalone_scheduler_patch, "classify_source", return_value="original"):
            after = self.check(photo.patch_adapter(source))
        self.assertLess(after.index(b"_aira_stop_agents(self)"), after.index(b"external bridge left running"))
        self.assertLess(after.index(b"before_hermes(self"), after.index(b"for msg_data in _aira_messages"))

    def test_unpatched_source_is_refused(self):
        with self.assertRaises(ValueError):
            overlay.patch_adapter(overlay.FETCH + overlay.ATTACH)

    @unittest.skipUnless(os.environ.get("AIRA_PINNED_HERMES"), "no pinned public Hermes source")
    def test_pinned_source(self):
        original = (Path(os.environ["AIRA_PINNED_HERMES"]) / overlay.ADAPTER).read_bytes()
        before = photo.patch_adapter(original)
        after = self.check(before)
        with self.assertRaises(ValueError):
            overlay.restore_adapter(after + b"# foreign\n")
        with self.assertRaises(ValueError):
            overlay.patch_adapter(original)

    def test_release_digest_matches_the_pair(self):
        common = (GATEWAY / "aira_agents.py").read_bytes()
        helper = (GATEWAY / "standalone_agents_adapter.py").read_bytes()
        self.assertEqual(overlay.verified_helper_digest(common, helper),
                         hashlib.sha256(common + b"\0" + helper).hexdigest())
        with self.assertRaises(ValueError):
            overlay.verified_helper_digest(common, helper + b"\n")

    def fallback(self, home):
        scope = {"Path": Path, "os": os, "re": re, "logging": logging}
        exec("class Adapter:\n" + overlay.FALLBACK.decode(), scope)
        adapter = scope["Adapter"]()
        adapter._profile_home = home
        return adapter._aira_agents_offline

    def held(self, messages, marks):
        with tempfile.TemporaryDirectory() as home:
            if marks is not None:
                (Path(home) / "aira-agents-chats.json").write_text(marks)
            with patch.dict(os.environ, {"HERMES_HOME": "/nonexistent"}):
                kept = self.fallback(home)(messages)
        return [m["body"] for m in messages if m not in kept]

    COMMANDS = ("/dev", " /DEV show", "*/dev*", "`/dev`", "link 7K4P", "link `7K4P`", "*yes ab2d*", "_no 1234_",
                "~link~ *7k4p*", "```yes ab2d```", "send K7", "`cancel F1`", "*send k7*")
    ORDINARY = ("2 pm works", "yes please", "send me", "what does /dev do?", "/device", "link abcd", "see you")

    def test_offline_fallback_holds_direct_commands_without_any_marks(self):
        batch = [message(body, mid=body) for body in self.COMMANDS + self.ORDINARY]
        for marks in (None, "[]", "not json", json.dumps(MARKS)):
            with self.subTest(marks=marks):
                self.assertEqual(self.held(batch, marks), list(self.COMMANDS))

    def test_offline_fallback_holds_card_quotes_only_with_marks(self):
        quote = message("fixture answer", "fixture-card")
        foreign = dict(message("fixture reply", "fixture-card"), quotedParticipant="fixture-other@lid")
        self.assertEqual(self.held([quote, foreign], None), [])
        self.assertEqual(self.held([quote, foreign], "[]"), [])
        for marks in ("not json", json.dumps(MARKS)):
            self.assertEqual(self.held([quote, foreign], marks), ["fixture answer"])

    def test_offline_fallback_drops_every_code_whatever_the_saved_mark_says(self):
        batch = [message(body, mid=body) for body in ("link 7K4P", "*yes ab2d*")]
        for marks in (json.dumps([{**MARKS[0], "on": False}]), json.dumps(MARKS), "[]", None):
            with self.subTest(marks=marks):
                self.assertEqual(self.held(batch, marks), [m["body"] for m in batch])

    def test_offline_fallback_reads_the_shared_examples(self):
        self.assertEqual(self.held([message(text) for text in HELD + FREE], "[]"), HELD)

    def test_offline_fallback_holds_group_card_quotes_only_in_marked_groups(self):
        batch = [dict(message(body, quote), chatId=GROUP, isGroup=True)
                 for body, quote in (("/dev", None), ("send K7", None), ("fixture answer", "fixture-card"))]
        batch.append(dict(batch[2], body="fixture reply", quotedParticipant="fixture-other@lid"))
        for marks in (None, "[]", json.dumps(MARKS)):
            self.assertEqual(self.held(batch, marks), [])
        for marks in ("not json", json.dumps(GROUP_MARKS)):
            self.assertEqual(self.held(batch, marks), ["fixture answer"])


if __name__ == "__main__":
    unittest.main()
