"""Install as gateway/aira_agents.py alongside aira_legacy_photo.

agents-first awaits before_hermes(self, messages) just after resp.json(), even
for [], before the event loop. Inline maybe_agent and its local dependencies
in the patch for import failure (drop/count matching messages). Set adapter
_aira_bridge_mentions only with bridge-mentions. Stop the worker on shutdown
by cancelling and awaiting adapter._aira_agents.worker if present.
"""
from __future__ import annotations

import asyncio
import base64
import hmac
import json
import logging
import os
import re
import tempfile
import time
from collections import deque
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

if __package__ == "gateway":
    from . import aira_legacy_photo as _photo
else:
    from . import legacy_photo as _photo

_LOG = logging.getLogger(__name__)
_COMMAND = re.compile(r"/dev(?=$|\s|[.,!?;:](?=\s|$))", re.I | re.ASCII)
_LOGIN = re.compile(r"(?:link|yes|no)\s+(?=[a-z0-9]*[0-9])[a-z0-9]{4}", re.I | re.ASCII)
_STYLE = str.maketrans("", "", "`*_~")  # A copied code keeps its WhatsApp style marks.
# What JavaScript, and so the core's login parser, calls white space. Python's set differs.
_SPACES = dict.fromkeys(map(ord, "\t\n\x0b\x0c\r \xa0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"
                            + "".join(map(chr, range(0x2000, 0x200b)))), " ")
_CONFIRM = re.compile(r"(?:send|cancel)\s+[a-z][0-9]", re.I | re.ASCII)
# Where an address may stand, as in isPrivateText. Read after every white space has become one space.
_ADDRESSES = tuple(re.compile(address, re.I | re.ASCII) for address in (
    r"(?!)", r"@[0-9]+[,:;.-]*", r"@[^ ,:;]+[,:;.]*", r"@[^ ]+",
    r"@[^ ]+?(?:(?=(?:link|yes|no|send|cancel) )|[,:;.-](?=/dev)|(?= |$))"))  # a code word typed against an address
_PERSON = re.compile(r"[A-Za-z0-9._+-]+(?::[0-9]+)?@(?:lid|s\.whatsapp\.net)")
_GROUP = re.compile(r"[A-Za-z0-9._+-]+@g\.us")
_TEXT_LIMIT = 16384  # The core's ingress limit, in UTF-16 units (src/agents/gateway.ts).


def _home():
    return Path(os.environ.get("HERMES_HOME", "~/.hermes")).expanduser()


def _index(rows):
    if not isinstance(rows, list):
        raise ValueError
    marks = {}
    for row in rows:
        if (not isinstance(row["id"], str) or not row["id"] or type(row["on"]) is not bool
                or not isinstance(row["outage"], str)):
            raise ValueError
        marks[row["id"]] = row
    return marks


def _marks():
    try:
        return _index(json.loads((_home() / "aira-agents-chats.json").read_text("utf-8")))
    except FileNotFoundError:
        return {}
    except Exception:
        return None  # unreadable: every chat is marked


def _quote(m):
    participant = m.get("quotedParticipant")
    return bool(m.get("quotedMessageId")) and (
        not participant or bool(_photo._mention_ids(m, "botIds") &
                                _photo._mention_ids({"ids": [participant]}, "ids")))


def _plain(text):
    """The text as the core reads it: JavaScript's white space is a space, and none surrounds it."""
    return text.translate(_SPACES).strip(" ")


def _code(text):
    return bool(_LOGIN.fullmatch(_plain(text.translate(_STYLE))))


def _login(m):
    body = m.get("body")
    return m.get("isGroup") is False and isinstance(body, str) and _code(body)


def _command(m):
    body = m.get("body")
    if not isinstance(body, str):
        return False
    text = _plain(body)
    if m.get("isGroup") is True:
        authored = _photo._authored_text(m, body)
        if not authored:
            # A second mention can defeat full authorship proof. This check only isolates, never authorizes.
            for bot in _photo._mention_ids(m, "botIds") & _photo._mention_ids(m, "mentionedIds"):
                bare = re.escape(bot.split("@", 1)[0])
                if _COMMAND.match(re.sub(rf"^@{bare}(?:[,:-]+\s*|\s+)", "", text)):
                    return True
        else:
            text = _plain(authored)
    return bool(_COMMAND.match(text) or _CONFIRM.fullmatch(text) or _login(m))


def _private_text(text):
    """isPrivateText of src/agents/commands.ts: the same addresses, and style marks dropped for codes only."""
    # split() also reads U+001C to U+001F and U+0085 as white space.
    spaced = " ".join(text.translate(_SPACES).split())
    unstyled = spaced.translate(_STYLE)
    for address in _ADDRESSES:
        if _COMMAND.match(" ".join(re.sub(address, " ", spaced).split())):
            return True
        rest = " ".join(re.sub(address, " ", unstyled).split())
        if _LOGIN.fullmatch(rest) or _CONFIRM.fullmatch(rest):
            return True
    return False


def _private(m):
    """Whether a reply to a notice stays out of chat: a command or code in any form a later step could read."""
    if _command(m):
        return True
    body = m.get("body")
    if not isinstance(body, str):
        return False
    forms = set()
    for raw in (body, body.translate(_SPACES)):
        seen = dict(m, body=raw)
        forms.update((raw, _photo._stock_text(seen), _photo._authored_text(seen, raw)))
    return any(_private_text(form) for form in forms - {None})


def maybe_agent(message, marks=None):
    """Offline fallback. Supply the poll list or a mapping keyed by native chat."""
    if not isinstance(message, dict):
        return False
    if marks is None:
        marks = _marks()
    if isinstance(marks, list):
        marks = _index(marks)
    chat = message.get("chatId")
    if not isinstance(chat, str) or (marks is not None and chat not in marks):
        return False
    mark = marks.get(chat) if isinstance(marks, dict) else None
    return _quote(message) or (mark is not False and
                               (not isinstance(mark, dict) or mark.get("on") is not False) and _command(message))


def _request(m):
    # Someone without access can only ask for it. Never include a quote, even of their own message.
    body = m.get("body")
    return (m.get("isGroup") is False and not m.get("quotedMessageId") and isinstance(body, str)
            and bool(_COMMAND.match(_plain(body))))


def _approval_candidate(m, mark):
    if mark is None or not mark["on"] or mark.get("approval") is not True:
        return False
    body = m.get("body")
    return (m.get("isGroup") is False and not m.get("quotedMessageId")
            and isinstance(body, str) and len(body) <= 96 and bool(body.strip()))


def _event(adapter, m):
    origin, receipt = m.get("airaPhotoOrigin"), m.get("readReceiptKey")
    chat, sender, mid = m["chatId"], m.get("senderId"), m.get("messageId")
    kind = "group" if m.get("isGroup") else "dm"
    if not (isinstance(origin, dict) and origin.get("fromMe") is False and m.get("fromOwner") is False
            and isinstance(receipt, dict) and receipt.get("fromMe") is False and receipt.get("id") == mid):
        return None
    if adapter._is_sender_authorized(sender, kind, chat) is not True:
        return None
    if (type(m.get("isGroup")) is not bool or not all(_photo._matches(_photo.IDENTITY, x)
                                                        for x in (chat, sender, mid))
            or not _PERSON.fullmatch(sender) or not (_GROUP if m["isGroup"] else _PERSON).fullmatch(chat)):
        return None
    proof = _photo._ingress(SimpleNamespace(raw_message=m, message_id=mid))
    if proof["provenance"] == "quoted" or bool(m.get("quotedMessageId")) != origin.get("quoted"):
        proof.update(provenance="unknown", text="")
    return dict(proof, chat=chat, mid=mid, sender=sender, kind=kind,
                mentionsBot=bool(_photo._mention_ids(m, "botIds") & _photo._mention_ids(m, "mentionedIds")))


def _token():
    path = Path(os.environ["AIRA_HOST_DATA_DIR"]) / "agents/gateway.token"
    raw = _photo._read_private(path, 65)
    if not re.fullmatch(rb"[0-9a-f]{64}\n", raw):
        raise ValueError
    return raw[:-1].decode("ascii")


async def _post(adapter, route, body):
    url = urlsplit(os.environ.get("AIRA_CORE_URL") or "http://127.0.0.1:9881")
    if url.scheme != "http" or url.hostname not in ("localhost", "127.0.0.1") or not url.port:
        raise ValueError
    key = _token()
    if route == "quote":
        preview = body.pop("preview")
        body["quotedHash"] = hmac.digest(key.encode(), preview[:500].encode(), "sha256").hex()
    async with adapter._http_session.post(
        f"http://127.0.0.1:{url.port}/v1/aira/agents/{route}", json=body,
        headers={"Authorization": f"Bearer {key}"}, allow_redirects=False,
        timeout=1 if route == "quote" else 5,
    ) as response:
        if response.status != 200:
            raise OSError
        return await response.json()


async def _bridge(adapter, route, body=None):
    url = f"http://127.0.0.1:{int(adapter._bridge_port)}/{route}"
    session = adapter._http_session
    request = (session.get(url, timeout=5, allow_redirects=False) if body is None else
               session.post(url, json=body, timeout=30, allow_redirects=False))
    async with request as response:
        if response.status != 200:
            raise OSError
        return await response.json()


async def _notice(adapter, chat, text):
    try:
        await _bridge(adapter, "send", {"chatId": chat, "message": text})
    except Exception:
        pass


async def _drop(adapter, mark, m):
    _LOG.warning("Dropped 1 held agent event")
    if mark and mark["outage"]:
        notice = _notice(adapter, m["chatId"], mark["outage"])
        if not _login(m):
            return await notice
        # The code is decided, and the next message in its queue may be ordinary: a slow send must not hold it.
        notices = _state(adapter).notices
        task = asyncio.create_task(notice)
        notices.add(task)
        task.add_done_callback(notices.discard)


async def _take(adapter, item):
    """True consumes, False releases, None defers. Only core can release after ingress."""
    m, mark = item.message, item.mark
    chat = m["chatId"]
    if item.marks is not None and not item.judged:
        # A poll judged this code in time: its first attempt is due, however late its queue reaches it.
        item.judged, item.deadline = True, max(item.deadline, time.monotonic() + 5)
    if time.monotonic() >= item.deadline:
        if item.request:
            return False
        await _drop(adapter, mark, m)
        return True
    try:
        if item.event is None:
            code = _login(m)
            if code:
                # Only the marks of a poll that started after the code arrived may judge it.
                if item.marks is None:
                    return None
                mark = item.mark = item.marks.get(chat)
                if not (mark and mark["on"]):
                    if not maybe_agent(m, item.marks):
                        return False
                    code = False  # it quotes an agent card: the ordinary rule for that applies
            event = _event(adapter, m)
            if _quote(m) and not code:
                answer = await asyncio.wait_for(_post(adapter, "quote", {
                    "chat": chat, "quotedMid": m["quotedMessageId"], "preview": m.get("quotedText") or "",
                }), 1)
                result = answer["is"]
                if result == "other":
                    return False
                if result == "agent" and answer.get("ordinary") is True and not _private(m):
                    # A list can name private sessions. Release the reply without the text it quotes.
                    m["quotedText"] = ""
                    return False
                if result not in ("agent", "lost"):
                    return None
                if event is None:
                    return True
                event["quotedMid"] = m["quotedMessageId"]
                if result == "lost":
                    # Unknown quotedMid must produce gone, never execute a bare command.
                    event["text"] = ""
            elif event is None or event["provenance"] != "authored":
                if code:
                    _LOG.warning("Dropped 1 held agent event")
                    return True
                # Never release an ambiguous addressed group command to ordinary intake.
                return bool(event and event["kind"] == "group" and event["provenance"] == "unknown"
                            and (event["mentionsBot"] or _COMMAND.match(_plain(m["body"]))))
            elif item.approval_only:
                event["approvalOnly"] = True
            item.event = event
        answer = await asyncio.wait_for(_post(adapter, "ingress", item.event),
                                        item.deadline - time.monotonic())
        accepted = answer["accepted"]
        if accepted is False:
            if item.request or item.approval_only and answer.get("ordinary") is True:
                return False
            await _drop(adapter, mark, m)
        return True if type(accepted) is bool else None
    except Exception:
        return None


def _save(path, data):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w", encoding="utf-8") as out:
        try:
            json.dump(data, out)
            out.flush()
            os.fsync(out.fileno())
            os.replace(out.name, path)
            directory = os.open(path.parent, os.O_DIRECTORY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            Path(out.name).unlink(missing_ok=True)


class _State:
    def __init__(self):
        home = _home()
        self.tmp = home / "aira-agents-tmp"
        self.tmp.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.tmp.chmod(0o700)
        for path in self.tmp.iterdir():
            path.unlink()
        self.capabilities = None
        self.journal = home / "aira-agents-attempts.json"
        self.pending = {}
        self.started = 0  # Polls started. A code waits for one that started after it arrived.
        self.wake = asyncio.Event()
        # DMs where the person may ask for access. Memory only: without a fresh poll /dev is ordinary chat.
        self.requests = frozenset()
        self.ready = []
        self.lock = asyncio.Lock()
        self.worker = None
        self.drains = set()
        self.notices = set()  # Outage notices of dropped codes, sent beside the queues.


def _state(adapter):
    if getattr(adapter, "_aira_agents", None) is None:
        adapter._aira_agents = _State()
    return adapter._aira_agents


async def _drain(adapter, state, key, first):
    queue = state.pending[key]
    while queue:
        item = queue[0]
        taken = await _take(adapter, item)
        if taken is None:
            first.set()
            waiting = item.marks is None and _login(item.message)
            await asyncio.sleep(max(0, min(0.05 if waiting else 1, item.deadline - time.monotonic())))
            continue
        if not taken:
            state.ready.append(item.message)
        queue.popleft()
    del state.pending[key]
    first.set()


async def before_hermes(adapter, messages):
    state = _state(adapter)
    if not state.drains:
        state.pending.clear()  # A cancelled worker took the drains with it: nothing would consume these.
    if state.worker is None or state.worker.done():
        state.worker = asyncio.create_task(_worker(adapter, state))
    marks = _marks()
    previous, state.ready = state.ready, []
    fresh = []
    positions = {}
    for index, m in enumerate(messages):
        positions[id(m)] = index
        chat = m.get("chatId") if isinstance(m, dict) else None
        mark = marks.get(chat) if marks and isinstance(chat, str) else None
        code = isinstance(chat, str) and _login(m)
        if code and len(m["body"].encode("utf-16-le", "surrogatepass")) > 2 * _TEXT_LIMIT:
            _LOG.warning("Dropped 1 held agent event")
            continue
        approval_only = not code and not maybe_agent(m, marks if marks is not None else {chat})
        request = approval_only and isinstance(chat, str) and chat in state.requests and _request(m)
        if approval_only and not request and not _approval_candidate(m, mark):
            state.ready.append(m)
            continue
        # Requests and codes have their own queues, so neither they nor an older event can hold the other.
        key = (chat, "code" if code else request)
        if key not in state.pending:
            state.pending[key] = deque()
            first = asyncio.Event()
            task = asyncio.create_task(_drain(adapter, state, key, first))
            state.drains.add(task)
            task.add_done_callback(state.drains.discard)
            if not code:  # A code never holds the batch: it waits for a later poll.
                fresh.append(first.wait())
        if code:
            state.wake.set()
        state.pending[key].append(SimpleNamespace(message=m, mark=mark, event=None, request=request,
                                                   approval_only=approval_only and not request,
                                                   after=state.started, marks=None, judged=False,
                                                   deadline=time.monotonic() + (5 if request else 30)))
    # Bound the whole batch, including replies in the same chat. An "other"
    # released later rejoins Hermes on the next fetch, including empty fetches.
    if fresh:
        try:
            await asyncio.wait_for(asyncio.gather(*fresh), timeout=1)
        except asyncio.TimeoutError:
            pass
    released, state.ready = state.ready, []
    return previous + sorted(released, key=lambda m: positions.get(id(m), -1))


async def _end(group):
    tasks = list(group)
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)


async def _worker(adapter, state):
    try:
        while getattr(adapter, "_running", True) and not getattr(adapter, "_shutting_down", False):
            state.wake.clear()
            try:
                await poll_once(adapter)
            except Exception:
                pass
            # A code that arrived meanwhile brings the next poll forward.
            pause = [asyncio.ensure_future(asyncio.sleep(1)), asyncio.ensure_future(state.wake.wait())]
            try:
                await asyncio.wait(pause, return_when=asyncio.FIRST_COMPLETED)
            finally:
                for task in pause:
                    task.cancel()
    finally:
        # A queue that is ending can still make a notice, so the notices end after all queues did. That holds too when
        # a cancel meets this cleanup: gather passes it on and raises only once every one of its tasks has ended.
        try:
            await _end(state.drains)
        finally:
            await _end(state.notices)


async def _probe(adapter, route, body=None):
    # Optional routes vary by bridge version. A 400 on a blank lookup still
    # proves the route exists. Never resolve an invented subscriber id.
    try:
        url = f"http://127.0.0.1:{int(adapter._bridge_port)}/{route}"
        http = adapter._http_session
        call = (http.get(url, timeout=2, allow_redirects=False) if body is None else
                http.post(url, json=body, timeout=2, allow_redirects=False))
        async with call as response:
            if response.status in (400, 422) and body is not None:
                return True
            if response.status != 200:
                return False
            data = await response.json()
            return (isinstance(data, list) or isinstance(data, dict) and "groups" in data
                    if body is None else isinstance(data, dict))
    except Exception:
        return False


async def _participants(adapter, chat):
    group = await _bridge(adapter, f"chat/{chat}")
    if group.get("id", chat) != chat or group.get("isGroup") is not True:
        return "", []
    people = []
    for member in group["participants"]:
        identity = member["id"] if isinstance(member, dict) else member
        if not _PERSON.fullmatch(identity):
            return "", []
        person = {"id": identity}
        if identity.endswith("@lid") and (_state(adapter).capabilities or {}).get("resolveLid"):
            try:
                resolved = await _bridge(adapter, "resolve-lid", {"lid": identity})
                alt = resolved.get("id")
            except Exception:
                alt = None
            if isinstance(alt, str) and _PERSON.fullmatch(alt) and alt.endswith("@s.whatsapp.net"):
                person["alt"] = alt
        people.append(person)
    return str(group.get("name", ""))[:400], people


async def _members(adapter, chat):
    if not _GROUP.fullmatch(chat):
        return False
    try:
        name, people = await _participants(adapter, chat)
    except Exception:
        name, people = "", []
    # Unknown must invalidate any cached proof, even if the previous snapshot is only a second old.
    result = await _post(adapter, "members", {"chat": chat, "name": name, "members": people})
    return bool(people) and result.get("accepted") is True


async def _send(adapter, state, card, deadline):
    path = None
    attempted = False
    try:
        chat = card["chat"]
        if not getattr(adapter, "_running", True) or getattr(adapter, "_shutting_down", False):
            return "failed", []
        check = getattr(adapter, "_check_managed_bridge_exit", None)
        if check and await check():
            return "failed", []
        if "file" in card:
            document = card["file"]
            name = document["name"]
            if not name or Path(name).name != name or "\\" in name or name == "..":
                return "failed", []
            with tempfile.NamedTemporaryFile(dir=state.tmp, suffix=Path(name).suffix, delete=False) as out:
                path = Path(out.name)
                out.write(base64.b64decode(document["base64"], validate=True))
        body = {"chatId": chat, "message": card["text"]}
        for key in ("replyTo", "mentions"):
            if key in card:
                body[key] = card[key]
        if time.monotonic() >= deadline:
            return "failed", []
        attempted = True
        result = await _bridge(adapter, "send", body)
        ids = result.get("messageIds", [result.get("messageId")])
        if (result.get("success") is False or not isinstance(ids, list) or not ids
                or not all(_photo._matches(_photo.IDENTITY, mid) for mid in ids)
                or (result.get("messageId") and result["messageId"] not in ids)):
            return "unknown", []
        if path:
            if time.monotonic() >= deadline:
                return "unknown", ids
            try:
                document = await adapter.send_document(chat, str(path), file_name=name)
            except Exception:
                return "unknown", ids
            if not document.success or not _photo._matches(_photo.IDENTITY, document.message_id):
                return "unknown", ids
            ids = [*ids, document.message_id]
        return "confirmed", ids
    except Exception:
        return ("unknown" if attempted else "failed"), []
    finally:
        if path:
            path.unlink(missing_ok=True)


async def _ack(adapter, state, journal, delivery):
    record = journal[delivery]
    try:
        answer = await _post(adapter, "ack", {"id": delivery, "chat": record["chat"],
                                              "outcome": record["outcome"], "nativeIds": record["nativeIds"]})
        if answer["accepted"] is True:
            del journal[delivery]
            _save(state.journal, journal)
    except Exception:
        pass  # keep evidence, including late confirmations


async def _deliver(adapter, state, journal, delivery, marks, group):
    # Before a claim returns there is no chat to ack. Only the core's atomic
    # claim can grant another lease. Once a chat is known, recover by ack only.
    journal[delivery] = {"at": time.time()}
    _save(state.journal, journal)
    start = time.monotonic()
    card = await _post(adapter, "claim", {"id": delivery})
    if not card or card.get("id") != delivery:
        del journal[delivery]
        _save(state.journal, journal)
        return
    chat = card["chat"]
    record = journal[delivery]
    record.update(chat=chat, outcome="unknown", nativeIds=[])
    _save(state.journal, journal)
    lease = card.get("goodForMs")
    if (chat not in marks or (group and group != chat) or type(lease) not in (float, int)
            or not 0 < lease <= 5000):
        outcome, ids = "failed", []
    else:
        outcome, ids = await _send(adapter, state, card, start + lease / 1000)
    record.update(outcome=outcome, nativeIds=ids)
    _save(state.journal, journal)
    await _ack(adapter, state, journal, delivery)


async def poll_once(adapter):
    state = _state(adapter)
    async with state.lock:
        try:
            journal = json.loads(state.journal.read_text("utf-8"))
        except FileNotFoundError:
            journal = {}
        recovering = set()
        pending = list(journal.items())
        for delivery, record in pending:
            if "chat" in record:
                recovering.add(delivery)
                await _ack(adapter, state, journal, delivery)
            else:
                # No send was attempted. Only a fresh claim from the core can start one.
                del journal[delivery]
        if any("chat" not in record for _, record in pending):
            _save(state.journal, journal)
        live = bool(getattr(adapter, "_running", True) and getattr(adapter, "_http_session", None)
                    and getattr(adapter, "_bridge_port", None))
        if live and state.capabilities is None:
            groups, resolve = await asyncio.gather(_probe(adapter, "groups"), _probe(adapter, "resolve-lid", {}))
            state.capabilities = {"groups": groups, "resolveLid": resolve}
        state.started += 1
        started = state.started
        poll = await _post(adapter, "poll", {"capabilities": {
            "send": live, "mentions": live and bool(getattr(adapter, "_aira_bridge_mentions", False)),
            "groups": live and state.capabilities["groups"], "resolveLid": live and state.capabilities["resolveLid"],
        }})
        marks = _index(poll["chats"])
        state.requests = frozenset(chat for chat in poll.get("requests") or [] if isinstance(chat, str))
        now = time.monotonic()
        for (_, kind), queue in state.pending.items():
            if kind == "code":
                for item in queue:
                    # The first such poll to answer in time judges the code, however late its queue reaches it.
                    if item.marks is None and item.after < started and now < item.deadline:
                        item.marks = marks
        if marks != _marks():
            _save(_home() / "aira-agents-chats.json", poll["chats"])
        groups = {due.get("group") for due in poll["deliveries"]}
        for chat in poll["members"]:
            if chat in groups:
                continue
            try:
                await _members(adapter, chat)
            except Exception:
                continue
        for due in poll["deliveries"]:
            delivery, group = due["id"], due.get("group")
            if delivery in recovering:
                continue
            recovering.add(delivery)
            try:
                if group and not await _members(adapter, group):
                    continue
                await _deliver(adapter, state, journal, delivery, marks, group)
            except Exception:
                continue
