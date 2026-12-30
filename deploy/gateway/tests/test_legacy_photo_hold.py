"""The hold of a waiting message as a state table, and a seeded random walk over it (issue 657).

A message is waiting (queued, not asked), asking, passed, dispatching, saying or done. The core and the bridge are
in-memory fakes; the journal is real. Synthetic identities only.
"""
import asyncio
import os
import random
import tempfile
import time
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from deploy.gateway import legacy_photo
from deploy.gateway.tests.test_legacy_photo_restart import ROUTE, TOKEN, event

SCALED = {"HOLD_SECONDS": 0.2, "RETRY_SECONDS": 0.01, "INLINE_SECONDS": 0.02, "STOP_SECONDS": 0.1}
PASS = {"schemaVersion": 3, "disposition": "pass", "phase": "final", "deliveries": []}
OWNED = {"schemaVersion": 3, "disposition": "owned", "phase": "final", "deliveries": []}


class World:
    """What the chats saw, and how the core and the bridge behave now."""

    def __init__(self):
        self.core = "up"  # up, down or a delay in seconds before the answer
        self.dispatch = 0.0  # seconds, or an exception to raise
        self.send_delay = 0.0
        self.released, self.lines, self.owned, self.arrived = [], [], set(), {}
        self._shutting_down = False
        self._text_batch_delay_seconds = 0

    def _is_sender_authorized(self, sender, *_):
        return sender != "stranger@lid"

    async def admit(self, _config, payload):
        state = self.core
        if state == "down":
            return None
        if state != "up":
            await asyncio.sleep(state)
        if payload["text"].startswith("show me a photo"):
            self.owned.add(payload["mid"])
            return OWNED
        return PASS

    async def handle_message(self, item):
        if isinstance(self.dispatch, Exception):
            raise self.dispatch
        await asyncio.sleep(self.dispatch)
        self.released.append(item.message_id)

    async def send(self, chat, _content, reply_to=None):
        await asyncio.sleep(self.send_delay)
        self.lines.append((chat, reply_to, time.monotonic()))

    @property
    def quoted(self):
        return [mid for _, mid, _ in self.lines]


class Harness(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name).resolve()
        token = self.home / "gateway.token"
        token.write_text(TOKEN)
        token.chmod(0o600)
        for started in (patch.dict(os.environ, {"AIRA_CORE_URL": "http://127.0.0.1:9", "AIRA_PHOTO_ROUTE_ID": ROUTE,
                        "AIRA_PHOTO_PROFILE": "default", "AIRA_PHOTO_TOKEN_FILE": str(token)}, clear=True),
                        patch.multiple(legacy_photo, create=True, **SCALED),
                        # The journal's durability is not under test, and fsync would dominate the run time.
                        patch.object(legacy_photo.os, "fsync")):
            started.start()
            self.addCleanup(started.stop)
        self.fresh()

    def fresh(self):
        journal = self.home / "aira-photo-journal.json"
        journal.unlink(missing_ok=True)
        self.world = World()
        self.helper = legacy_photo.LegacyPhoto(self.world, self.home)
        self.helper._admit = self.world.admit

    async def asyncTearDown(self):
        await self.helper.stop()

    async def take(self, item):
        """What the patched poll loop and consume() do with one native event."""
        self.world.arrived.setdefault(item.message_id, time.monotonic())
        if self.world._shutting_down:
            await self.helper.refuse(item)
        elif not await self.helper.handle(item):
            self.world.released.append(item.message_id)

    async def idle(self, seconds=1.0):
        deadline = time.monotonic() + seconds
        while self.helper.held:
            self.assertLess(time.monotonic(), deadline, "a queue never drained")
            await asyncio.sleep(0.005)

    async def shut_down(self):
        self.world._shutting_down = True
        await self.helper.stop()


class StateTable(Harness):
    """Each state against stop, redelivery, deadline, a dispatch exception and a second message."""

    async def reach(self, state):
        world = self.world
        if state == "waiting":
            world.core = "down"
            await self.take(event("head"))
            await self.take(event("m"))
        elif state == "asking":
            world.core = 0.08
            await self.take(event("m"))
        elif state == "dispatching":
            world.core, world.dispatch = 0.04, 0.05
            await self.take(event("m"))
            await asyncio.sleep(0.05)
        elif state == "saying":
            world.core, world.send_delay = "down", 0.05
            await self.take(event("m"))
            await asyncio.sleep(0.22)
        elif state == "passed":
            await self.take(event("m"))
        else:  # done, after a wait
            world.core = 0.04
            await self.take(event("m"))
            await self.idle()

    def check(self, mid="m"):
        released, quoted = self.world.released.count(mid), self.world.quoted.count(mid)
        self.assertLessEqual(released, 1, f"released twice: {self.world.released}")
        self.assertFalse(released and quoted, f"both released and reported: {self.world.released} {self.world.quoted}")

    def covered(self, mid="m"):
        at = self.world.arrived[mid]
        self.assertTrue(mid in self.world.released or any(sent >= at for _, _, sent in self.world.lines),
                        f"silent: released={self.world.released} lines={self.world.quoted}")

    async def table(self, against):
        for state in ("waiting", "asking", "passed", "dispatching", "saying", "done"):
            with self.subTest(state=state, against=against):
                self.fresh()
                await self.reach(state)
                await against()
                self.check()
                self.covered()
                await self.helper.stop()

    async def test_stop(self):
        await self.table(self.shut_down)

    async def test_redelivery(self):
        async def redeliver():
            await self.take(event("m"))
            self.world.core = "down"  # the second delivery meets a silent core
            await self.take(event("m"))
            self.world.core = "up"
            await self.idle()
            await self.take(event("m"))
            await self.idle()
        await self.table(redeliver)

    async def test_deadline(self):
        async def late():
            await asyncio.sleep(0.25)
            self.world.core = "up"
            await self.idle()
        await self.table(late)

    async def test_dispatch_exception(self):
        async def broken():
            if not self.world.released:
                self.world.dispatch = RuntimeError("synthetic dispatch fault")
            self.world.core = "up"
            await self.idle()
        await self.table(broken)

    async def test_second_message(self):
        async def second():
            await self.take(event("n"))
            self.world.core = "up"
            await self.idle()
            self.check("n")
            self.covered("n")
            if "m" in self.world.released and "n" in self.world.released:
                self.assertLess(self.world.released.index("m"), self.world.released.index("n"))
        await self.table(second)


class Findings(Harness):
    async def test_an_immediate_pass_is_never_offered_again(self):
        await self.take(event("m"))
        self.world.core = "down"
        await self.take(event("m"))
        self.world.core = "up"
        await self.idle()
        self.assertEqual(self.world.released, ["m"])

    async def test_a_pass_after_the_deadline_is_never_released(self):
        self.world.core = "down"
        for mid in ("m0", "m1", "m2", "m3"):
            await self.take(event(mid))
        self.world.core = 0.25
        await self.idle(3)
        self.assertEqual(self.world.released, [])
        self.assertEqual(self.world.quoted, ["m0"])

    async def test_an_expired_queued_message_is_not_asked_about_in_the_queue(self):
        asked = []

        async def admit(_config, payload):
            asked.append(payload["mid"])
            await asyncio.sleep(0.15)

        self.helper._admit = admit
        for mid in ("m0", "m1", "m2"):
            await self.take(event(mid))
        await self.idle(2)
        self.assertNotIn("m2", asked)

    async def test_every_event_of_a_waiting_chat_queues_behind_it(self):
        self.world.core = "down"
        await self.take(event("first"))
        alias = event("alias")
        alias.source.user_id_alt = "other@lid"
        owner = event("owner")
        owner.raw_message["fromOwner"] = True
        stranger = event("stranger")
        stranger.source.user_id = stranger.raw_message["senderId"] = "stranger@lid"
        internal = event("internal")
        internal.internal = True
        unbound = event("unbound")
        unbound.raw_message = None
        unbound.source.chat_id, unbound.source.chat_id_alt = "fixture-other@lid", "fixture-chat@lid"
        for item in (alias, owner, stranger, internal, unbound):
            await self.take(item)
        self.assertEqual(self.world.released, [])
        self.world.core = "up"
        await self.idle()
        self.assertEqual(self.world.released, ["first", "alias", "owner", "stranger", "internal", "unbound"])

    async def test_an_owner_message_released_once_is_consumed_on_redelivery(self):
        for _ in range(2):
            item = event("owner")
            item.raw_message["fromOwner"] = True
            await self.take(item)
        self.assertEqual(self.world.released, ["owner"])

    async def test_stop_gives_no_line_to_a_sender_without_authority(self):
        stranger = event("stranger", "other@lid")
        stranger.source.user_id = stranger.raw_message["senderId"] = "stranger@lid"
        self.world._shutting_down = True
        await self.take(stranger)
        self.assertEqual(self.world.lines, [])

    async def test_an_arrival_during_the_stop_gets_the_line(self):
        self.world._shutting_down = True
        await self.take(event("m"))
        self.assertEqual(self.world.quoted, ["m"])

    async def test_stop_waits_for_the_line_of_an_arrival_during_it(self):
        self.world.core, self.world.send_delay = "down", 0.05
        await self.take(event("m", "a@lid"))
        self.world._shutting_down = True
        stopping = asyncio.create_task(self.helper.stop())
        await asyncio.sleep(0.03)
        arrival = asyncio.create_task(self.take(event("late", "b@lid")))
        await stopping
        self.assertEqual(sorted(self.world.quoted), ["late", "m"])
        await arrival

    async def test_a_dispatch_that_outlives_the_stop_bound_counts_as_not_released(self):
        self.world.core, self.world.dispatch = 0.04, 5
        await self.take(event("m"))
        await asyncio.sleep(0.05)
        await self.shut_down()
        self.assertEqual((self.world.released, self.world.quoted), ([], ["m"]))


class RandomWalk(Harness):
    """Many walks side by side, each with its own journal, helper and chats."""

    async def walk(self, seed):
        pick = random.Random(seed)
        home = self.home / str(seed)
        home.mkdir(mode=0o700)
        world = World()
        helper = legacy_photo.LegacyPhoto(world, home)
        helper._admit = world.admit
        chats, mids, trace = {}, [], []

        def delivery(mid, chat, body, kind):
            item = event(mid, chat, body)
            if kind == "owner":
                item.raw_message["fromOwner"] = True
            elif kind == "alias":
                item.source.user_id_alt = "other@lid"
            return item

        async def take(item):
            world.arrived.setdefault(item.message_id, time.monotonic())
            if world._shutting_down:
                await helper.refuse(item)
            elif not await helper.handle(item):
                world.released.append(item.message_id)

        for step in range(pick.randint(4, 14)):
            world.core = pick.choice(["up", "up", "down", "down", 0.03, 0.12, 0.3])
            world.dispatch = pick.choice([0, 0, 0.02, RuntimeError("synthetic")])
            world.send_delay = pick.choice([0, 0.02])
            if mids and pick.random() < 0.2:
                args = pick.choice(mids)
                trace.append(("again", args[0], world.core))
                await take(delivery(*args))
            else:
                chat = pick.choice(["a@lid", "b@lid"])
                body = pick.choice(["ordinary words"] * 5 + ["show me a photo of a seedling"])
                mid = f"{seed}-{step}"
                kind = pick.choice(["plain"] * 6 + ["owner", "alias"])
                mids.append((mid, chat, body, kind))
                item = delivery(mid, chat, body, kind)
                trace.append((kind, mid, chat, world.core))
                chats.setdefault(chat, []).append((mid, kind))
                await take(item)
            await asyncio.sleep(pick.choice([0, 0, 0.01, 0.05, 0.25]))
        if pick.random() < 0.5:
            world._shutting_down = True
            await helper.stop()
        else:
            world.core, world.dispatch = "up", 0
            deadline = time.monotonic() + 8
            while helper.held:
                self.assertLess(time.monotonic(), deadline, f"seed {seed}: a queue never drained")
                await asyncio.sleep(0.01)
        released, quoted = world.released, world.quoted
        why = f"seed {seed}: released={released} quoted={quoted} steps={trace}"
        self.assertEqual(len(released), len(set(released)), f"released twice; {why}")
        self.assertFalse(set(released) & set(quoted), f"release and line; {why}")
        for chat, sent in chats.items():
            order = [mid for mid, _ in sent]
            self.assertEqual([mid for mid in released if mid in order],
                             [mid for mid in order if mid in released], f"order in {chat}; {why}")
            for mid, kind in sent:
                # The owner's own message asks for no line, and a stop may drop one that waits.
                self.assertTrue(kind == "owner" or mid in released or mid in world.owned
                                or any(to == chat and at >= world.arrived[mid] for to, _, at in world.lines),
                                f"{mid} silent; {why}")
        await helper.stop()

    async def test_invariants_hold_for_seeded_walks(self):
        for first in range(0, 160, 40):
            await asyncio.gather(*(self.walk(seed) for seed in range(first, first + 40)))


if __name__ == "__main__":
    unittest.main()
