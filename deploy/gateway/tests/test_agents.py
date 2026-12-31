"""Synthetic agent events and in-process HTTP doubles only."""
import asyncio
import hashlib
import hmac
import json
import os
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from deploy.gateway import aira_agents as agents

DM = "fixture-chat@lid"
GROUP = "fixture-room@g.us"
BOT = "fixture-bot@lid"
KEY = "a" * 64
DELIVERY = "opaque/fixture+delivery"
MARKS = [{"id": chat, "on": True, "outage": "fixture outage"} for chat in (DM, GROUP)]


def message(body="/dev", quote=None, chat=DM, mid="fixture-mid"):
    return {"body": body, "messageId": mid, "chatId": chat, "senderId": "fixture-sender@lid",
            "isGroup": chat == GROUP, "fromOwner": False, "nativeType": "extendedTextMessage",
            "quotedMessageId": quote, "hasQuotedMessage": bool(quote), "quotedText": "fixture card",
            "botIds": [BOT], "timestamp": 123456,
            "readReceiptKey": {"fromMe": False, "id": mid},
            "airaPhotoOrigin": {"fromMe": False, "quoted": bool(quote), "text": body,
                                "provenance": "authored", "forwarded": False}}


class Response:
    status = 200

    def __init__(self, result):
        self.result = result

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        pass

    async def json(self):
        if isinstance(self.result, BaseException):
            raise self.result
        return self.result


class Crash(BaseException):
    pass


class AgentTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        (self.home / "agents").mkdir(mode=0o700)
        token = self.home / "agents/gateway.token"
        token.write_text(f"{KEY}\n", "ascii")
        token.chmod(0o600)
        self.enterContext(patch.dict(os.environ, {"HERMES_HOME": tmp.name, "AIRA_HOST_DATA_DIR": tmp.name,
                                                  "AIRA_CORE_URL": "http://localhost:9981"}, clear=True))
        self.marks = self.home / "aira-agents-chats.json"
        self.marks.write_text(json.dumps(MARKS))
        self.calls = []
        self.answers = {"poll": {"chats": MARKS, "members": [], "deliveries": []},
                        "quote": {"is": "agent"}, "ingress": {"accepted": True},
                        "send": {"messageId": "fixture-native"}, "ack": {"accepted": True},
                        "claim": {"id": DELIVERY, "chat": DM, "text": "fixture card", "goodForMs": 5000}}
        self.adapter = SimpleNamespace(_http_session=self, _bridge_port=9999, _running=True,
                                       _is_sender_authorized=lambda *_: True)
        self.addAsyncCleanup(self.stop)

    async def stop(self):
        state = getattr(self.adapter, "_aira_agents", None)
        if state and state.worker:
            state.worker.cancel()
            await asyncio.gather(state.worker, return_exceptions=True)

    def post(self, url, **options):
        route = url.split("/")[-1]
        self.assertFalse(options["allow_redirects"])
        if route == "resolve-lid" and options["json"] == {}:
            return Response(self.answers.get(route, OSError()))
        if route not in ("send", "resolve-lid"):
            self.assertTrue(url.startswith("http://127.0.0.1:9981/v1/aira/agents/"))
            self.assertEqual(options["headers"], {"Authorization": "Bearer " + KEY})
        self.calls.append((route, options["json"]))
        answer = self.answers[route]
        return Response(answer() if callable(answer) else answer)

    def bodies(self, route):
        return [body for key, body in self.calls if key == route]

    async def before(self, *batch):
        return await agents.before_hermes(self.adapter, list(batch))

    async def test_empty_batch_starts_one_worker(self):
        self.assertEqual(await self.before(), [])
        await self.before()
        for _ in range(5):
            await asyncio.sleep(0)
        self.assertEqual(len(self.bodies("poll")), 1)

    async def test_offline_filter(self):
        for text in ("send me", "yes baby", "no abcd", "link X1Z", "send K7 extra", "/device", "/help /dev", "x/dev", "/dev/path"):
            self.assertFalse(agents.maybe_agent(message(text)))
        for text in ("x /dev", "try /DEV!", "explain\n/dev forget 1"):
            self.assertFalse(agents.maybe_agent(message(text)))
        for text in ("send K7", "cancel F1", "yes ab2d", "link 7K4P", "no 1234", " /dev show", "/DEV!", "/dev\n"):
            self.assertTrue(agents.maybe_agent(message(text)))
            self.assertFalse(agents.maybe_agent(message(text, chat="fixture-other@lid")))
        for text in ("`yes ab2d`", "```link 7K4P```", "*no 1234*", "_yes ab2d_", "~yes ab2d~", "yes `ab2d`"):
            self.assertTrue(agents.maybe_agent(message(text)), text)
            self.assertFalse(agents.maybe_agent(message(text, chat=GROUP)), text)
        for text in ("`yes baby`", "`yes ab2d` is what I sent", "*link*"):
            self.assertFalse(agents.maybe_agent(message(text)), text)
        self.assertFalse(agents.maybe_agent(message("yes ab2d", chat=GROUP)))
        m = message("fixture", "fixture-quote")
        self.assertFalse(agents.maybe_agent(dict(m, quotedParticipant="fixture-other@lid")))
        self.assertTrue(agents.maybe_agent(dict(m, quotedParticipant=BOT)))
        self.assertFalse(agents.maybe_agent(message("link 7K4P"), {DM: {"on": False}}))
        self.assertTrue(agents.maybe_agent(m, {DM: {"on": False}}))
        self.marks.unlink()
        self.assertFalse(agents.maybe_agent(m))
        self.marks.write_text("{")
        self.assertTrue(agents.maybe_agent(m))
        self.assertFalse(agents.maybe_agent(message("fixture")))

    async def test_access_requests(self):
        chat = "fixture-asks@lid"
        self.answers["poll"]["requests"] = [chat]
        await agents.poll_once(self.adapter)
        self.assertNotIn(chat, self.marks.read_text())
        ask = message("/dev", chat=chat)
        self.assertEqual(await self.before(ask), [])
        self.assertEqual([body["text"] for body in self.bodies("ingress")], ["/dev"])
        self.assertNotIn("approvalOnly", self.bodies("ingress")[0])
        # Everything else, and any quote, stays ordinary chat without a lookup.
        others = [message(text, chat=chat) for text in ("send K7", "what is /dev", "hello")]
        others += [message("/dev", "fixture-quote", chat=chat), message("hi", "fixture-quote", chat=chat)]
        self.assertEqual(await self.before(*others), others)
        self.assertEqual(len(self.bodies("ingress")), 1)
        self.assertEqual(self.bodies("quote"), [])
        code = message("link 7K4P", chat=chat)
        self.assertEqual(await self.before(code), [])
        self.assertEqual(await self.judged(), [code])
        # A core that refuses the request must not cost the person their message.
        self.answers["ingress"] = {"accepted": False}
        self.assertEqual(await self.before(ask), [ask])
        self.assertEqual(self.bodies("send"), [])
        # An older core sends no list.
        del self.answers["poll"]["requests"]
        await agents.poll_once(self.adapter)
        count = len(self.bodies("ingress"))
        self.assertEqual(await self.before(ask), [ask])
        self.assertEqual(len(self.bodies("ingress")), count)

    async def offer(self, chat, **row):
        self.answers["poll"].update(requests=[chat], chats=MARKS + ([dict(MARKS[0], id=chat, **row)] if row else []))
        await agents.poll_once(self.adapter)

    async def test_access_request_survives_an_unreachable_core(self):
        chat = "fixture-asks@lid"
        await self.offer(chat)
        self.answers["ingress"] = OSError()
        ask = message("/dev", chat=chat)
        clock = SimpleNamespace(monotonic=lambda: self.now, time=agents.time.time)
        self.now = 100.0
        with patch.object(agents, "time", clock):
            self.assertEqual(await self.before(ask), [])
            self.assertEqual(len(self.bodies("ingress")), 1)
            self.now += 4.99
            await asyncio.sleep(1.1)
            self.assertEqual(await self.before(), [])
            self.assertGreater(len(self.bodies("ingress")), 1)
            self.now += 1
            await asyncio.sleep(1.1)
            self.assertEqual(await self.before(), [ask])
        self.assertEqual(self.bodies("send"), [])

    async def test_access_request_does_not_wait_for_an_older_quote(self):
        chat = "fixture-asks@lid"
        await self.offer(chat, on=False)
        self.answers["quote"] = OSError()
        batch = message("hi", "fixture-quote", chat=chat), message("/dev", chat=chat, mid="fixture-ask")
        self.assertEqual(await self.before(*batch), [])
        self.assertEqual([body["mid"] for body in self.bodies("ingress")], ["fixture-ask"])

    async def test_access_request_is_not_held_by_a_slow_outage_line(self):
        chat = "fixture-asks@lid"
        await self.offer(chat, on=False)
        self.answers["quote"] = self.answers["ingress"] = OSError()
        stuck = asyncio.Event()

        async def drop(*_):
            await stuck.wait()

        clock = SimpleNamespace(monotonic=lambda: self.now, time=agents.time.time)
        self.now = 100.0
        with patch.object(agents, "time", clock), patch.object(agents, "_drop", drop):
            self.assertEqual(await self.before(message("hi", "fixture-quote", chat=chat)), [])
            self.now += 31
            await asyncio.sleep(1.1)
            ask = message("/dev", chat=chat, mid="fixture-ask")
            self.assertEqual(await self.before(ask), [])
            self.now += 5
            await asyncio.sleep(1.1)
            self.assertEqual(await self.before(), [ask])
            stuck.set()

    async def test_access_answer_reaches_a_new_chat(self):
        chat = "fixture-asks@lid"
        self.answers["claim"] = {"id": DELIVERY, "chat": chat, "text": "fixture answer", "goodForMs": 5000}
        self.answers["poll"]["deliveries"] = [{"id": DELIVERY}]
        await self.offer(chat, on=False)
        self.assertEqual([body["chatId"] for body in self.bodies("send")], [chat])
        self.assertEqual(self.bodies("ack")[-1]["outcome"], "confirmed")

    async def test_malformed_chat_costs_nothing(self):
        await self.offer("fixture-asks@lid")
        good, bad = message("hello"), dict(message("hello"), chatId=[])
        self.assertEqual(await self.before(good, bad), [good, bad])
        self.assertEqual(await self.before(), [])

    async def enable_approval(self):
        self.answers["poll"]["chats"] = [dict(row, approval=True) for row in MARKS]
        await agents.poll_once(self.adapter)

    async def test_approval_scope_and_priority(self):
        short = message("  " + "x" * 92 + "  ")
        self.assertEqual(await self.before(short), [short])
        await self.enable_approval()
        self.assertFalse(agents.maybe_agent(short))
        forwarded = message("fixture")
        forwarded["airaPhotoOrigin"].update(forwarded=True, provenance="forwarded")
        self.adapter._is_sender_authorized = lambda sender, *_: sender != "denied@lid"
        ordinary = [message(" "), message("x" * 97), message(" " * 1000 + "yes"), message("fixture", chat=GROUP), forwarded,
                    dict(message("fixture"), senderId="denied@lid"),
                    dict(message("fixture", "third"), quotedParticipant="peer@lid")]
        commands = [dict(message(text), approvalOnly=True)
                    for text in ("/dev", "send K7", "cancel K7", "yes ab2d", "link 7K4P")]
        self.assertEqual(await self.before(*ordinary, short, *commands, message("fixture", "card")), ordinary)
        await self.retry()
        events = self.bodies("ingress")
        queued = [m["body"] for m in commands if not agents._login(m)]
        codes = [m["body"] for m in commands if agents._login(m)]
        # Codes have a queue of their own, so only the order within each queue is fixed.
        rest = [e for e in events if e["text"] not in codes]
        self.assertEqual([e["text"] for e in rest], [short["body"], *queued, "fixture"])
        self.assertEqual([e["text"] for e in events if e["text"] in codes], codes)
        self.assertIs(rest[0]["approvalOnly"], True)
        self.assertEqual(sum("approvalOnly" in e for e in events), 1)
        self.assertEqual(rest[-1]["quotedMid"], "card")

    async def test_approval_requires_enabled_chat_and_boolean_flag(self):
        reply = message("fixture")
        for enabled, flag in ((False, True), (True, False), (True, 1)):
            self.answers["poll"]["chats"] = [dict(MARKS[0], on=enabled, approval=flag)]
            await agents.poll_once(self.adapter)
            self.assertEqual(await self.before(reply), [reply])
        self.assertFalse(self.bodies("ingress"))

    async def test_only_explicit_ordinary_releases_approval(self):
        await self.enable_approval()
        reply = message("fixture")
        for answer in ({"accepted": True, "ordinary": True}, {"accepted": False},
                       {"accepted": False, "ordinary": 1}):
            self.answers["ingress"] = answer
            self.assertEqual(await self.before(reply), [])
        self.answers["ingress"] = {"accepted": False, "ordinary": True}
        self.assertEqual(await self.before(reply, message()), [reply])
        self.assertEqual(len(self.bodies("send")), 3)

    async def test_approval_retry_keeps_mode_and_order_after_poll_change(self):
        await self.enable_approval()
        self.answers["ingress"] = TimeoutError()
        first, second = message("fixture"), message("other", mid="next")
        self.assertEqual(await self.before(first, second), [])
        self.answers["poll"]["chats"] = MARKS
        await agents.poll_once(self.adapter)
        answers = iter([{"accepted": True}, {"accepted": False, "ordinary": True}])
        self.answers["ingress"] = lambda: next(answers)
        await self.retry()
        self.assertEqual(await self.before(), [second])
        self.assertEqual(await self.before(), [])
        events = self.bodies("ingress")
        self.assertEqual([e["mid"] for e in events], ["fixture-mid", "fixture-mid", "next"])
        self.assertTrue(all(e["approvalOnly"] is True for e in events))

    async def test_raw_checks_and_trouble(self):
        forwarded = message("send K7")
        forwarded["airaPhotoOrigin"].update(forwarded=True, provenance="forwarded")
        voice = dict(message("send K7"), nativeType="audioMessage")
        echo = dict(message(), fromOwner=True)
        bad = dict(message(), isGroup=True)
        refused = dict(message(), senderId="fixture-denied@lid")
        self.adapter._is_sender_authorized = lambda sender, *_: sender != refused["senderId"]
        batch = [forwarded, voice, echo, bad, refused]
        self.assertEqual(await self.before(*batch), batch)
        self.assertFalse(self.bodies("ingress"))
        for m in batch:
            m.update(quotedMessageId="fixture-card", hasQuotedMessage=True)
            m["airaPhotoOrigin"]["quoted"] = True
        self.assertEqual(await self.before(*batch), [])
        self.assertEqual([e["provenance"] for e in self.bodies("ingress")], ["forwarded", "unknown"])

    async def test_dev_questions_pass_through_without_an_agent_action(self):
        direct = message("hi what does /dev status-only mean")
        group = message("@fixture-bot what does /DEV status-only 1", chat=GROUP, mid="question")
        group["mentionedIds"] = [BOT]
        self.assertEqual(await self.before(direct, group), [direct, group])
        self.assertFalse(self.bodies("ingress"))

    async def test_keep_an_ambiguous_addressed_command_out_of_chat_without_executing_it(self):
        def addressed(text, mid):
            return dict(message(text, chat=GROUP, mid=mid), mentionedIds=[BOT, "peer@lid"])
        mixed = [addressed("@fixture-bot" + sep + "/dev show @peer", f"mixed-{i}")
                 for i, sep in enumerate((" ", ",", ":", "-", ", "))]
        mixed.append(dict(message("/dev show @peer", chat=GROUP, mid="bare"), mentionedIds=["peer@lid"]))
        question = addressed("@fixture-bot explain /dev share 1 to A @peer", "question")
        self.assertTrue(all(agents.maybe_agent(m) for m in mixed))
        self.assertEqual(await self.before(*mixed, question), [question])
        self.assertFalse(self.bodies("ingress"))

    async def test_native_group_and_sender_time(self):
        m = message("@fixture-bot /dev", chat=GROUP)
        m["mentionedIds"] = [BOT]
        self.assertEqual(await self.before(m), [])
        self.assertEqual(self.bodies("ingress"), [{"chat": GROUP, "sender": m["senderId"], "kind": "group",
                                                  "mid": m["messageId"], "eventAtMs": 123456000,
                                                  "provenance": "authored", "mentionsBot": True, "text": "/dev"}])

    async def test_two_identical_cards_route_by_id_and_hash_codepoints(self):
        preview = "🟩" * 499 + "éx"
        cards = [dict(message("fixture answer", q, mid=q + "-reply"), quotedText=preview)
                 for q in ("fixture-one", "fixture-two")]
        self.assertEqual(await self.before(*cards), [])
        self.assertEqual([e["quotedMid"] for e in self.bodies("ingress")], ["fixture-one", "fixture-two"])
        digest = hmac.new(KEY.encode(), preview[:-1].encode(), hashlib.sha256).hexdigest()
        self.assertEqual([q["quotedHash"] for q in self.bodies("quote")], [digest, digest])

    async def test_other_and_lost(self):
        m = message("send K7", "fixture-card")
        self.answers["quote"] = {"is": "other"}
        batch = [message("fixture before"), m, message("fixture after")]
        self.assertEqual(await self.before(*batch), batch)
        self.answers["quote"] = {"is": "lost"}
        self.assertEqual(await self.before(m), [])
        self.assertEqual(self.bodies("ingress")[0]["text"], "")

    async def test_sign_in_code_grammar_matches_the_core(self):
        # JavaScript's white space, which the core trims and splits on.
        spaces = "\t\n\x0b\x0c\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
        spaces += "".join(map(chr, range(0x2000, 0x200b)))
        for space in spaces:
            for text in (f"link{space}7K4P", f"{space}YES ab2d{space}", f"*{space}no{space}`1234`{space}*"):
                self.assertTrue(agents.maybe_agent(message(text)), ascii(text))
        for space in "\x1c\x1d\x1e\x1f\x85\u180e\u200b":  # White space to Python or to nobody, not to the core.
            for text in (f"link{space}7K4P", f"{space}link 7K4P", f"link 7K4P{space}"):
                self.assertFalse(agents.maybe_agent(message(text)), ascii(text))
        for text in ("l\u0131nk 7K4P", "link 7K4\u212a", "ye\u017f ab2d", "link \uff17K4P", "link 7K4P."):
            self.assertFalse(agents.maybe_agent(message(text)), ascii(text))

    async def judged(self):
        """What the code queue released, once a poll after its arrival has judged it."""
        await self.retry()
        return await self.before()

    async def test_sign_in_code_is_never_released_whatever_it_quotes(self):
        self.answers["quote"] = {"is": "other"}
        codes = [message(text, "fixture-card", mid=f"code-{i}")
                 for i, text in enumerate(("link 7K4P", "*yes\xa0ab2d*", "\ufeffno 1234\u3000"))]
        reply = message("sounds good", "fixture-card", mid="reply")
        self.assertEqual(await self.before(*codes, reply), [reply])
        self.assertEqual(await self.judged(), [])
        self.assertEqual([e["text"] for e in self.bodies("ingress")], [m["body"] for m in codes])
        self.assertTrue(all("quotedMid" not in e for e in self.bodies("ingress")))
        self.assertEqual(len(self.bodies("quote")), 1)

    async def test_a_code_above_the_ingress_limit_is_never_queued(self):
        def padded(units, mid):
            return message("link 7K4P" + " " * (units - 9), mid=mid)
        with self.assertLogs(agents._LOG, "WARNING") as logs:
            self.assertEqual(await self.before(padded(16385, "long"), padded(16384, "limit")), [])
            queued = [item.message["messageId"] for queue in self.adapter._aira_agents.pending.values() for item in queue]
            self.assertEqual(queued, ["limit"])
        self.assertEqual(len(logs.output), 1)
        self.assertEqual(await self.judged(), [])
        self.assertEqual([e["mid"] for e in self.bodies("ingress")], ["limit"])

    async def test_unproven_sign_in_code_is_dropped(self):
        forwarded = message("link 7K4P")
        forwarded["airaPhotoOrigin"].update(forwarded=True, provenance="forwarded")
        echo = dict(message("yes ab2d"), fromOwner=True)
        refused = dict(message("no 1234"), senderId="fixture-denied@lid")
        self.adapter._is_sender_authorized = lambda sender, *_: sender != refused["senderId"]
        batch = [forwarded, echo, refused]
        self.assertEqual(await self.before(*batch), [])
        self.assertEqual(await self.judged(), [])
        for m in batch:
            m.update(quotedMessageId="fixture-card", hasQuotedMessage=True)
            m["airaPhotoOrigin"]["quoted"] = True
        self.assertEqual(await self.before(*batch), [])
        self.assertEqual(await self.judged(), [])
        self.assertEqual(self.bodies("ingress"), [])

    async def test_refused_code_never_holds_an_ordinary_reply(self):
        self.answers["quote"] = {"is": "other"}
        for name, refusal in (("failed", OSError()), ("refused", {"accepted": False})):
            code = message("link 7K4P", "fixture-card", mid=name)
            reply = message("sounds good", "fixture-card", mid=name + "-reply")
            tried = asyncio.Event()

            def refuse():
                # A retry of the first round's code must not stand in for this round's own attempt.
                if self.bodies("ingress")[-1]["mid"] == name:
                    tried.set()
                return refusal

            self.answers["ingress"] = refuse
            self.assertEqual(await self.before(code), [])
            await asyncio.wait_for(tried.wait(), 2)
            self.assertEqual(await self.before(reply), [reply])

    async def test_a_poll_answered_before_the_deadline_decides(self):
        clock = SimpleNamespace(monotonic=lambda: self.now, time=agents.time.time)
        for answered, released in ((129.99, True), (130.0, False)):
            with self.subTest(answered=answered), patch.object(agents, "time", clock):
                self.now = 100.0
                self.answers["poll"] = OSError()
                # Two codes: the one behind the queue's head is judged in time too.
                codes = [message("link 7K4P", mid="first"), message("no 1234", mid="second")]
                self.assertEqual(await self.before(*codes), [])
                await asyncio.sleep(0.01)
                self.now = answered
                self.answers["poll"] = {"chats": [], "members": [], "deliveries": []}
                await agents.poll_once(self.adapter)
                self.now = 130.0
                self.assertEqual(await self.judged(), codes if released else [])
        self.assertEqual(self.bodies("ingress"), [])

    async def late_verdict(self, chats, *batch):
        """Holds ``batch`` until a poll answers at 129.99 s; its queue then wakes at 130 s."""
        clock = SimpleNamespace(monotonic=lambda: self.now, time=agents.time.time)
        self.enterContext(patch.object(agents, "time", clock))
        self.now = 100.0
        self.answers["poll"] = OSError()
        self.assertEqual(await self.before(*batch), [])
        await asyncio.sleep(0.01)
        self.now = 129.99
        self.answers["poll"] = {"chats": chats, "members": [], "deliveries": []}
        await agents.poll_once(self.adapter)
        self.now = 130.0

    async def test_a_timely_verdict_gets_its_attempt_after_the_deadline(self):
        await self.late_verdict(MARKS, message("link 7K4P"))
        self.assertEqual(await self.judged(), [])
        self.assertEqual([e["text"] for e in self.bodies("ingress")], ["link 7K4P"])
        self.assertEqual(self.bodies("send"), [])

    async def test_a_timely_off_verdict_still_looks_up_the_quote(self):
        self.answers["quote"] = {"is": "other"}
        reply = message("yes 10am", "fixture-card")
        await self.late_verdict([dict(MARKS[0], on=False)], reply)
        self.assertEqual(await self.judged(), [reply])
        self.assertEqual(len(self.bodies("quote")), 1)
        self.assertEqual(self.bodies("send"), [])

    async def test_a_timely_verdict_reaches_a_code_behind_a_failing_one(self):
        self.answers["ingress"] = lambda: (OSError() if self.bodies("ingress")[-1]["mid"] == "first"
                                           else {"accepted": True})
        await self.late_verdict(MARKS, message("link 7K4P", mid="first"), message("no 1234", mid="second"))
        await asyncio.sleep(0.1)
        self.assertEqual({e["mid"] for e in self.bodies("ingress")}, {"first"})
        self.now = 135.0  # the stated limit: the first is dropped, and the second still gets its attempt
        self.assertEqual(await self.judged(), [])
        self.assertEqual(self.bodies("ingress")[-1]["mid"], "second")
        self.assertEqual(len(self.bodies("send")), 1)

    async def test_a_slow_outage_notice_never_holds_the_next_code(self):
        bridge, sending = agents._bridge, asyncio.Event()

        async def slow(adapter, route, body=None):
            if route == "send":
                sending.set()
                await asyncio.sleep(30)
            return await bridge(adapter, route, body)

        # Agents are off: core refuses the reply to the old card, and the second message is ordinary chat.
        self.answers["poll"]["chats"] = [dict(MARKS[0], on=False)]
        self.answers["ingress"] = {"accepted": False}
        reply = message("yes 10am", mid="ordinary")
        with patch.object(agents, "_bridge", slow):
            self.assertEqual(await self.before(message("no 1234", "fixture-card"), reply), [])
            await asyncio.wait_for(sending.wait(), 2)
            self.assertEqual(await self.judged(), [reply])
            await self.stop()
        self.assertEqual(self.adapter._aira_agents.notices, set())

    async def ending(self, stop):
        """Runs ``stop`` while one notice is being sent and a queue makes another as it is cancelled."""
        drop, notice, taking, sent = agents._drop, agents._notice, asyncio.Event(), []

        async def take(adapter, item):
            if item.message["messageId"] == "first":
                await drop(adapter, MARKS[0], item.message)
                return True
            taking.set()
            try:
                await asyncio.sleep(30)
            except asyncio.CancelledError:  # core's refusal arrived in the same turn as the shutdown
                await drop(adapter, MARKS[0], item.message)
            return True

        def counted(adapter, chat, text):
            sent.append(chat)
            return notice(adapter, chat, text)

        async def slow(adapter, route, body=None):
            await asyncio.sleep(30)

        with patch.object(agents, "_take", take), patch.object(agents, "_notice", counted), \
                patch.object(agents, "_bridge", slow):
            before = asyncio.all_tasks()
            await self.before(message("link 7K4P", mid="first"), message("no 1234", mid="second"))
            await asyncio.wait_for(taking.wait(), 2)
            await stop(self.adapter._aira_agents.worker)
            self.assertEqual(asyncio.all_tasks() - before, set())
        self.assertEqual(len(sent), 2)
        self.assertEqual(self.adapter._aira_agents.notices, set())

    async def test_shutdown_also_ends_a_notice_made_while_it_stops(self):
        await self.ending(lambda worker: self.stop())

    async def test_a_cancel_during_the_cleanup_leaves_no_notice(self):
        async def stop(worker):
            # The loop ends by itself first, and the cancel then meets the cleanup at every possible step.
            self.adapter._shutting_down = True
            self.adapter._aira_agents.wake.set()
            for _ in range(self.turns):
                await asyncio.sleep(0)
            worker.cancel()
            await asyncio.gather(worker, return_exceptions=True)

        for self.turns in range(12):
            with self.subTest(turns=self.turns):
                self.adapter._shutting_down, self.adapter._aira_agents = False, None
                await self.ending(stop)

    async def test_a_cancelled_worker_leaves_no_queue_without_a_consumer(self):
        self.answers["ingress"] = OSError()
        await self.before(message("link 7K4P", mid="abandoned"), message(mid="abandoned-command"))
        await self.stop()
        self.answers["ingress"] = {"accepted": True}
        self.assertEqual(await self.before(message("no 1234", mid="code"), message(mid="command")), [])
        await self.retry()
        self.assertLessEqual({"code", "command"}, {e["mid"] for e in self.bodies("ingress")})
        self.assertEqual(self.adapter._aira_agents.pending, {})

    async def test_code_never_delays_the_batch_that_brings_it(self):
        post = agents._post

        async def slow(adapter, route, body):
            if route in ("poll", "ingress"):
                await asyncio.sleep(60)
            return await post(adapter, route, body)

        batch = message("link 7K4P"), message("hello", mid="other"), message("hi", chat=GROUP, mid="group")
        with patch.object(agents, "_post", slow):
            start = time.monotonic()
            self.assertEqual(await self.before(*batch), list(batch[1:]))
            self.assertLess(time.monotonic() - start, 0.5)

    async def test_code_wakes_the_poll(self):
        await self.before()
        await asyncio.sleep(0.1)
        start = time.monotonic()
        await self.before(message("link 7K4P"))
        await self.retry()
        self.assertLess(time.monotonic() - start, 0.5)
        self.assertEqual(len(self.bodies("ingress")), 1)

    async def test_code_sent_after_an_approval_but_before_the_next_poll(self):
        self.answers["poll"]["chats"] = []
        await agents.poll_once(self.adapter)
        self.answers["poll"]["chats"] = MARKS
        self.assertEqual(await self.before(message("link 7K4P")), [])
        self.assertEqual(await self.judged(), [])
        self.assertEqual([e["text"] for e in self.bodies("ingress")], ["link 7K4P"])

    async def test_a_poll_that_started_before_the_code_does_not_judge_it(self):
        post, gate, started = agents._post, asyncio.Event(), asyncio.Event()
        answers = [[], MARKS]

        async def gated(adapter, route, body):
            if route != "poll":
                return await post(adapter, route, body)
            chats = answers.pop(0) if answers else MARKS
            if not chats:
                started.set()
                await gate.wait()
            return dict(self.answers["poll"], chats=chats)

        with patch.object(agents, "_post", gated):
            await self.before()
            await started.wait()
            self.assertEqual(await self.before(message("link 7K4P")), [])
            gate.set()
            self.assertEqual(await self.judged(), [])
        self.assertEqual(len(self.bodies("ingress")), 1)

    async def test_code_without_an_answered_poll_is_held_then_dropped(self):
        self.marks.unlink()
        self.answers["poll"] = OSError()
        code, other = message("link 7K4P"), message("hello", mid="other")
        self.assertEqual(await self.before(code, other), [other])
        self.adapter._aira_agents.pending[DM, "code"][0].deadline = 0
        self.assertEqual(await self.judged(), [])
        self.assertEqual(self.bodies("ingress"), [])

    async def test_code_in_a_chat_without_agents_is_ordinary_after_a_new_poll(self):
        self.answers["quote"] = {"is": "other"}
        batch = [message("link 7K4P"), message("link 7K4P", "fixture-card", mid="reply")]
        for chats in ([], [dict(MARKS[0], on=False)]):
            self.answers["poll"]["chats"] = chats
            await agents.poll_once(self.adapter)
            self.assertEqual(await self.before(*batch), [])
            self.assertEqual(await self.judged(), batch)
        # A reply to an agent card is still an agent event there.
        self.answers["quote"] = {"is": "agent"}
        self.assertEqual(await self.before(batch[1]), [])
        self.assertEqual(await self.judged(), [])
        self.assertEqual([e["quotedMid"] for e in self.bodies("ingress")], ["fixture-card"])

    async def test_code_over_the_ingress_limit_is_dropped_at_once(self):
        self.answers["poll"] = OSError()
        for text in ("link 7K4P" + " " * 16376, "link 7K4P" + "*" * 40000):
            self.assertEqual(await self.before(message(text)), [])
            await asyncio.wait_for(self.retry(), 0.5)
        self.assertEqual(self.bodies("ingress") + self.bodies("quote"), [])

    async def test_reply_to_a_notice_is_ordinary_without_its_quote(self):
        self.answers["quote"] = {"is": "agent", "ordinary": True}
        for chat, text in ((DM, "fixture chat"), (GROUP, "@fixture-bot yes please"), (DM, "yes baby")):
            reply = dict(message(text, "fixture-list", chat=chat), quotedText="Private session",
                         mentionedIds=[BOT])
            self.assertEqual(await self.before(reply), [reply], text)
            self.assertEqual((reply["quotedText"], reply["quotedMessageId"]), ("", "fixture-list"))
        self.assertFalse(self.bodies("ingress"))
        # Each row is a reply to a notice that must reach core: chat, text, whether the bridge proves the mention.
        rows = [(DM, "/dev"), (DM, "yes ab2d"), (DM, "send K7"), (DM, "yes\u00a0ab2d"), (DM, "\ufeff*yes* `ab2d`"),
                (DM, "send\u00a0K7"), (DM, "cancel\u2003K7"), (DM, "\ufeff/dev data"), (DM, "/dev\u3000data"),
                (GROUP, "yes ab2d"), (GROUP, "@123 yes\u2003ab2d"), (GROUP, "@fixture-bot,yes 7K4P"),
                (GROUP, "@fixture-bot:yes 7K4P"), (GROUP, "@fixture-bot- *link* 7K4P"), (GROUP, "yes 7K4P @123,"),
                (GROUP, "*@fixture-bot*,no 7K4P"), (GROUP, "@fixture-bot.\u00a0yes\u00a07K4P"),
                (GROUP, "\ufeff@fixture-bot send\u00a0K7")]
        for proven in (True, False):
            private = [dict(message(text, "fixture-list", mid=f"private-{proven}-{i}", chat=chat),
                            mentionedIds=[BOT] if proven else []) for i, (chat, text) in enumerate(rows)]
            for m in private:
                self.assertEqual(await self.before(m), [], ascii(m["body"]))
                self.assertEqual(await self.judged(), [], ascii(m["body"]))
        events = {e["mid"]: e for e in self.bodies("ingress")}
        for i, (chat, text) in enumerate(rows):
            event = events[f"private-True-{i}"]
            self.assertEqual(event["kind"], "group" if chat == GROUP else "dm", ascii(text))
            if chat == DM:
                # A sign-in code goes without the quote; a command keeps it, so that core can refuse it.
                code = agents._login(message(text))
                self.assertEqual((event["text"], event["provenance"], event.get("quotedMid")),
                                 (text, "authored", None if code else "fixture-list"), ascii(text))
        self.answers["quote"] = {"is": "agent", "ordinary": 1}
        self.assertEqual(await self.before(message("fixture chat", "fixture-list")), [])

    def test_private_text_as_the_core_judges_it(self):
        # tests/unit/agents-adapter-grammar.test.ts runs the same rows through the core's isPrivateText.
        rows = json.loads((Path(__file__).parent / "agent-text-examples.json").read_text("utf-8"))["private"]
        for row in rows:
            m = message(row["text"], "fixture-list", chat=GROUP)
            self.assertEqual(agents._private(m), row["private"], ascii(row["text"]))

    async def test_command_white_space_matches_the_core(self):
        spaces = "\t\n\x0b\x0c\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
        spaces += "".join(map(chr, range(0x2000, 0x200b)))
        for space in spaces:
            for text in (f"send{space}K7", f"{space}cancel{space}a2{space}", f"{space}/dev", f"/dev{space}data"):
                self.assertTrue(agents.maybe_agent(message(text)), ascii(text))
        for space in "\x1c\x1d\x1e\x1f\x85\u180e\u200b":
            for text in (f"send{space}K7", f"{space}send K7", f"{space}/dev", f"/dev{space}data"):
                self.assertFalse(agents.maybe_agent(message(text)), ascii(text))

    async def retry(self):
        await asyncio.wait_for(asyncio.gather(*self.adapter._aira_agents.drains), 2)

    async def test_reply_before_ack_and_order(self):
        self.answers["quote"] = {"is": "unsettled"}
        ordinary = message("fixture ordinary")
        m = message("fixture reply", "fixture-card")
        self.assertEqual(await self.before(m, message(mid="fixture-next"), ordinary), [ordinary])
        self.assertFalse(self.bodies("ingress"))
        self.answers["quote"] = {"is": "agent"}
        await self.retry()
        self.assertEqual([e["mid"] for e in self.bodies("ingress")], ["fixture-mid", "fixture-next"])

    async def test_outage_drops_and_releases_only_other(self):
        self.answers["quote"] = TimeoutError()
        m = message("fixture reply", "fixture-card")
        self.assertEqual(await self.before(m), [])
        self.adapter._aira_agents.pending[DM, False][0].deadline = 0
        await self.retry()
        self.assertEqual(self.bodies("send"), [{"chatId": DM, "message": "fixture outage"}])
        self.answers["ingress"] = {"accepted": False}
        self.assertEqual(await self.before(message()), [])
        self.assertEqual(len(self.bodies("send")), 2)
        await self.before(m)
        self.answers["quote"] = {"is": "other"}
        await self.retry()
        self.assertEqual(await self.before(), [m])

    def due(self):
        self.answers["poll"]["deliveries"] = [{"id": DELIVERY}]

    async def test_expired_claim_and_marks_before_claim(self):
        self.marks.unlink()
        self.due()
        card = self.answers["claim"]
        def delayed():
            self.assertEqual(json.loads(self.marks.read_text()), MARKS)
            clock.monotonic.return_value = 6
            return card
        self.answers["claim"] = delayed
        with patch.object(agents, "time") as clock:
            clock.time.return_value = clock.monotonic.return_value = 0
            await agents.poll_once(self.adapter)
        self.assertFalse(self.bodies("send"))
        self.assertEqual(self.bodies("ack")[0]["outcome"], "failed")

    async def test_unknown_and_late_ack_never_resend(self):
        self.due()
        self.answers["send"] = TimeoutError()
        self.answers["ack"] = {"accepted": False}
        await agents.poll_once(self.adapter)
        del self.adapter._aira_agents
        self.answers["ack"] = {"accepted": True}
        await agents.poll_once(self.adapter)
        self.assertEqual(len(self.bodies("send")), 1)
        self.assertEqual([a["outcome"] for a in self.bodies("ack")], ["unknown", "unknown"])

    async def test_ack_crash_preserves_receipts(self):
        self.due()
        self.answers["claim"].update(mentions=[BOT], replyTo="fixture-source")
        self.answers["ack"] = Crash()
        with self.assertRaises(Crash):
            await agents.poll_once(self.adapter)
        self.assertNotIn("fixture card", self.adapter._aira_agents.journal.read_text())
        del self.adapter._aira_agents
        self.answers["ack"] = {"accepted": True}
        await agents.poll_once(self.adapter)
        self.assertEqual(self.bodies("send"), [{"chatId": DM, "message": "fixture card",
                                                "mentions": [BOT], "replyTo": "fixture-source"}])
        self.assertEqual(self.bodies("ack")[-1]["nativeIds"], ["fixture-native"])

    async def test_document_crash_and_startup_cleanup(self):
        self.due()
        self.answers["claim"]["file"] = {"name": "fixture.txt", "mime": "text/plain", "base64": "eA=="}
        self.adapter.send_document = AsyncMock(side_effect=Crash())
        with self.assertRaises(Crash):
            await agents.poll_once(self.adapter)
        tmp = self.home / "aira-agents-tmp"
        self.assertEqual(list(tmp.iterdir()), [])
        self.assertEqual(tmp.stat().st_mode & 0o777, 0o700)
        (tmp / "fixture-orphan").write_bytes(b"x")
        del self.adapter._aira_agents
        await agents.poll_once(self.adapter)
        self.assertEqual(list(tmp.iterdir()), [])
        self.adapter.send_document.assert_awaited_once()
        self.assertEqual(self.bodies("ack")[0]["outcome"], "unknown")

    async def test_group_claim_requires_membership_evidence(self):
        self.answers["poll"].update(members=[GROUP], deliveries=[{"id": DELIVERY, "group": GROUP}])
        self.answers["claim"]["chat"] = GROUP
        self.answers["members"] = {"accepted": True}
        self.answers["resolve-lid"] = {"id": "fixture-alt@s.whatsapp.net"}
        group = {"id": GROUP, "name": "fixture group", "isGroup": True, "participants": []}
        self.get = lambda *args, **kwargs: Response(group)
        await agents.poll_once(self.adapter)
        self.assertFalse(self.bodies("claim"))
        self.assertEqual(self.bodies("members")[-1]["members"], [])
        self.get = lambda *args, **kwargs: Response(OSError())
        await agents.poll_once(self.adapter)
        self.assertEqual(self.bodies("members")[-1]["members"], [])
        self.assertEqual(len(self.bodies("members")), 2)
        self.assertFalse(self.bodies("claim"))
        self.get = lambda *args, **kwargs: Response(group)
        group["participants"] = [{"id": DM}]
        await agents.poll_once(self.adapter)
        self.assertEqual(self.bodies("members")[-1]["members"], [{"id": DM, "alt": "fixture-alt@s.whatsapp.net"}])
        self.assertEqual(self.bodies("send")[0]["chatId"], GROUP)

    async def test_pinned_bridge_membership_with_no_optional_routes(self):
        self.answers["poll"].update(members=[GROUP], deliveries=[{"id": DELIVERY, "group": GROUP}])
        self.answers["claim"]["chat"] = GROUP
        self.answers["members"] = {"accepted": True}
        group = {"name": "fixture group", "isGroup": True, "participants": [DM, BOT]}
        self.get = lambda url, **kwargs: Response(group if "/chat/" in url else OSError())
        await agents.poll_once(self.adapter)
        self.assertEqual(self.bodies("members")[-1]["members"], [{"id": DM}, {"id": BOT}])
        self.assertEqual(self.bodies("send")[-1]["chatId"], GROUP)
        self.assertFalse(self.bodies("poll")[-1]["capabilities"]["resolveLid"])
        self.assertFalse(self.bodies("poll")[-1]["capabilities"]["groups"])

    async def test_file_card_precedes_document_and_both_ids_are_acknowledged(self):
        self.due()
        self.answers["claim"]["file"] = {"name": "fixture.txt", "mime": "text/plain", "base64": "eA=="}
        async def document(chat, path, file_name):
            self.assertEqual(self.bodies("send"), [{"chatId": DM, "message": "fixture card"}])
            self.assertEqual(Path(path).read_bytes(), b"x")
            return SimpleNamespace(success=True, message_id="fixture-file")
        self.adapter.send_document = document
        await agents.poll_once(self.adapter)
        self.assertEqual(self.bodies("ack")[0]["nativeIds"], ["fixture-native", "fixture-file"])
        self.assertEqual(list((self.home / "aira-agents-tmp").iterdir()), [])

    async def test_crash_at_each_journal_boundary(self):
        save = agents._save
        for boundary in range(1, 5):
            with self.subTest(boundary=boundary):
                self.calls.clear()
                self.due()
                writes = 0

                def interrupted(path, data):
                    nonlocal writes
                    writes += 1
                    if writes == boundary:
                        raise Crash()
                    save(path, data)

                with patch.object(agents, "_save", interrupted), self.assertRaises(Crash):
                    await agents.poll_once(self.adapter)
                del self.adapter._aira_agents
                if self.bodies("claim"):
                    self.answers["poll"]["deliveries"] = []
                await agents.poll_once(self.adapter)
                self.assertLessEqual(len(self.bodies("send")), 1)
                self.assertFalse(list((self.home / "aira-agents-tmp").iterdir()))
                if boundary == 3:
                    self.assertEqual(self.bodies("ack")[-1]["outcome"], "unknown")
