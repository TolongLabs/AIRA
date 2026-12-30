"""Seeded random runs of the standalone agents wrapper, on a virtual clock and in-process doubles.

Each run mixes arrivals, polls, quote lookups, ingress answers, route changes, time and a shutdown, then checks the
rules of docs/trd/agents.md#held-messages. CI runs a fixed set. For a longer local run:

    AIRA_FUZZ_SEEDS=0:20000 python3 -m unittest deploy.gateway.tests.test_standalone_agents_random

A failure prints the rule and the seed, and AIRA_FUZZ_SEEDS=<seed>:1 repeats it.
"""
import asyncio
import importlib
import json
import logging
import os
import random
import sys
import tempfile
import unittest
import uuid
from collections import Counter
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from deploy.gateway.tests import test_standalone_agents as base

# A marked chat with approvals, one that is never marked, one whose mark changes, and a group whose mark changes.
A, B, C, GROUP = base.DM, "fixture-b@lid", "fixture-c@lid", base.GROUP
TEXTS = {"dev": "/dev", "send": "send K7", "code": "link 7K4P", "answer": "yes", "chatter": "2 pm works",
         "plain": "fixture ordinary text", "quote": "fixture answer", "group_quote": "fixture answer",
         "group_plain": "fixture ordinary text"}
WEIGHTS = {"dev": 5, "send": 2, "code": 2, "answer": 2, "chatter": 1, "plain": 1, "quote": 4, "group_quote": 4,
           "group_plain": 1}
OPS = {"arrive": 8, "time": 6, "poll": 6, "quote": 2, "ingress": 2, "route": 2, "await_poll": 3, "blip": 2}
MARK_FILE = "aira-agents-chats.json"


class Virtual(asyncio.SelectorEventLoop):
    """Time jumps to the next timer instead of passing."""

    def __init__(self):
        super().__init__()
        self.now = 1000.0
        select = self._selector.select

        def skip(timeout=None):
            events = select(0)
            if not events:
                if timeout is None:
                    raise RuntimeError("nothing can wake the loop")
                self.now += timeout
            return events

        self._selector.select = skip

    def time(self):
        return self.now


class Answer:
    status = 200

    def __init__(self, delay, respond):
        self.delay, self.respond = delay, respond

    async def __aenter__(self):
        if self.delay:
            await asyncio.sleep(self.delay)
        return self

    async def __aexit__(self, *_):
        pass

    async def json(self):
        return self.respond()


class Run:
    """One seed: the doubles, what they saw, and the rules."""

    def __init__(self, wrapper, root, seed):
        self.wrapper, self.rng = wrapper, random.Random(seed)
        self.home = root / str(seed) / "profiles" / "fixture"
        self.home.mkdir(mode=0o700, parents=True)
        self.messages, self.hermes, self.broken, self.sessions = {}, [], [], []
        self.offered, self.definite, self.other, self.said_ordinary = {}, {}, set(), set()
        self.deliveries, self.sent_count, self.polls = {}, 0, 0
        self.trusted = self.stale = False
        self.route = base.ROUTE
        self.marker = {"schemaVersion": 1, "state": "active", "profile": "fixture", "parentRouteId": base.PARENT,
                       "routeId": self.route, "helperSha256": wrapper.helper_digest()}
        self.put("aira-transport.json", {
            "schemaVersion": 2, "profile": "fixture", "profileHome": str(self.home), "port": 9981,
            "token": base.TOKEN, "state": "active", "routeId": base.PARENT, "capabilities": ["text", "document"]})
        self.put(wrapper.MARKER, self.marker)
        if self.rng.random() < 0.6:  # as saved by an earlier process
            self.put(MARK_FILE, [self.row(A, True, approval=True), self.row(GROUP, True)])
        self.save_fails, self.stall, self.stopping = False, 0, None
        self.next_poll, self.next_quote, self.next_ingress = self.a_poll(), self.rng.choice(["agent", "other", "fail", "unsettled"]), "accept"
        self.adapter = SimpleNamespace(
            _profile_home=self.home, _http_session=SimpleNamespace(post=self.bridge_post), _bridge_port=9999,
            _running=True, _shutting_down=False, _is_sender_authorized=lambda *_: True, _poll_task=None,
            _pending_text_batches={}, _process_inbound=self.process_inbound)

    # Files and doubles.

    def put(self, name, value):
        path = self.home / name
        path.write_text(json.dumps(value))
        path.chmod(0o600)

    def row(self, chat, on, **more):
        return {"id": chat, "on": on, "outage": "fixture outage", **more}

    def on_disk(self):
        try:
            return {row["id"]: row for row in json.loads((self.home / MARK_FILE).read_text())}
        except FileNotFoundError:
            return {}

    def listed(self, chat):
        return self.stale or chat in self.on_disk()

    def save(self, path, data):
        if path.name == MARK_FILE and self.save_fails:
            raise OSError("fixture disk")
        path.write_text(json.dumps(data))
        if path.name == MARK_FILE and self.stall:
            loop, stall, self.stall = asyncio.get_running_loop(), self.stall, 0
            loop.now += stall  # a disk that hangs: no timer runs meanwhile
            for message in self.messages.values():
                message.stalled = message.stalled or stall > 5
            if self.stopping is None and self.rng.random() < 0.5:  # and the gateway is told to stop during it
                self.stopping = loop.create_task(self.shut_down())

    def fail(self, rule, mid=""):
        kind = self.messages[mid].kind if mid in self.messages else ""
        self.broken.append((rule, kind, mid))

    def a_poll(self):
        rng = self.rng
        chats = [self.row(A, True, approval=rng.random() < 0.7)]
        on = rng.random() < 0.3
        if rng.random() < 0.6:
            chats.append(self.row(C, on))
        if rng.random() < 0.6:
            chats.append(self.row(GROUP, True))
        requests = [chat for chat in (B, C) if rng.random() < 0.5 and not (chat == C and on and len(chats) > 1)]
        mode = rng.choices(["ok", "fail", "slow", "unsaved", "refused"], [8, 2, 3, 3, 0.2])[0]
        delay = rng.choice([0.5, 3, 8, 29, 31, 40]) if mode == "slow" else 0
        return SimpleNamespace(mode=mode, delay=delay, chats=chats, requests=requests,
                               delivery=rng.random() < 0.15)

    def core_post(self, url, *, json, headers, allow_redirects, timeout):
        name, route = url.rsplit("/", 1)[1], headers["x-aira-agents-route"]
        if name == "poll":
            return self.answer_poll(route)
        if name == "claim":
            card = {"id": json["id"], "chat": A, "text": "fixture card", "goodForMs": 5000}
            return Answer(0, lambda: card)
        if name == "ack":
            return Answer(0, lambda: {"accepted": True})
        if name == "quote":
            mid = json["quotedMid"].removeprefix("card-")
            mode = self.next_quote
        else:
            mid = json["mid"]
            mode = self.next_ingress
            self.offered.setdefault(mid, []).append(route)
            if mid in self.definite:
                self.fail("c: ingress again after a definite answer", mid)
        if mid in self.messages and route != self.messages[mid].route:
            self.fail(f"c: {name} on a route other than its own", mid)
        if mode == "fail":
            def broken():
                raise OSError("fixture core")
            return Answer(0, broken)
        delay = 2 if mode == "slow" else 0
        if name == "quote":
            answer = "other" if mode == "slow" else mode

            def looked_up():
                if answer == "other":
                    self.other.add(mid)
                    self.settled(mid)
                return {"is": answer}

            return Answer(delay, looked_up)

        def judged():
            accepted = mode in ("accept", "slow")
            message = self.messages[mid]
            if json.get("approvalOnly") and message.kind != "answer":
                result = {"accepted": False, "ordinary": True}  # the core rules an unrelated text ordinary
            else:
                result = {"accepted": accepted}
                if not accepted and mode == "refuse_ordinary" and json.get("approvalOnly"):
                    result["ordinary"] = True
            if result.get("ordinary"):
                self.said_ordinary.add(mid)
            self.definite[mid] = result["accepted"]
            self.settled(mid)
            return result

        return Answer(delay, judged)

    def answer_poll(self, route):
        poll = self.next_poll
        if poll.mode == "refused":
            def refused():
                if route == self.route:  # the adapter treats it as ended until another one is attached
                    self.disturb()
                    self.route = None
                    self.while_inactive()
                return {"error": {"code": "agents_route_refused"}}

            answer = Answer(poll.delay, refused)
            answer.status = 403
            return answer
        if poll.mode == "fail":
            def broken():
                raise OSError("fixture core")

            return Answer(poll.delay, broken)

        def answered():
            self.polls += 1
            deliveries = []
            if poll.delivery:
                self.sent_count += 1
                self.deliveries[f"d{self.sent_count}"] = route
                deliveries = [{"id": f"d{self.sent_count}"}]
            index = {row["id"]: row for row in poll.chats}
            self.save_fails = poll.mode == "unsaved"
            differs = index != self.on_disk()
            self.stall = self.rng.choice([0, 0, 0, 1, 31]) if differs and not self.save_fails else 0
            if self.save_fails and differs:
                self.trusted, self.stale = False, True
            else:
                self.trusted, self.stale = True, False
                self.judge(route, index, poll.requests, self.stall)
            return {"chats": poll.chats, "members": [], "deliveries": deliveries, "requests": poll.requests}

        answer = Answer(poll.delay, answered)
        return answer

    def judge(self, route, index, requests, stall):
        """The model: a message that arrived untrusted is judged once, by the first saved poll of its route."""
        now = asyncio.get_running_loop().time() + stall  # judged once the marks are saved
        for message in self.messages.values():
            quoted = message.kind in ("quote", "group_quote")
            if (message.untrusted and message.judged is None and message.route == route
                    and not (quoted and now >= message.at + 30)):
                on = index.get(message.chat, {}).get("on")
                message.judged = SimpleNamespace(
                    at=now, chats=set(index),
                    request=message.kind == "dev" and message.chat in requests and not on)

    def bridge_post(self, url, *, json, timeout, allow_redirects):
        current = self.route
        if current is None:
            self.fail("c: bridge send without an active route")
        elif json["message"] == "fixture card" and self.deliveries and self.deliveries[max(
                self.deliveries, key=lambda name: int(name[1:]))] != current:
            self.fail("c: card sent on a route other than its own")
        result = {"messageId": "fixture-native", "messageIds": ["fixture-native"]}
        return Answer(0, lambda: result)

    async def process_inbound(self, data):
        self.hermes.append(data["messageId"])

    def settled(self, mid):
        if mid in self.messages:
            self.messages[mid].settled = asyncio.get_running_loop().time()

    # Operations.

    def disturb(self):
        now = asyncio.get_running_loop().time()
        for message in self.messages.values():
            if message.disturbed is None:
                message.disturbed = now
                message.disturbed_unjudged = message.judged is None

    def while_inactive(self):
        """Without a route the saved marks decide, so a quote outside them may be released."""
        for message in self.messages.values():
            if not self.listed(message.chat):
                message.outside = True

    async def poll_hermes(self, batch):
        if self.stopping:
            return  # stop cancels the loop that would fetch
        if self.route is None:
            self.while_inactive()
        for message in await self.wrapper.before_hermes(self.adapter, batch):
            self.hermes.append(message["messageId"])
        if self.route is None:
            self.while_inactive()

    def arrival(self):
        kind = self.rng.choices(list(WEIGHTS), list(WEIGHTS.values()))[0]
        mid = f"m{len(self.messages)}"
        if kind.startswith("group"):
            chat = GROUP
        else:
            chat = self.rng.choice([A, A, B, B, C, C])
        if kind == "answer":
            chat = A
        data = dict(base.message(TEXTS[kind], f"card-{mid}" if "quote" in kind else None, mid), chatId=chat,
                    isGroup=chat == GROUP)
        now = asyncio.get_running_loop().time()
        untrusted = self.route is not None and not self.trusted
        outside = (self.trusted or self.route is None) and not self.listed(chat)
        self.messages[mid] = SimpleNamespace(
            kind=kind, chat=chat, at=now, route=self.route, untrusted=untrusted, outside=outside, judged=None,
            disturbed=None, disturbed_unjudged=False, settled=None, stale=self.stale, stalled=False, ahead=[
                other for other, m in self.messages.items()
                if m.chat == chat and m.kind in ("quote", "dev", "send")])
        return data

    async def change_route(self):
        choice = self.rng.choice(["rotate", "rotate", "revoke", "remove", "connect"])
        if choice in ("revoke", "remove"):
            self.disturb()
            self.route = None
            if choice == "revoke":
                self.put(self.wrapper.MARKER, {**self.marker, "state": "revoked"})
            else:
                (self.home / self.wrapper.MARKER).unlink(missing_ok=True)
            self.while_inactive()
        elif choice == "rotate" or self.route is None:
            self.disturb()
            self.route = str(uuid.UUID(int=self.rng.getrandbits(128), version=4))
            self.put(self.wrapper.MARKER, {**self.marker, "routeId": self.route})

    async def await_poll(self):
        seen = self.polls
        for _ in range(60):
            if self.polls != seen:
                break
            await asyncio.sleep(0.1)

    async def scenario(self):
        baseline = asyncio.all_tasks()
        rng = self.rng
        if rng.random() < 0.3:
            async def poll_loop():
                try:
                    await asyncio.sleep(10**6)
                finally:
                    await asyncio.sleep(0.05)

            self.adapter._poll_task = asyncio.create_task(poll_loop())
        self.wrapper.start(self.adapter)
        for _ in range(rng.randint(4, 22)):
            if self.stopping:
                break
            op = rng.choices(list(OPS), list(OPS.values()))[0]
            if op == "arrive":
                await self.poll_hermes([self.arrival() for _ in range(rng.choice([1, 1, 2, 3]))])
            elif op == "time":
                await asyncio.sleep(rng.choice([0.05, 0.5, 1.1, 2, 5.5, 6, 25, 31]))
                await self.poll_hermes([])
            elif op == "poll":
                self.next_poll = self.a_poll()
            elif op == "quote":
                self.next_quote = rng.choice(["other", "other", "other", "agent", "lost", "unsettled", "fail", "slow"])
            elif op == "ingress":
                self.next_ingress = rng.choice(["accept", "refuse", "refuse_ordinary", "fail", "slow"])
            elif op == "blip":  # one poll cannot save, the next ones can, with other marks
                self.next_poll = self.a_poll()
                self.next_poll.mode, self.next_poll.delay = "unsaved", 0
                await self.await_poll()
                await asyncio.sleep(rng.choice([0, 1.1]))
                self.next_poll = self.a_poll()
                self.next_poll.mode, self.next_poll.delay = "ok", 0
                await self.await_poll()
            elif op == "route":
                await self.change_route()
            else:
                await self.await_poll()
        ending = rng.choice(["settle", "now", "after_poll"])
        if not self.stopping and ending == "settle":
            await asyncio.sleep(45)
            if not self.stopping:
                await self.poll_hermes([])
        elif not self.stopping and ending == "after_poll":
            await self.await_poll()
        self.stopping = self.stopping or asyncio.create_task(self.shut_down())  # one shutdown only
        await self.stopping
        for _ in range(5):
            await asyncio.sleep(0)
        self.check(baseline)

    async def shut_down(self):
        self.disturb()
        self.while_inactive()
        if self.rng.random() < 0.2:
            self.adapter._shutting_down = True
        stopping = asyncio.create_task(self.wrapper.stop(self.adapter))
        if self.rng.random() < 0.25:
            for _ in range(self.rng.randint(1, 12)):
                await asyncio.sleep(self.rng.choice([0, 0, 0.01]))
            stopping.cancel()
        result = await asyncio.gather(stopping, return_exceptions=True)
        if isinstance(result[0], Exception):
            self.fail(f"e: stop raised {type(result[0]).__name__}")
        self.while_inactive()

    # Rules.

    def check(self, baseline):
        left = [t for t in asyncio.all_tasks() - baseline - {asyncio.current_task()} if not t.done()]
        if self.adapter._poll_task:
            left = [t for t in left if t is not self.adapter._poll_task]
        if left:
            self.fail("e: a task is left")
        waiting = []
        for entry in getattr(self.adapter, "_aira_agents_inbox", {}).values():
            if getattr(entry, "state", None) == "released" or getattr(entry, "released", False) is True:
                waiting.append(entry.message["messageId"])  # decided, and not handed over before a cancel
            else:
                self.fail("e: an undecided inbox entry is left", entry.message["messageId"])
        if not all(session.closed for session in self.sessions):
            self.fail("e: the core session is open")
        released = self.hermes + waiting
        for mid, message in self.messages.items():
            times, reached = released.count(mid), mid in released
            if times > 1:
                self.fail("c: reached Hermes twice", mid)
            if reached and self.definite.get(mid) is True:
                self.fail("c: reached Hermes and the core took it", mid)
            if reached and message.kind in ("quote", "group_quote"):
                judged_out = message.judged and message.chat not in message.judged.chats
                if not (mid in self.other or message.outside or judged_out):
                    self.fail("a: a card reply released without an other answer", mid)
            if (reached and mid in self.offered and message.kind in ("code", "answer")
                    and mid not in self.said_ordinary):
                self.fail("b: a code or decision offered to the core reached Hermes", mid)
            if not reached and message.kind in ("plain", "chatter", "group_plain"):
                self.fail("d: an ordinary message is lost", mid)
            if not reached and message.chat == B and message.kind in ("dev", "send") and not self.stated(mid):
                self.fail("d: an unmarked command is lost", mid)
            if reached and self.lost_its_attempt(mid):
                self.fail("f: a request was never offered", mid)

    def stated(self, mid):
        """The losses of an unmarked command that docs/trd/agents.md states."""
        message = self.messages[mid]
        if self.definite.get(mid) is True:
            return True  # the core took the request
        if message.route is None and message.stale:
            return True  # without a route, after a failed save, the built-in filter treats every chat as marked
        # It arrived before the marks were trusted, and its route ended or the gateway stopped within its 30 s,
        # before a poll had judged it.
        return (message.untrusted and message.disturbed is not None and message.disturbed_unjudged
                and message.disturbed < message.at + 30)

    def lost_its_attempt(self, mid):
        message = self.messages[mid]
        # A hung disk can use up the 30 s before the queue is looked at again.
        if message.stalled or not (message.judged and message.judged.request and message.judged.at < message.at + 20):
            return False
        if mid in self.offered or message.disturbed is not None and message.disturbed < message.at + 31:
            return False
        # Something ahead in its queue may use up its 30 s. Count only what ended well inside them.
        return all(self.messages[other].settled is not None and self.messages[other].settled < message.at + 20
                   for other in message.ahead)


class RandomRuns(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root, self.reached = Path(tmp.name).resolve(), Counter()
        source = Path(os.environ.get("AIRA_FUZZ_GATEWAY") or base.GATEWAY)
        saved = {name: sys.modules.pop(name) for name in list(sys.modules)
                 if name == "gateway" or name.startswith("gateway.")}

        def forget():
            for name in [n for n in sys.modules if n == "gateway" or n.startswith("gateway.")]:
                del sys.modules[name]
            sys.modules.update(saved)

        self.addCleanup(forget)
        with patch.object(base, "GATEWAY", source):
            base.install(self.root)
        with patch.object(sys, "path", [str(self.root), *sys.path]):
            self.wrapper = importlib.import_module("gateway.aira_agents_transport")
        digest = self.wrapper.helper_digest()
        self.wrapper.helper_digest = lambda: digest  # read once, not on every call
        logging.disable(logging.CRITICAL)
        self.addCleanup(logging.disable, logging.NOTSET)

    def one(self, seed):
        for seen in (self.wrapper._ENDED, self.wrapper._POLLED, self.wrapper._STALE):
            seen.clear()
        loop = Virtual()
        run = Run(self.wrapper, self.root, seed)

        def session():
            run.sessions.append(base.Session(run.core_post))
            return run.sessions[-1]

        clock = SimpleNamespace(monotonic=loop.time, time=loop.time)
        errors = []
        loop.set_exception_handler(lambda _, context: errors.append(context["message"]))
        with patch.object(self.wrapper, "_new_session", session), patch.object(self.wrapper, "time", clock), \
                patch.object(self.wrapper.agents, "time", clock), patch.object(self.wrapper.agents, "_save", run.save):
            try:
                loop.run_until_complete(run.scenario())
            except Exception as error:
                run.fail(f"harness: {type(error).__name__}: {error}")
            finally:
                self.reached.update(polls=run.polls, offered=len(run.offered), other=len(run.other),
                                    handed=len(run.hermes), cards=run.sent_count)
                for task in asyncio.all_tasks(loop):
                    task.cancel()
                loop.run_until_complete(asyncio.sleep(1))
                loop.close()
        return run.broken

    def test_seeded_runs_keep_the_rules(self):
        first, count = map(int, os.environ.get("AIRA_FUZZ_SEEDS", "0:250").split(":"))
        found = {}
        for seed in range(first, first + count):
            for rule, kind, _ in self.one(seed):
                found.setdefault(f"{rule} ({kind})", []).append(seed)
        report = [f"{rule}: {len(seeds)} runs, seeds {sorted(set(seeds))[:5]}" for rule, seeds in sorted(found.items())]
        if report:
            self.fail("\n".join([f"{count} runs from seed {first}", *report]))
        if count >= 100:  # a harness that reaches nothing would pass every rule
            self.assertEqual([name for name, total in self.reached.items() if total < count // 10], [], self.reached)


if __name__ == "__main__":
    unittest.main()
