"""Standalone Agents MCP transport for the pinned public Hermes profile.

Installed as gateway/aira_agents_transport.py beside an unchanged gateway/aira_agents.py. Covers
``docs/trd/agents.md#standalone-transport``. The shared helper keeps the agents logic. This wrapper
replaces exactly these of its functions:

- ``_home`` and ``_post``: the profile home, core port and gateway credential come from the verified typed
  marker, never from the environment.
- ``_marks``: any chat may be marked until a poll of this process has saved its marks, and again after a failed save.
- ``_command`` and ``_request``: the white space that the core's parser accepts around a command.
- ``_take``, ``_send`` and ``_bridge``: queued work stays on the route generation it arrived on, and nothing
  is sent to a group.

It also keeps its own inbox of every fetched message, in arrival order, until the poll loop has taken it or
the helper has consumed it as an agent event. Disconnect hands the rest to Hermes.
"""
from __future__ import annotations

import asyncio
import hashlib
import hmac
import json
import logging
import re
import time
import unicodedata
from contextlib import suppress
from contextvars import ContextVar
from pathlib import Path
from types import SimpleNamespace

from gateway import aira_agents as agents
from gateway import aira_legacy_photo as common
from gateway.aira_transport import read_typed_marker

MARKER = "aira-agents-transport.json"
_LOG = logging.getLogger(__name__)
# Tasks copy the context that creates them, so the helper's worker and drains keep their profile.
_HOME: ContextVar[Path] = ContextVar("aira_agents_home")
# The route generation of the work in hand: the queued message's arrival, or the poll that announced a card.
_ROUTE: ContextVar[dict | None] = ContextVar("aira_agents_route", default=None)
# Route generations the core refused. A refusal is final until another generation is attached.
_ENDED: set[str] = set()
# Homes whose last answered poll of this process saved its marks, so they are current.
_POLLED: set[Path] = set()
# Homes where newer marks could not be saved, so what is on disk proves nothing.
_STALE: set[Path] = set()

# The core's own approval grammar, as in src/agents/approvals.ts.
_PHRASES = tuple(re.compile(f"(?:{words})(?: |{end})") for words, end in (
    ("1|ye+s+|ye+p+|yeah+|yup+|sure(?: thing)?|ok+|okay+|sounds good|ya|boleh|\u2705|\U0001f44d[\U0001f3fb-\U0001f3ff]?",
     r"\Z"),
    (r"send(?: it| this)?|go ahead(?: and send it)?|go for it|please do\Z|do it|confirm|teruskan|hantar", r"\Z"),
    ("2|no+|nope|nah|cancel(?: it| this)?|stop|don'?t send(?: it)?|do not send(?: it)?|tak|batal|\u274c|"
     "\U0001f44e[\U0001f3fb-\U0001f3ff]?", r"\Z"),
    ("please|pls|plz|thanks|thank you|\U0001f64f[\U0001f3fb-\U0001f3ff]?", r"\Z"),
    ("maybe|wait|not yet|later|not now|yet|but|or|hold on", r"\Z"),
))
_POLITE = _PHRASES[3]


def _decides(message):
    """A complete approval answer, whatever the open draft offers. It is never released without the core."""
    body = message.get("body")
    if not isinstance(body, str) or len(body) > 96:
        return False
    text = unicodedata.normalize("NFKC", body).lower().replace("\u2019", "'").translate(agents._SPACES).strip(" ")
    text = re.sub("^([12]) *[):\u2013\u2014-](?= |$)", r"\1 ", text)
    text = re.sub("(\U0001f44d[\U0001f3fb-\U0001f3ff]?|\U0001f44e[\U0001f3fb-\U0001f3ff]?|\u2705|\u274c|"
                  "\U0001f64f[\U0001f3fb-\U0001f3ff]?)\ufe0f?", r" \1 ", text)
    rest, chose = re.sub("[,.!? ]+", " ", text).strip(" "), False
    while rest:
        phrase = next((pattern for pattern in _PHRASES if pattern.match(rest)), None)
        if phrase is None:
            return False
        rest = rest[phrase.match(rest).end():]
        chose = chose or phrase is not _POLITE
    return chose


_helper_marks, _helper_command, _helper_request = agents._marks, agents._command, agents._request


def _plain(message):
    """The message with JavaScript's white space read as a space. Python's ``strip`` keeps a byte order mark."""
    body = message.get("body")
    return {**message, "body": body.translate(agents._SPACES).strip(" ")} if isinstance(body, str) else message


def _command(message):
    # A group command keeps its bytes: the helper proves the address against them.
    return _helper_command(message if message.get("isGroup") is True else _plain(message))


def _request(message):
    return _helper_request(_plain(message))


class _Unpolled(dict):
    """Saved marks before this process heard from the core: a chat without a mark may still have one."""

    def __contains__(self, chat):
        return True

    def get(self, chat, default=None):
        mark = dict.get(self, chat)
        return mark if mark and mark["on"] else default


def _saved():
    """The marks on disk, for use without a route."""
    marks = _helper_marks()
    return marks if marks is None or _HOME.get() not in _STALE else _Unpolled(marks)


def _marks():
    marks = _saved()
    return marks if marks is None or _HOME.get() in _POLLED else _Unpolled(marks)


def helper_digest():
    # The release allowlist covers both installed modules, not an adapter's self-declared capability.
    root = Path(__file__).resolve().parent
    return hashlib.sha256((root / "aira_agents.py").read_bytes() + b"\0" + Path(__file__).read_bytes()).hexdigest()


def read_agents_marker(home):
    value = json.loads(common._read_private(Path(home) / MARKER, 4096), object_pairs_hook=common._unique)
    required = {"schemaVersion", "state", "profile", "parentRouteId", "routeId", "helperSha256"}
    if (not isinstance(value, dict) or set(value) != required or type(value["schemaVersion"]) is not int
            or value["schemaVersion"] != 1 or value["state"] not in ("active", "revoked")
            or not common._matches(common.PROFILE, value["profile"])
            or not common._matches(common.ROUTE, value["parentRouteId"])
            or not common._matches(common.ROUTE, value["routeId"])
            or value["routeId"] == value["parentRouteId"] or value["helperSha256"] != helper_digest()):
        raise ValueError("invalid agents marker")
    return value


def configuration(home):
    marker = read_agents_marker(home)
    if marker["routeId"] in _ENDED:
        raise ValueError("agents route was refused")
    typed = read_typed_marker(Path(home) / "aira-transport.json")
    if (marker["state"] != "active" or typed["state"] != "active" or marker["profile"] != typed["profile"]
            or marker["parentRouteId"] != typed["routeId"]):
        raise ValueError("agents marker is not paired to the current typed route")
    return {"routeId": marker["routeId"], "port": typed["port"], "token": typed["token"]}


def _mode(home):
    """``active`` calls the core, ``off`` follows the saved marks, ``hold`` releases nothing marked or not."""
    try:
        marker = read_agents_marker(home)
        if marker["state"] == "revoked" or marker["routeId"] in _ENDED:
            return "off"
        configuration(home)
        return "active"
    except FileNotFoundError:
        # Only an absent agents marker is off. A marker without its typed parent is a mismatch.
        return "hold" if (Path(home) / MARKER).is_symlink() or (Path(home) / MARKER).exists() else "off"
    except Exception:
        return "hold"


def _current(adapter):
    """The route generation in force now, or None when no core call may be made."""
    try:
        return configuration(adapter._profile_home)
    except Exception:
        return None


def _group_chat(chat):
    return isinstance(chat, str) and chat.endswith("@g.us")


def _group(message):
    return isinstance(message, dict) and (bool(message.get("isGroup")) or _group_chat(message.get("chatId")))


def _card_quote(message, marks):
    """A group reply that may quote an agent card: a quoted bot message in a marked group."""
    return (_group(message) and isinstance(message, dict) and agents._quote(message)
            and (marks is None or (isinstance(message.get("chatId"), str) and message["chatId"] in marks)))


def _held(message, marks):
    """What must not reach Hermes unanswered: a command, code, card quote or approval answer."""
    if not isinstance(message, dict):
        return False
    if _group(message):
        return _card_quote(message, _saved())
    chat, body = message.get("chatId"), message.get("body")
    if (marks is None or (isinstance(chat, str) and chat in marks)) and agents._quote(message):
        return True
    if not isinstance(body, str):
        return False
    mark = marks.get(chat) if marks and isinstance(chat, str) else None
    if agents._approval_candidate(message, mark) and _decides(message):
        return True
    return agents._command({**message, "isGroup": False})


def _new_session():
    import aiohttp

    return aiohttp.ClientSession()


async def _post(adapter, route, body):
    """Core calls only. The adapter's own session carries the bridge credential and is never used here."""
    if route == "members":
        raise ValueError("standalone agents serve direct messages only")
    config = configuration(adapter._profile_home)
    if route in ("ingress", "quote", "claim") and config != _ROUTE.get():
        raise OSError("agents route changed")
    if route == "poll":
        _ROUTE.set(config)  # what this poll announces is claimed and sent on this generation only
    if route == "quote":
        preview = body.pop("preview")
        body["quotedHash"] = hmac.digest(config["token"].encode(), preview[:500].encode(), "sha256").hex()
    elif route == "poll":
        body["capabilities"].update(groups=False, mentions=False, resolveLid=False)
    session = getattr(adapter, "_aira_agents_core", None)
    if session is None or session.closed:
        session = adapter._aira_agents_core = _new_session()
    async with session.post(
        f"http://127.0.0.1:{config['port']}/v1/aira/agents/{route}", json=body,
        headers={"Authorization": f"Bearer {config['token']}", "x-aira-agents-route": config["routeId"]},
        allow_redirects=False, timeout=1 if route == "quote" else 5,
    ) as response:
        if response.status != 200:
            if response.status == 403:
                with suppress(Exception):
                    if (await response.json())["error"]["code"] == "agents_route_refused":
                        _ENDED.add(config["routeId"])
                        _LOG.warning("aira.adapter.agents_route_refused")
            raise OSError
        answer = await response.json()
    if route == "poll":
        # Saved here, so that the marks are current from the moment this poll counts.
        home = agents._home()
        saved = home / "aira-agents-chats.json"
        _POLLED.discard(home)
        if agents._index(answer["chats"]) != _helper_marks():
            _STALE.add(home)
            adapter._aira_agents_unsaved = True  # the offline filter reads the same file
            agents._save(saved, answer["chats"])
        _STALE.discard(home)
        adapter._aira_agents_unsaved = False
        _POLLED.add(home)
        _classify(adapter, config, frozenset(chat for chat in answer.get("requests") or [] if isinstance(chat, str)))
        answer["members"] = []
        answer["deliveries"] = [due for due in answer["deliveries"] if not due.get("group")]
    return answer


class _Guarded:
    """The adapter as one card send sees it, with the route checked again before the document."""

    def __init__(self, target):
        self.target = target
        self.refused = False

    def __getattr__(self, name):
        return getattr(self.target, name)

    async def send_document(self, chat, path, **options):
        if _group_chat(chat) or _ROUTE.get() is None or _current(self.target) != _ROUTE.get():
            raise OSError("agents route changed")
        return await self.target.send_document(chat, path, **options)


_helper_take, _helper_send, _helper_bridge = agents._take, agents._send, agents._bridge


async def _bridge(adapter, route, body=None):
    # Checked here, with no await left before the request: card sends and outage notices alike.
    if route == "send" and (_group_chat(body["chatId"]) or _ROUTE.get() is None
                            or _current(adapter) != _ROUTE.get()):
        if isinstance(adapter, _Guarded):
            adapter.refused = True
        raise OSError("agents route changed")
    return await _helper_bridge(adapter, route, body)


async def _send(adapter, state, card, deadline):
    guarded = _Guarded(adapter)
    outcome, ids = await _helper_send(guarded, state, card, deadline)
    # A refused text never reached the bridge, so it is failed rather than unknown.
    return ("failed", []) if guarded.refused else (outcome, ids)


def _expired_ordinary(item, entry):
    """An unquoted command that no poll judged in time, in a chat with no saved mark: ordinary chat, not a loss."""
    message = item.message
    return (entry.state == "waiting" and time.monotonic() >= item.deadline and item.mark is None
            and not item.approval_only and not _group(message) and not agents._login(message)
            and not agents._quote(message))


def _classify(adapter, route, requests):
    """A successful poll judges every message of its route that waited for it. The verdict stays with the message."""
    state = getattr(adapter, "_aira_agents", None)
    if state is None:
        return
    box, marks = _inbox(adapter), agents._marks()
    for item in [item for queue in state.pending.values() for item in queue]:
        message = item.message
        entry = box.get(id(message))
        # Another route's messages keep the stale-route handling, and an expired quote is released by no poll.
        if (not entry or entry.state != "waiting" or entry.route != route
                or agents._quote(message) and time.monotonic() >= item.deadline):
            continue
        entry.state = "judged"  # once: losing trust in the marks later does not bring it back
        if item.approval_only or agents._login(message):
            continue  # a code is the helper's to judge
        if _group(message):
            item.ordinary = not _card_quote(message, marks)
        else:
            chat = message["chatId"]
            item.mark = marks.get(chat) if marks else None
            if chat in requests and agents._request(message):
                item.request = item.due = True  # its five seconds start when its turn in the queue comes
            else:
                item.ordinary = not agents.maybe_agent(message, marks)
        if getattr(item, "ordinary", False):
            entry.state = "released"


async def _card_lookup(adapter, item):
    """A group card reply: the read-only quote route only. Never ingress, never a message to the group."""
    message = item.message
    if time.monotonic() >= item.deadline:
        return True
    try:
        answer = await asyncio.wait_for(agents._post(adapter, "quote", {
            "chat": message["chatId"], "quotedMid": message["quotedMessageId"],
            "preview": message.get("quotedText") or "",
        }), 1)
        return {"other": False, "agent": True, "lost": True}.get(answer["is"])
    except Exception:
        return None


async def _decide(adapter, item, entry):
    """The helper's verdict, with what standalone adds before it. A waiting message is judged only by a poll."""
    message = item.message
    waiting = entry.state == "waiting"
    if _group(message):
        if waiting and time.monotonic() < item.deadline:
            return None  # no lookup that a poll could overtake with its verdict
        return await _card_lookup(adapter, item)
    if agents._login(message):
        return await _helper_take(adapter, item)  # the helper judges a code, by a poll that started after it
    if getattr(item, "due", False):
        item.due, item.deadline = False, min(item.deadline, time.monotonic() + 5)
    # A little early, so that the helper's own deadline never releases an answer.
    if item.approval_only and time.monotonic() >= item.deadline - 0.1 and not _decides(message):
        return False  # an unanswered approval check leaves ordinary text, not a dropped event
    if time.monotonic() >= item.deadline:
        return False if _expired_ordinary(item, entry) else await _helper_take(adapter, item)
    return None if waiting else await _helper_take(adapter, item)


async def _take(adapter, item):
    """The helper's verdict, bound to the message's route and recorded in the inbox."""
    if getattr(item, "ordinary", False):
        return False  # already ruled ordinary by a poll, and released then
    inbox, key = _inbox(adapter), id(item.message)
    entry = inbox.get(key)
    route = entry.route if entry else None
    token = _ROUTE.set(route)
    try:
        stale = route is None or _current(adapter) != route
        if not stale:
            taken = await _decide(adapter, item, entry)
            stale = taken is None and _current(adapter) != route
        if stale:
            # An approval check or an access request without an answer is ordinary chat, as in the helper.
            # A complete approval answer and a group card reply never are.
            taken = not (item.request or item.approval_only and not _decides(item.message)
                         or entry and _expired_ordinary(item, entry))
            if taken:
                _LOG.warning("Dropped 1 held agent event")
    finally:
        _ROUTE.reset(token)
    if taken is True:
        inbox.pop(key, None)
    elif taken is False and entry:
        entry.state = "released"
    return taken


agents._home = lambda: _HOME.get()
agents._post = _post
agents._marks = _marks
agents._command = _command
agents._request = _request
agents._take = _take
agents._send = _send
agents._bridge = _bridge


def _inbox(adapter):
    """id(message) -> entry, in arrival order."""
    box = getattr(adapter, "_aira_agents_inbox", None)
    if box is None:
        box = adapter._aira_agents_inbox = {}
        adapter._aira_agents_taking = None
    return box


def _handover(adapter):
    """Released messages in arrival order. One stays in the inbox until the loop asks for the next."""
    box = _inbox(adapter)
    for key in [key for key, entry in box.items() if entry.state == "released"]:
        entry = box.get(key)
        if entry is None:
            continue
        adapter._aira_agents_taking = key
        yield entry.message
        box.pop(key, None)
        adapter._aira_agents_taking = None


def _prepare(adapter):
    state = agents._state(adapter)
    # Preset capabilities so the helper never probes the bridge for groups or LID resolution.
    state.capabilities = {"groups": False, "resolveLid": False}
    return state


async def _end(group):
    tasks = list(group)
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


def _release_owed(adapter, state):
    """Mark in the inbox what the ended helper had released, and drop its queues."""
    state.worker = None
    box = _inbox(adapter)
    for message in state.ready:
        if id(message) in box:
            box[id(message)].state = "released"
    # An access request without an answer is ordinary chat, also when the helper ends.
    for item in [item for queue in state.pending.values() for item in queue]:
        entry = box.get(id(item.message))
        if entry and (item.request or _expired_ordinary(item, entry)):
            entry.state = "released"
    state.ready = []
    state.pending.clear()


async def _quiesce(adapter):
    """Cancel helper work and close the core session. What it had released is marked in the inbox.

    A cancel of this cleanup does not cut it short: gather passes it on and raises only once its tasks have ended.
    """
    state = getattr(adapter, "_aira_agents", None)
    try:
        if state is not None:
            try:
                await _end(task for task in (state.worker, *state.drains) if task is not None)
            finally:
                try:
                    # Taken only now: a drain that was ending can still have created a notice.
                    await _end(state.notices)
                finally:
                    _release_owed(adapter, state)
    finally:
        session = getattr(adapter, "_aira_agents_core", None)
        if session is not None:
            adapter._aira_agents_core = None
            with suppress(Exception):
                await session.close()


async def _abandon(adapter, held):
    """End the helper. Undecided messages are released, except those ``held`` calls agent events."""
    state = getattr(adapter, "_aira_agents", None)
    # Waiting for the core: a code, a quote that may answer a card, or a complete approval answer is not released,
    # whatever the marks say now.
    secret = {id(item.message) for queue in (state.pending.values() if state else ()) for item in queue
              if _group(item.message) or agents._quote(item.message) or agents._login(item.message)
              or item.approval_only and _decides(item.message)}
    try:
        try:
            await _quiesce(adapter)
        except Exception:
            _LOG.warning("aira.adapter.agents_quiesce_failed")
    finally:
        # Also after a cancel: nothing is left in the inbox without a verdict.
        box, dropped = _inbox(adapter), 0
        for key, entry in list(box.items()):
            if entry.state == "released":
                continue
            try:
                drop = key in secret or held(entry.message)
            except Exception:
                drop = True  # unclassifiable is held back, never shown to Hermes
            if drop:
                del box[key]
                dropped += 1
            else:
                entry.state = "released"
        if dropped:
            _LOG.warning("Dropped %d held agent events", dropped)


async def before_hermes(adapter, messages):
    home = Path(adapter._profile_home)
    box = _inbox(adapter)
    # A new fetch means the loop is past whatever it last took, even if processing it raised.
    box.pop(adapter._aira_agents_taking, None)
    adapter._aira_agents_taking = None
    token = _HOME.set(home)
    try:
        mode = _mode(home)
        active = mode == "active" and not getattr(adapter, "_shutting_down", False)
        route = _current(adapter) if active else None
        marks = agents._marks() if mode == "active" else _saved()
        unjudged = mode == "active" and home not in _POLLED  # a poll of this route has yet to judge it
        for message in messages:
            # Group traffic is ordinary from the start, except a reply that may quote an old card.
            released = _group(message) and not _card_quote(message, marks)
            state = "released" if released else "waiting" if unjudged else "judged"
            box[id(message)] = SimpleNamespace(message=message, state=state, route=route)
        if route is not None:
            try:
                _prepare(adapter)
                queued = [m for m in messages if not _group(m) or _card_quote(m, marks)]
                for message in await agents.before_hermes(adapter, queued):
                    if id(message) in box:
                        box[id(message)].state = "released"
            except Exception:
                _LOG.warning("aira.adapter.agents_helper_failed")
                marks = agents._marks()
                await _abandon(adapter, lambda m: _held(m, marks))
        else:
            if mode == "off":
                await _abandon(adapter, lambda m: _card_quote(m, marks) if _group(m) else agents.maybe_agent(m, marks))
            else:
                marks = agents._marks()
                await _abandon(adapter, lambda m: _held(m, marks))
    except Exception:
        for message in messages:
            box.pop(id(message), None)  # the patched loop's offline filter takes this batch
        raise
    finally:
        _HOME.reset(token)
    return _handover(adapter)


def start(adapter):
    """Bridge attach: poll for deliveries and saved marks before the first inbound batch."""
    home = Path(adapter._profile_home)
    if _mode(home) != "active":
        return
    token = _HOME.set(home)
    try:
        state = _prepare(adapter)
        if state.worker is None or state.worker.done():
            state.worker = asyncio.create_task(agents._worker(adapter, state))
    finally:
        _HOME.reset(token)


async def stop(adapter):
    """Disconnect: end the poll loop and the helper, then give Hermes every ordinary message still here."""
    token = _HOME.set(Path(adapter._profile_home))
    try:
        poll = getattr(adapter, "_poll_task", None)
        try:
            if poll is not None and poll is not asyncio.current_task() and not poll.done():
                poll.cancel()
                await asyncio.gather(poll, return_exceptions=True)
        finally:
            # Also after a cancel that came while the poll loop was ending.
            marks = agents._marks()
            await _abandon(adapter, lambda m: _held(m, marks))
        for message in _handover(adapter):
            if not isinstance(message, dict) or message.get("event") == "delivery_status":
                continue
            try:
                await adapter._process_inbound(message)
                # No quiet period is left to wait for: dispatch each text batch before the next message.
                for key in list(getattr(adapter, "_pending_text_batches", {})):
                    await adapter._flush_text_batch_now(key)
            except Exception:
                _LOG.warning("aira.adapter.agents_handover_failed")
    finally:
        _HOME.reset(token)
