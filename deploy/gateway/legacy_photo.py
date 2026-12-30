"""Owner legacy Hermes v0.19.1 photo transport (installed as gateway/aira_legacy_photo.py).

The core owns admission and the one-time claim. This helper owns only the native
attempt and its evidence. No ordinary conversation fallback after an uncertain admission: an unanswered
message waits, and only an explicit pass releases it (docs/trd/system.md#while-the-legacy-photo-route-is-on).
"""
from __future__ import annotations

import asyncio
import base64
import contextvars
from contextlib import contextmanager
import hashlib
import hmac
import http.client
import json
import os
import re
import stat
import tempfile
import time
import weakref
from pathlib import Path
from urllib.parse import urlsplit

ROUTE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z")
PROFILE = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}\Z")
IDENTITY = re.compile(r"[A-Za-z0-9@._:+-]{1,256}\Z")
TOKEN = re.compile(r"[A-Za-z0-9._~+/-]{16,256}={0,2}\Z")
DIGEST = re.compile(r"[0-9a-f]{64}\Z")
CONFIG_KEYS = ("AIRA_PHOTO_ROUTE_ID", "AIRA_PHOTO_PROFILE", "AIRA_PHOTO_TOKEN_FILE")
MAX_TEXT = 32768
MAX_IMAGE = 5_000_000
MAX_STICKER = 500_000
MAX_DOCUMENT = 5 * 1024 * 1024
MAX_RESPONSE = 4 * ((MAX_DOCUMENT + 2) // 3) + 4096
MAX_JOURNAL = 8 * 1024 * 1024
MAX_EVENTS = 4096
MAX_PENDING = 64
RECOVERY_SECONDS = 600
HOLD_SECONDS = 22  # as long as the gateway retries an ordinary turn against an unreachable core
RETRY_SECONDS = 1
INLINE_SECONDS = 1  # the most one admission may hold the poll loop, and with it every chat
BEAT_SECONDS = 5
STOP_SECONDS = 5  # for what a gateway stop lets finish, and for each line; a stop takes at most 2.2 times this
POST_SECONDS = 5  # one attempt: a frozen core accepts the connection and never answers
FAILURE_LINE = "Sorry, I can't answer right now. Please try again in a moment."
RETENTION_SECONDS = 90 * 24 * 3600
IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png"}
DOCUMENT_TYPES = {"application/pdf": "report.pdf", "text/markdown": "report.md"}


def configured():
    return any(key in os.environ for key in CONFIG_KEYS)


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _bounded_text(value, limit=MAX_TEXT):
    return isinstance(value, str) and bool(value) and len(value.encode("utf-16-le")) // 2 <= limit


def _valid_text_receipts(value):
    return (isinstance(value, list) and 1 <= len(value) <= 32
            and all(isinstance(item, dict) and set(item) == {"nativeMid", "bubbleIndex", "textSha256"}
                    and _matches(IDENTITY, item["nativeMid"]) and not item["nativeMid"].startswith("portable-reminder-")
                    and type(item["bubbleIndex"]) is int and item["bubbleIndex"] == index
                    and _matches(DIGEST, item["textSha256"]) for index, item in enumerate(value))
            and len({item["nativeMid"] for item in value}) == len(value))


def _exact_native_text(adapter, bubbles):
    # Both pinned bridges formatOutgoingMessage before splitting. Bot mode
    # leaves the body unchanged; a self-chat prefix or unproven profile/limit
    # cannot authorize a hash of the submitted (rather than sent) text.
    try:
        from plugins.platforms.whatsapp.adapter import _wenv
        limit = _wenv("WHATSAPP_MAX_MESSAGE_LENGTH", "4096")
        return (_wenv("WHATSAPP_MODE", "self-chat") == "bot" and adapter._effective_reply_prefix() == ""
                and isinstance(limit, str) and re.fullmatch(r"[1-9][0-9]{0,8}", limit) is not None
                and all(len(bubble.encode("utf-16-le")) // 2 <= int(limit) for bubble in bubbles))
    except Exception:
        return False


# Scoped to the ordinary final send on the same task and adapter. Background
# tasks inherit context variables, so also require the originating task.
_ordinary = contextvars.ContextVar("aira_ordinary_receipt", default=None)
# ECMAScript WhiteSpace and LineTerminator for the core's String.trim().
_QUOTE_SPACE = "\t\n\v\f\r \u00a0\u1680" + "".join(chr(n) for n in range(0x2000, 0x200b)) + "\u2028\u2029\u202f\u205f\u3000\ufeff"


def _ordinary_route(config):
    return _evidence(config, [config["routeId"], config["profile"], config["port"]])


class OrdinaryPass:
    def __init__(self, helper, event, binding, config):
        self.helper = helper
        self.binding = dict(binding)
        self.route_key = _ordinary_route(config)
        self.event = weakref.ref(event)
        self.event_text = event.text

    @contextmanager
    def final_send(self, event, adapter, content):
        state = None
        try:
            binding = _binding(event, self.binding["profile"])
            bubbles = content.split("\n\u2063\n")
            if (self.event() is event and adapter is self.helper.adapter and event.text == self.event_text
                    and binding is not None
                    and self.helper._profile(event) == self.binding["profile"]
                    and {**binding, "routeId": self.binding["routeId"]} == self.binding
                    and 1 <= len(bubbles) <= 32 and all(b.strip() and "\u2063" not in b for b in bubbles)):
                state = OrdinarySend(self, adapter, content, bubbles)
        except Exception:
            pass
        token = _ordinary.set(state)
        try:
            yield
        finally:
            _ordinary.reset(token)


class OrdinarySend:
    def __init__(self, passed, adapter, content, bubbles):
        self.passed = passed
        self.adapter = adapter
        self.content = content
        self.bubbles = bubbles
        self.formatted = [adapter.format_message(bubble) for bubble in bubbles]
        self.task = asyncio.current_task()
        self.index = 0
        self.pending = False
        self.native_ids = set()

    def enter(self, content, chunks, idx, payload):
        index = self.index
        if (self.pending or index >= len(self.bubbles)
                or payload.get("chatId") != self.passed.binding["chat"]
                or payload.get("message") != self.formatted[index]
                # The quote adapter strips before clipping. Leading whitespace
                # could otherwise shift the native preview's 500th code point.
                or self.formatted[index] != self.formatted[index].lstrip().lstrip(_QUOTE_SPACE)
                or not _exact_native_text(self.adapter, [payload["message"]])):
            return False
        # The stock pin sends one formatted vector. Some owner paths send an
        # individual bubble. In either case reject extra splits or replacements.
        return ((content == self.content and idx == index and list(chunks) == self.formatted)
                or (content == self.bubbles[index] and idx == 0 and list(chunks) == [self.formatted[index]]))


def ordinary_attempt(adapter, content, chunks, idx, payload):
    """Reserve the observed ordinal before native entry. An uncertain entry fences retries."""
    state = _ordinary.get()
    if state is None or state.task is not asyncio.current_task() or state.adapter is not adapter:
        return None
    try:
        if state.enter(content, chunks, idx, payload):
            state.pending = True
            return state
    except Exception:
        pass
    state.pending = True
    return None


def ordinary_success(state, data):
    """The bridge proves that its sole successful native call used the submitted text."""
    if state is None:
        return
    try:
        mid = data.get("messageId")
        if (data.get("airaExactBotText") is not True or data.get("success") is not True
                or data.get("messageIds") != [mid] or not _matches(IDENTITY, mid)
                or mid.startswith("portable-reminder-") or mid in state.native_ids):
            return
        index = state.index
        native = state.formatted[index]
        def sha(value):
            return hashlib.sha256(value.encode("utf-8")).hexdigest()

        receipt = {**state.passed.binding, "bubbleIndex": index, "nativeMid": mid,
                   "sourceSha256": sha(state.bubbles[index]), "textSha256": sha(native),
                   "previewSha256": sha(native[:500].strip(_QUOTE_SPACE))}
        state.native_ids.add(mid)
        state.index += 1
        state.pending = False
        state.passed.helper.queue_ordinary_receipt(state.passed.route_key, receipt)
    except Exception:
        pass


def _unique(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate key")
        result[key] = value
    return result


def _read_private(path, limit):
    path = Path(path).absolute()
    if path.resolve(strict=False) != path:
        raise ValueError("indirect private file")
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o777 != 0o600:
            raise ValueError("invalid private file")
        data = handle.read(limit + 1)
    if len(data) > limit:
        raise ValueError("private file too large")
    return data


def _config():
    route, profile, token_file = (os.environ.get(key) for key in CONFIG_KEYS)
    url = urlsplit(os.environ.get("AIRA_CORE_URL", ""))
    if (not _matches(ROUTE, route) or not _matches(PROFILE, profile) or not token_file
            or Path(token_file).name.startswith(".env")
            or url.scheme != "http" or url.hostname not in ("127.0.0.1", "localhost")
            or not url.port or url.username or url.password or url.path not in ("", "/")
            or url.query or url.fragment):
        raise ValueError("invalid photo route")
    token = _read_private(token_file, 512).decode("ascii").strip()
    if not _matches(TOKEN, token):
        raise ValueError("invalid photo credential")
    return {"routeId": route, "profile": profile, "port": url.port, "token": token}


def _post(config, action, payload):
    limit = MAX_RESPONSE if action == "claim" else 65536
    connection = http.client.HTTPConnection("127.0.0.1", config["port"], timeout=POST_SECONDS)
    try:
        body = json.dumps(payload, ensure_ascii=False, allow_nan=False).encode("utf-8")
        if len(body) > 256 * 1024:
            return None
        connection.request("POST", "/v3/aira/photo/" + action, body, {
            "Content-Type": "application/json", "Authorization": "Bearer " + config["token"]})
        response = connection.getresponse()
        if response.status != 200:
            return None
        data = response.read(limit + 1)
        if len(data) > limit:
            return None
        return json.loads(data, object_pairs_hook=_unique)
    except (OSError, ValueError, http.client.HTTPException):
        return None
    finally:
        connection.close()


def _binding(event, profile):
    source = getattr(event, "source", None)
    raw = getattr(event, "raw_message", None)
    if source is None or not isinstance(raw, dict):
        return None
    platform = getattr(source.platform, "value", source.platform)
    chat, sender, mid, kind = source.chat_id, source.user_id, event.message_id, source.chat_type
    if (platform != "whatsapp" or kind not in ("dm", "group")
            or getattr(source, "user_id_alt", None) not in (None, sender)
            or getattr(source, "chat_id_alt", None) not in (None, chat)
            or getattr(event, "user_id", None) not in (None, sender)
            or getattr(source, "message_id", None) not in (None, mid)
            or not all(_matches(IDENTITY, item) for item in (chat, sender, mid))
            or raw.get("chatId") != chat or raw.get("senderId") != sender or raw.get("messageId") != mid
            or type(raw.get("isGroup")) is not bool or raw["isGroup"] != (kind == "group")):
        return None
    return {"schemaVersion": 3, "profile": profile, "platform": "whatsapp", "kind": kind,
            "chat": chat, "sender": sender, "mid": mid}


def _event_key(binding):
    # Route-independent tombstone prevents an owned event crossing generations.
    return hashlib.sha256(json.dumps([binding[key] for key in ("platform", "chat", "mid")],
                                     separators=(",", ":")).encode()).hexdigest()


def _chat_ids(event):
    """Every chat identity an event carries, bound or not."""
    source = getattr(event, "source", None)
    raw = getattr(event, "raw_message", None)
    values = [getattr(source, "chat_id", None), getattr(source, "chat_id_alt", None),
              raw.get("chatId") if isinstance(raw, dict) else None]
    return {value for value in values if _matches(IDENTITY, value)}


def _possible_keys(event):
    source = getattr(event, "source", None)
    raw = getattr(event, "raw_message", None)
    # Look up alternate native chat identities too, before declining a fresh
    # ambiguous binding. An already journaled event must never fall through.
    pairs = [(chat, mid)
             for chat in (getattr(source, "chat_id", None), getattr(source, "chat_id_alt", None))
             for mid in (getattr(event, "message_id", None), getattr(source, "message_id", None))]
    if isinstance(raw, dict):
        pairs.append((raw.get("chatId"), raw.get("messageId")))
    return {_event_key({"platform": "whatsapp", "chat": chat, "mid": mid})
            for chat, mid in pairs if _matches(IDENTITY, chat) and _matches(IDENTITY, mid)}


def _evidence(config, payload):
    # A keyed digest lets a matching redelivery restore forgotten ingress
    # evidence after restart without storing authored or quoted text.
    data = json.dumps(payload, ensure_ascii=True, sort_keys=True, separators=(",", ":")).encode()
    return hmac.new(config["token"].encode("ascii"), data, hashlib.sha256).hexdigest()


def _mention_ids(raw, name):
    values = raw.get(name)
    if not isinstance(values, list):
        return set()
    canonical = set()
    for value in values:
        if not isinstance(value, str) or not _matches(IDENTITY, value.strip()):
            continue
        # The bridge normalizes user:device@domain to user@device@domain.
        # Match only the same native user and domain, never a bare-ID alias.
        match = re.fullmatch(r"([A-Za-z0-9._+-]+)(?:[:@][0-9]+)?@(lid|s\.whatsapp\.net)", value.strip())
        if match:
            canonical.add(f"{match[1]}@{match[2]}")
    return canonical


def _stock_text(raw):
    """The pinned adapters' ordinary group mention normalization."""
    text = raw.get("body")
    if not isinstance(text, str):
        return None
    if raw.get("isGroup") is True:
        cleaned = text
        for bot in sorted(_mention_ids(raw, "botIds")):
            bare = bot.split("@", 1)[0]
            if bare:
                cleaned = re.sub(rf"@{re.escape(bare)}\b[,:\-]*\s*", "", cleaned)
        text = cleaned.strip() or text
    return text


def _authored_text(raw, text):
    if raw.get("body") != text:
        return None
    if raw.get("isGroup") is not True:
        return text
    cleaned = text
    # Only native mentionedJid evidence matching a bridge-owned bot identity
    # may remove an address. Stock's text-only mention heuristic is not proof.
    for bot in sorted(_mention_ids(raw, "botIds") & _mention_ids(raw, "mentionedIds")):
        bare = bot.split("@", 1)[0]
        if bare:
            cleaned = re.sub(rf"(?<!\S)@{re.escape(bare)}(?=$|\s|[,.!?;，。！？；]|[:\-](?=\s|$))[,:\-]*\s*",
                             "", cleaned)
    cleaned = cleaned.strip()
    # Reject embedded, unmatched or unverified mentions rather than allowing
    # the core to interpret a rewritten address as an operative request.
    if not cleaned or "@" in cleaned or cleaned != _stock_text(raw):
        return None
    return cleaned


def _ingress(event):
    raw = event.raw_message
    origin = raw.get("airaPhotoOrigin")
    receipt = raw.get("readReceiptKey")
    text, provenance = "", "unknown"
    if (isinstance(origin, dict) and origin.get("fromMe") is False and raw.get("fromOwner") is False
            and isinstance(receipt, dict) and receipt.get("fromMe") is False and receipt.get("id") == event.message_id):
        if origin.get("forwarded") is True:
            provenance = "forwarded"
        elif origin.get("forwarded") is False and origin.get("quoted") is True and origin.get("provenance") == "quoted":
            provenance = "quoted"
        elif origin.get("forwarded") is False and origin.get("provenance") == "transcript":
            provenance = "transcript"
        elif (origin.get("forwarded") is False and origin.get("provenance") == "authored"
                and raw.get("nativeType") in ("conversation", "extendedTextMessage")
                and type(origin.get("quoted")) is bool and origin["quoted"] is raw.get("hasQuotedMessage")
                and _bounded_text(origin.get("text"))):
            authored = _authored_text(raw, origin["text"])
            if authored is not None:
                text, provenance = authored, "authored"
    result = {"text": text, "provenance": provenance}
    # Native WhatsApp timestamps are seconds, sometimes encoded as a protobuf Long.
    # Never substitute arrival time: replay after a restored snapshot must not gain authority.
    stamp = raw.get("timestamp")
    if isinstance(stamp, str) and re.fullmatch(r"[0-9]{1,12}", stamp):
        stamp = int(stamp)
    elif isinstance(stamp, dict) and set(stamp) == {"low", "high", "unsigned"}:
        low, high = stamp["low"], stamp["high"]
        if type(low) is int and type(high) is int and type(stamp["unsigned"]) is bool and 0 <= high <= 1 and -2**31 <= low < 2**32:
            stamp = high * 2**32 + (low & 0xffffffff)
    if type(stamp) is int and 0 < stamp <= 4_102_444_800:
        result["eventAtMs"] = stamp * 1000
    if provenance == "authored" and origin["quoted"]:
        quoted = getattr(event, "reply_to_text", None)
        mid = getattr(event, "reply_to_message_id", None)
        if (_bounded_text(quoted) and isinstance(raw.get("quotedText"), str)
                and raw["quotedText"].strip() == quoted and _matches(IDENTITY, raw.get("quotedParticipant"))
                and mid == raw.get("quotedMessageId") and (mid is None or _matches(IDENTITY, mid))):
            result["quote"] = {"text": quoted, "ofAira": getattr(event, "reply_to_is_own_message", False) is True}
            if mid:
                result["quote"]["id"] = mid
    return result


def _manifest(value):
    if (not isinstance(value, dict) or set(value) != {"schemaVersion", "disposition", "phase", "deliveries"}
            or type(value["schemaVersion"]) is not int or value["schemaVersion"] != 3
            or value["disposition"] not in ("pass", "owned") or value["phase"] not in ("pending", "prepared", "final")
            or not isinstance(value["deliveries"], list) or len(value["deliveries"]) > 2):
        return None
    deliveries = value["deliveries"]
    for item in deliveries:
        if not isinstance(item, dict) or set(item) != {"id", "kind"} or not _matches(IDENTITY, item["id"]):
            return None
    kinds = [item["kind"] for item in deliveries]
    if len({item["id"] for item in deliveries}) != len(deliveries):
        return None
    if value["disposition"] == "pass":
        return value if value["phase"] == "final" and not deliveries else None
    allowed = {"pending": [[]], "prepared": [["image"]], "final": [[], ["text"], ["document"], ["text", "document"]]}
    return value if kinds in allowed[value["phase"]] else None


def _decoded_bytes(value, limit):
    encoded = value.get("base64")
    if not isinstance(encoded, str) or len(encoded) > 4 * ((limit + 2) // 3) or not _matches(DIGEST, value.get("sha256")):
        return None
    try:
        data = base64.b64decode(encoded, validate=True)
        if (not 0 < len(data) <= limit or base64.b64encode(data).decode("ascii") != encoded
                or hashlib.sha256(data).hexdigest() != value["sha256"]):
            return None
    except (ValueError, UnicodeError):
        return None
    return data


def _claimed(value, item, chunk_limit, allow_sticker=False):
    if (not isinstance(value, dict) or set(value) != {"schemaVersion", "delivery"}
            or type(value["schemaVersion"]) is not int or value["schemaVersion"] != 3):
        return None
    delivery = value["delivery"]
    if not isinstance(delivery, dict) or any(delivery.get(key) != item[key] for key in ("id", "kind")):
        return None
    if item["kind"] == "text":
        bubbles = delivery.get("bubbles")
        fields = {"id", "kind", "bubbles"}
        if (set(delivery) != fields and (not allow_sticker or set(delivery) != fields | {"sticker"})
                or not isinstance(bubbles, list) or not 1 <= len(bubbles) <= 32
                or not all(_bounded_text(line, chunk_limit) and line.strip()
                           for line in bubbles) or sum(len(line.encode("utf-16-le")) // 2 for line in bubbles) > MAX_TEXT):
            return None
        data = None
        if "sticker" in delivery:
            sticker = delivery["sticker"]
            if not isinstance(sticker, dict) or set(sticker) != {"sha256", "base64"}:
                return None
            data = _decoded_bytes(sticker, MAX_STICKER)
            if data is None or data[:4] != b"RIFF" or data[8:12] != b"WEBP":
                return None
        return bubbles, data
    mime = delivery.get("mime")
    if item["kind"] == "image":
        if not isinstance(mime, str) or mime not in IMAGE_TYPES or set(delivery) != {"id", "kind", "mime", "sha256", "base64"}:
            return None
        filename, limit = "photo" + IMAGE_TYPES[mime], MAX_IMAGE
    else:
        if (not isinstance(mime, str) or mime not in DOCUMENT_TYPES or delivery.get("filename") != DOCUMENT_TYPES[mime]
                or set(delivery) != {"id", "kind", "mime", "sha256", "base64", "filename"}):
            return None
        filename, limit = DOCUMENT_TYPES[mime], MAX_DOCUMENT
    data = _decoded_bytes(delivery, limit)
    if data is None:
        return None
    try:
        if mime == "image/png" and not data.startswith(b"\x89PNG\r\n\x1a\n"):
            return None
        if mime == "image/jpeg" and not data.startswith(b"\xff\xd8\xff"):
            return None
        if mime == "application/pdf" and not data.startswith(b"%PDF-"):
            return None
        if mime == "text/markdown" and "\x00" in data.decode("utf-8"):
            return None
    except (ValueError, UnicodeError):
        return None
    return filename, data


class LegacyPhoto:
    """One selected adapter. Journal contains only opaque event bindings and effect evidence."""

    ordinary_attempt = staticmethod(ordinary_attempt)
    ordinary_success = staticmethod(ordinary_success)

    def __init__(self, adapter, home, compatible=lambda: True, *, configuration=_config, active=configured, ingress=_ingress,
                 preflight=None):
        self.adapter = adapter
        self.home = Path(home).absolute()
        self.path = self.home / "aira-photo-journal.json"
        self.ready = {}
        self.ingress = {}
        self.admitting = set()
        self.compatible = compatible
        self.configuration = configuration
        self.active = active
        self.ingress_evidence = ingress
        self.preflight = preflight
        self.task = None
        self.records = None
        self.receipt_tasks = set()
        # Waiting messages by chat, in arrival order. An item leaves only when its outcome is complete.
        # Event text stays in memory only.
        self.held = {}
        self.drains = {}
        self.outcomes = {}  # by chat: the dispatch or line in progress
        self.lines = set()  # every line being sent
        self.told = {}  # by chat: when its last line started; it covers what had arrived by then
        self.inline = None  # the message the poll loop is waiting on
        self.stopping = False
        self.seen = {}  # held or released, oldest first, by message number: a redelivery is consumed
        self.number = 0
        self.beat = None

    def queue_ordinary_receipt(self, route_key, receipt):
        if len(self.receipt_tasks) >= MAX_PENDING:
            return

        def post():
            config = self.configuration()
            if hmac.compare_digest(route_key, _ordinary_route(config)):
                return _post(config, "ordinary-text-receipt", receipt)

        async def report():
            try:
                for _ in range(2):
                    response = await asyncio.to_thread(post)
                    if response is not None:
                        break
            except Exception:
                pass

        task = asyncio.create_task(report())
        self.receipt_tasks.add(task)
        task.add_done_callback(self.receipt_tasks.discard)

    def _load(self):
        if self.records is None:
            try:
                records = json.loads(_read_private(self.path, MAX_JOURNAL), object_pairs_hook=_unique)
            except FileNotFoundError:
                records = {}
            if not isinstance(records, dict) or len(records) > MAX_EVENTS:
                raise ValueError("invalid photo journal")
            for key, record in records.items():
                if (not _matches(DIGEST, key) or not isinstance(record, dict) or type(record.get("created")) is not int
                        or set(record) not in ({"created"}, {"created", "binding", "attempts", "final", "owned", "imageAllowed", "evidence"})):
                    raise ValueError("invalid photo journal record")
                if "binding" in record:
                    if any(type(record[field]) is not bool for field in ("final", "owned", "imageAllowed")):
                        raise ValueError("invalid photo journal state")
                    if not _matches(DIGEST, record["evidence"]):
                        raise ValueError("invalid photo journal evidence")
                    binding = record["binding"]
                    if (not isinstance(binding, dict) or set(binding) != {"schemaVersion", "routeId", "profile", "platform", "kind", "chat", "sender", "mid"}
                            or binding["schemaVersion"] != 3 or binding["platform"] != "whatsapp" or binding["kind"] not in ("dm", "group")
                            or not _matches(ROUTE, binding["routeId"]) or not _matches(PROFILE, binding["profile"])
                            or not all(_matches(IDENTITY, binding[k]) for k in ("chat", "sender", "mid")) or _event_key(binding) != key
                            or not isinstance(record["attempts"], dict) or len(record["attempts"]) > 3):
                        raise ValueError("invalid photo journal binding")
                    for item_id, attempt in record["attempts"].items():
                        if (not _matches(IDENTITY, item_id) or not isinstance(attempt, dict)
                                or set(attempt) - {"kind", "outcome", "nativeId", "textReceipts", "acked"} or attempt.get("kind") not in ("image", "text", "document")
                                or attempt.get("outcome") not in ("failed", "unknown", "confirmed")
                                or type(attempt.get("acked")) is not bool or ("nativeId" in attempt and (attempt["outcome"] != "confirmed" or not _matches(IDENTITY, attempt["nativeId"])))
                                or ("textReceipts" in attempt and (attempt["kind"] != "text" or attempt["outcome"] != "confirmed"
                                    or "nativeId" in attempt or not _valid_text_receipts(attempt["textReceipts"])))):
                            raise ValueError("invalid photo journal attempt")
            if sum("binding" in record for record in records.values()) > MAX_PENDING:
                raise ValueError("too many pending photo events")
            self.records = records
        return self.records

    def _save(self):
        data = json.dumps(self.records, separators=(",", ":"), ensure_ascii=True).encode()
        if len(data) > MAX_JOURNAL or len(self.records) > MAX_EVENTS:
            raise ValueError("photo journal full")
        info = self.home.stat(follow_symlinks=False)
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o022
                or self.home.resolve() != self.home):
            raise ValueError("invalid private journal directory")
        fd, path = tempfile.mkstemp(prefix=".aira-photo-", dir=self.home)
        try:
            with os.fdopen(fd, "wb") as handle:
                handle.write(data)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(path, self.path)
            directory = os.open(self.home, os.O_DIRECTORY | os.O_RDONLY)
            try:
                os.fsync(directory)
            finally:
                os.close(directory)
        finally:
            if os.path.exists(path):
                os.unlink(path)

    def _finish(self, key):
        self.records[key] = {"created": self.records[key]["created"]}
        self._save()
        self.ready.pop(key, None)
        self.ingress.pop(key, None)

    def _home_profile(self):
        return self.home.name if self.home.parent.name == "profiles" else "default"

    def _profile(self, event):
        source_profile = getattr(event.source, "profile", None)
        home_profile = self._home_profile()
        if source_profile not in (None, "", home_profile):
            raise ValueError("foreign routed profile")
        return home_profile

    def _remember_redelivery(self, event, record):
        if record.get("owned") is not False or record["attempts"]:
            return
        config = self.configuration()
        binding = _binding(event, self._profile(event))
        if binding is None or config["profile"] != binding["profile"]:
            return
        binding["routeId"] = config["routeId"]
        if (binding != record["binding"] or not self.compatible()
                or self.adapter._is_sender_authorized(binding["sender"], binding["kind"], binding["chat"]) is not True):
            return
        payload = {**binding, **self.ingress_evidence(event)}
        if hmac.compare_digest(record["evidence"], _evidence(config, payload)):
            self.ingress[_event_key(binding)] = payload

    async def _admit(self, config, payload):
        return _manifest(await asyncio.to_thread(_post, config, "ingress", payload))

    def _settle(self, item, response):
        """Record the core's decision. True only for a pass: Hermes may then have the event."""
        key, event, payload, config = item["key"], item["event"], item["payload"], item["config"]
        if response["disposition"] != "pass":
            self.records[key]["owned"] = True
            self.records[key]["final"] = response["phase"] == "final"
            self._save()
            self.ready[key] = response
            self.ingress.pop(key, None)
            return False
        del self.records[key]
        self.ingress.pop(key, None)
        self._save()
        if (self.configuration is _config and payload["provenance"] == "authored"
                and getattr(event, "_aira_ordinary_unmodified", False)):
            try:
                event._aira_ordinary_pass = OrdinaryPass(self, event, item["binding"], config)
            except Exception:
                pass  # receipt bookkeeping cannot consume an explicit pass
        return True

    def _remember(self, keys):
        """Keep the last MAX_EVENTS messages. One message may have several keys."""
        if not all(self.seen.get(key) == self.number for key in keys):
            self.number += 1
        for key in keys:
            self.seen.pop(key, None)
            self.seen[key] = self.number
        waiting = None
        while self.seen:
            key, number = next(iter(self.seen.items()))
            if number > self.number - MAX_EVENTS:
                break
            if waiting is None:
                waiting = {key for queue in self.held.values() for item in queue for key in item["keys"]}
            if key in waiting:
                break
            del self.seen[key]

    def _authorized(self, event):
        try:
            source = event.source
            return self.adapter._is_sender_authorized(source.user_id, source.chat_type, source.chat_id) is True
        except Exception:
            return False

    def _answerable(self, event):
        """Whether a line may answer this event: a member's own message from an authorized sender."""
        try:
            source, raw = event.source, event.raw_message
            receipt = raw.get("readReceiptKey")
            return (not getattr(event, "internal", False) and not getattr(source, "is_bot", False)
                    and raw.get("fromOwner") is not True
                    and not (isinstance(receipt, dict) and receipt.get("fromMe") is True)
                    and self._authorized(event))
        except Exception:
            return False

    def _queue_of(self, chats):
        """The waiting queue of a chat, under any identity that it or its messages carry."""
        for chat, queue in self.held.items():
            if chat in chats or any(chats & item["chats"] for item in queue):
                return chat
        return None

    def _item(self, event, **fields):
        item = {"event": event, "chats": _chat_ids(event), "keys": _possible_keys(event), "arrived": time.monotonic(),
                "chat": getattr(event.source, "chat_id", None), "mid": getattr(event, "message_id", None),
                "payload": None, "attempt": None}
        item.update(fields)
        item.setdefault("answerable", self._answerable(event))
        return item

    def _hold(self, queue, item):
        self._remember(item["keys"])
        self.held.setdefault(queue, []).append(item)
        if queue not in self.drains:
            self._start_drain(queue)

    def _start_drain(self, queue):
        task = self.drains[queue] = asyncio.create_task(self._drain(queue))
        task.add_done_callback(lambda done: self._drained(queue, done))

    def _drained(self, queue, task):
        """However a drain ends, it does not stay registered. A stop takes the queues itself."""
        ended = not task.cancelled()  # only a stop or the end of the loop cancels a drain
        if ended:
            task.exception()
        if self.stopping or self.drains.get(queue) is not task:
            return
        del self.drains[queue]
        if not ended:
            return  # the next message of the chat starts a drain again
        if self.held[queue]:
            self._start_drain(queue)
        else:
            del self.held[queue]

    async def _resolve(self, item):
        """Repeat the identical ingress until the core decides or the gateway would have given up."""
        if item["payload"] is None:
            return "release"  # needs no decision of the core; it only had to keep its place
        while True:
            attempt = item["attempt"]
            if attempt is None:
                if self.stopping:
                    return None
                # Too late to ask here. Recovery still sends the ingress, so a photo request is not lost.
                if time.monotonic() >= item["deadline"]:
                    return "unanswered"
                attempt = item["attempt"] = asyncio.create_task(self._admit(item["config"], item["payload"]))
            await asyncio.wait({attempt})  # a cancelled ask is no answer, and must not cancel the drain
            response = None if attempt.cancelled() else attempt.result()
            item["attempt"] = None  # until here a stop that cancels this drain can still find the answer
            if response is not None:
                if response["disposition"] == "pass":
                    if self.stopping:
                        return None
                    if time.monotonic() >= item["deadline"]:
                        self._finish(item["key"])
                        return "unanswered"
                return "release" if self._settle(item, response) else "owned"
            await asyncio.sleep(max(0, min(RETRY_SECONDS, item["deadline"] - time.monotonic())))

    async def _release(self, item):
        """Hand a waiting event to the stock dispatch that follows the patched poll loop's consume()."""
        event = item["event"]
        # A passed message is checked again. One that never asked the core meets the runner's own check.
        if item["payload"] is not None:
            binding = item["binding"]
            if self.adapter._is_sender_authorized(binding["sender"], binding["kind"], binding["chat"]) is not True:
                return
        kind = getattr(event, "message_type", None)
        if getattr(kind, "value", kind) == "text" and getattr(self.adapter, "_text_batch_delay_seconds", 0) > 0:
            self.adapter._enqueue_text_event(event)
        else:
            await self.adapter.handle_message(event)

    async def _line(self, chat, mid):
        """The gateway's own line for an unreachable core. Plain text, never the photo sender. Never raises."""
        started = time.monotonic()

        async def send():
            try:
                try:
                    from brain import failure
                    line = failure.for_exception(TimeoutError())
                except Exception:
                    line = FAILURE_LINE
                await self.adapter.send(chat, line, reply_to=mid)
            except Exception:
                pass
            self.told[chat] = max(started, self.told.get(chat, started))

        task = asyncio.create_task(send())
        self.lines.add(task)
        task.add_done_callback(lambda done: (self.lines.discard(done), done.cancelled() or done.exception()))
        done, _ = await asyncio.wait({task}, timeout=STOP_SECONDS)
        if not done:
            task.cancel()

    def _unanswered(self, item):
        """No line has been sent since this message arrived, and it may have one."""
        return item["answerable"] and self.told.get(item["chat"], 0) <= item["arrived"]

    def _done(self, queue, item):
        items = self.held.get(queue)
        if items and items[0] is item:
            items.pop(0)
            self.admitting.discard(item.get("key"))

    async def _outcome(self, queue, item, result):
        """Its own task, which a stop lets finish. The item leaves its queue only when this completes."""
        if result == "release":
            await self._release(item)
        elif result == "unanswered" and self._unanswered(item):
            await self._line(item["chat"], item["mid"])
        self._done(queue, item)
        if self.outcomes.get(queue) is asyncio.current_task():
            del self.outcomes[queue]

    async def _drain(self, queue):
        while self.held[queue] and not self.stopping:
            item = self.held[queue][0]
            task = self.outcomes.get(queue)
            if task is None:
                try:
                    result = await self._resolve(item)
                except Exception:
                    result = "unanswered"
                if result == "owned":
                    self._done(queue, item)
                    continue
                if self.stopping:
                    return
                task = self.outcomes[queue] = asyncio.create_task(self._outcome(queue, item, result))
            await asyncio.wait({task})  # never raises, whatever ended the dispatch or the line
            failed = task.cancelled() or task.exception() is not None
            if self.stopping:
                return  # what did not complete stays queued, and the stop reports it
            if failed:
                # It counts as not released.
                self.outcomes.pop(queue, None)
                self._done(queue, item)
                if item["answerable"]:
                    await self._line(item["chat"], item["mid"])

    async def refuse(self, event):
        """An event that the poll loop takes while the gateway stops reaches no one: say so."""
        try:
            keys = _possible_keys(event)
            if (self.configuration is not _config or not self.active() or not self._answerable(event)
                    or any(key in self.seen or key in self._load() for key in keys)):
                return
            self._remember(keys)
            await self._line(event.source.chat_id, event.message_id)
        except Exception:
            pass

    async def handle(self, event):
        """True means consume; False leaves the original Hermes path unchanged."""
        consumed = await self._admission(event)
        if consumed or self.configuration is not _config:
            return consumed
        # One place for every way to decline: while its chat waits, an event queues behind, whatever it is.
        queue = self._queue_of(_chat_ids(event))
        if queue is not None:
            self._hold(queue, self._item(event))
            return True
        # Released now: never offered again. A sender without authority keeps the runner's pairing path on a repeat.
        if self.active() and self._authorized(event):
            self._remember(_possible_keys(event))
        return False

    async def _admission(self, event):
        active = self.active()
        try:
            records = self._load()
            for key in _possible_keys(event):
                if active and key in self.seen and key not in records:
                    return True
                if key in records:
                    if active and key not in self.admitting:
                        self._remember_redelivery(event, records[key])
                    return True
            if not active:
                return False
            profile = self._profile(event)
            binding = _binding(event, profile)
            if binding is None:
                # Nothing was admitted to v3. Preserve stock alias/merged-event
                # admission without a photo grant, after checking all tombstones.
                return False
            key = _event_key(binding)
            raw = event.raw_message
            receipt = raw.get("readReceiptKey")
            if (getattr(event, "internal", False) or getattr(event.source, "is_bot", False)
                    or raw.get("fromOwner") is True or (isinstance(receipt, dict) and receipt.get("fromMe") is True)
                    or binding["chat"].endswith(("@broadcast", "@newsletter"))):
                return False
            # Preserve the original unauthorized-DM pairing and group refusal path.
            authorized = self.adapter._is_sender_authorized(binding["sender"], binding["kind"], binding["chat"])
            if authorized is not True or not self.compatible():
                return False  # let the original runner admit or invoke its pre-dispatch hook
            config = self.configuration()
            if config["profile"] != profile:
                return True
            binding["routeId"] = config["routeId"]
            for old, record in list(records.items()):
                if "binding" not in record and record["created"] < time.time() - RETENTION_SECONDS:
                    del records[old]
            if len(records) >= MAX_EVENTS or sum("binding" in record for record in records.values()) >= MAX_PENDING:
                # No durable admission fence can be allocated. Do not attempt
                # v3 at all; ordinary paired core ingress cannot grant a photo.
                return False
            if self.preflight is not None:
                gate = self.preflight(event)
                if gate == "skip":
                    return True  # the existing runner hook already owns this event
                if gate != "eligible" or _binding(event, profile) != {k:v for k,v in binding.items() if k != "routeId"}:
                    return False
            payload = {**binding, **self.ingress_evidence(event)}
            records[key] = {"created": int(time.time()), "binding": binding, "attempts": {},
                            "final": False, "owned": False, "imageAllowed": payload["provenance"] == "authored",
                            "evidence": _evidence(config, payload)}
            self._save()  # durable before asking core to own this event
            self.ingress[key] = payload
            self.admitting.add(key)
            item = self._item(event, key=key, binding=binding, config=config, payload=payload, chat=binding["chat"],
                              mid=binding["mid"], answerable=True, deadline=time.monotonic() + HOLD_SECONDS)
            held = False
            try:
                queue = self._queue_of(item["chats"])
                if queue is None:
                    queue = binding["chat"]
                    item["attempt"] = asyncio.create_task(self._admit(config, payload))
                    # A core already known to be silent gets no more of the poll loop's time.
                    if self.configuration is _config:
                        self.inline = item
                        await asyncio.wait({item["attempt"]}, timeout=0 if self.held else INLINE_SECONDS)
                        if self.stopping or self.inline is not item:
                            return True  # the stop records the answer or reports the message
                        self.inline = None
                    else:
                        await item["attempt"]  # a standalone route cannot take the event back later
                    if item["attempt"].done() and item["attempt"].result() is not None:
                        return not self._settle(item, item["attempt"].result())
                if self.configuration is _config:
                    self._remember(item["keys"])
                    self._hold(queue, item)
                    held = True
                return True
            finally:
                if not held:
                    self.admitting.discard(key)
        except Exception:
            # No exception or malformed response is authority to run the old photo sender.
            return active or self.path.exists()

    async def _ack(self, config, binding, item_id, attempt):
        payload = {**binding, "id": item_id, "outcome": attempt["outcome"]}
        if "nativeId" in attempt:
            payload["nativeId"] = attempt["nativeId"]
        if "textReceipts" in attempt:
            payload["textReceipts"] = attempt["textReceipts"]
        response = await asyncio.to_thread(_post, config, "ack", payload)
        if (isinstance(response, dict) and set(response) == {"schemaVersion", "accepted"}
                and type(response["schemaVersion"]) is int and response["schemaVersion"] == 3 and response["accepted"] is True):
            attempt["acked"] = True
            self._save()

    async def _native(self, binding, item, payload):
        chat = binding["chat"]
        if item["kind"] == "text":
            bubbles, sticker = payload
            exact_text = _exact_native_text(self.adapter, bubbles)
            receipts = []
            for index, bubble in enumerate(bubbles):
                result = await self.adapter._aira_photo_send_bubble(chat, bubble)
                if result is None:  # private adapter contract: definite pre-native refusal
                    return ("failed" if index == 0 else "unknown"), None
                native_id = getattr(result, "message_id", None)
                if (getattr(result, "success", False) is not True or not _matches(IDENTITY, native_id)
                        or native_id.startswith("portable-reminder-") or any(r["nativeMid"] == native_id for r in receipts)):
                    return "unknown", None
                receipts.append({"nativeMid": native_id, "bubbleIndex": index,
                                 "textSha256": hashlib.sha256(bubble.encode("utf-8")).hexdigest()})
            if sticker is None:
                return "confirmed", receipts if exact_text and _exact_native_text(self.adapter, bubbles) else None
            # The installed sticker-media-type patch recognizes this exact directory and extension.
            filename, data = "stickers/selected.webp", sticker
        else:
            filename, data = payload
        # After text, even a definite pre-native sticker refusal is a partial delivery.
        refused = "unknown" if item["kind"] == "text" else "failed"
        try:
            temporary = tempfile.TemporaryDirectory(prefix="aira-photo-")
        except OSError:
            return refused, None
        with temporary as directory:
            path = Path(directory) / filename
            try:
                if item["kind"] == "text":
                    path.parent.mkdir(mode=0o700)
                fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                with os.fdopen(fd, "wb") as handle:
                    handle.write(data)
            except OSError:
                return refused, None
            if item["kind"] in ("image", "text"):
                result = await self.adapter.send_image_file(chat, str(path))
            else:
                result = await self.adapter.send_document(chat, str(path), file_name=filename)
        native_id = getattr(result, "message_id", None)
        raw_response = getattr(result, "raw_response", None)
        if (getattr(result, "success", False) is True and _matches(IDENTITY, native_id)
                and not (isinstance(raw_response, dict) and raw_response.get("success") is False)):
            if item["kind"] == "image":
                return "confirmed", native_id
            if item["kind"] == "text" and exact_text and _exact_native_text(self.adapter, bubbles):
                return "confirmed", receipts
            return "confirmed", None
        return "unknown", None

    async def _deliver(self, config, record, item):
        binding, item_id = record["binding"], item["id"]
        attempts = record["attempts"]
        if item_id in attempts or any(attempt["kind"] == item["kind"] for attempt in attempts.values()):
            return
        if item["kind"] == "image" and (not record["imageAllowed"] or record["final"]):
            return
        if (self.configuration() != config or not self.compatible()
                or self.adapter._is_sender_authorized(binding["sender"], binding["kind"], binding["chat"]) is not True):
            return
        # Write the uncertainty fence BEFORE the claim; a lost claim or process death never resends.
        attempt = {"kind": item["kind"], "outcome": "unknown", "acked": False}
        attempts[item_id] = attempt
        self._save()
        response = await asyncio.to_thread(_post, config, "claim", {**binding, "id": item_id})
        try:
            payload = _claimed(response, item, min(4095, self.adapter._outgoing_chunk_limit()),
                               allow_sticker=self.configuration is _config)
            current = self.configuration()
            allowed = (current == config and self.compatible()
                       and self.adapter._is_sender_authorized(binding["sender"], binding["kind"], binding["chat"]) is True)
        except Exception:
            payload, allowed = None, False
        if payload is None or not allowed:
            attempt["outcome"] = "failed"
        else:
            try:
                outcome, evidence = await self._native(binding, item, payload)
                attempt["outcome"] = outcome
                if evidence is not None:
                    attempt["textReceipts" if item["kind"] == "text" else "nativeId"] = evidence
            except Exception:
                attempt["outcome"] = "unknown"
        self._save()
        await self._ack(config, binding, item_id, attempt)

    async def advance(self):
        """Recover each outstanding event, once per pass, without blocking bridge polling."""
        if not self.active():
            return
        try:
            config = self.configuration()
            records = self._load()
            if config["profile"] != self._home_profile() or not self.compatible():
                return
        except Exception:
            return
        for key, record in list(records.items()):
            if "binding" not in record or key in self.admitting:
                continue
            binding = record["binding"]
            try:
                if record["created"] < time.time() - RECOVERY_SECONDS:
                    self._finish(key)
                    continue
                if binding["routeId"] != config["routeId"] or binding["profile"] != config["profile"]:
                    continue
                for item_id, attempt in record["attempts"].items():
                    if not attempt["acked"]:
                        await self._ack(config, binding, item_id, attempt)
                manifest = self.ready.pop(key, None)
                if manifest is None:
                    manifest = _manifest(await asyncio.to_thread(_post, config, "resume", binding))
                    if (manifest is None and key in self.ingress
                            and self.adapter._is_sender_authorized(binding["sender"], binding["kind"], binding["chat"]) is True
                            and hmac.compare_digest(record["evidence"], _evidence(config, self.ingress[key]))):
                        manifest = _manifest(await asyncio.to_thread(_post, config, "ingress", self.ingress[key]))
                if manifest is None:
                    continue
                self.ingress.pop(key, None)
                if manifest["disposition"] == "pass":
                    # This is a recovery, not the original explicit pass. No legacy fallthrough.
                    if not record["owned"]:
                        self._finish(key)
                    continue
                if record["final"] and manifest["phase"] != "final":
                    continue
                final = manifest["phase"] == "final"
                if not record["owned"] or record["final"] != final:
                    record["owned"] = True
                    record["final"] = final
                    self._save()
                for item in manifest["deliveries"]:
                    await self._deliver(config, record, item)
                if (manifest["phase"] == "final"
                        and all(record["attempts"].get(item["id"], {}).get("acked") for item in manifest["deliveries"])
                        and all(attempt["acked"] for attempt in record["attempts"].values())):
                    self._finish(key)
            except Exception:
                continue

    async def _run(self):
        while True:
            await self.advance()
            await asyncio.sleep(1)

    def _write_beat(self):
        """Evidence for the deploy that a helper which holds messages is running this route now."""
        try:
            if self.configuration is not _config or not self.active() or not self.compatible():
                return
            config = self.configuration()
            self._load()
            if config["profile"] != self._home_profile():
                return
            target = Path(os.environ["AIRA_PHOTO_TOKEN_FILE"]).absolute().parent / "gateway-helper.json"
            fd, path = tempfile.mkstemp(prefix=".aira-helper-", dir=target.parent)
            try:
                with os.fdopen(fd, "w") as handle:
                    os.fchmod(handle.fileno(), 0o644)  # no secret: the deploy must be able to read it
                    json.dump({"schemaVersion": 1, "routeId": config["routeId"], "profile": config["profile"]}, handle)
                os.replace(path, target)
            finally:
                if os.path.exists(path):
                    os.unlink(path)
        except Exception:
            pass  # no evidence: the deploy keeps deferring

    async def _beat(self):
        # Its own task: a long native delivery must not look like a stopped helper.
        written = None
        while True:
            if written is None or time.monotonic() - written >= BEAT_SECONDS:
                self._write_beat()
                written = time.monotonic()
            await asyncio.sleep(min(1, BEAT_SECONDS))

    def start(self):
        if (self.active() or self.path.exists()) and not getattr(self.adapter, "_shutting_down", False):
            self.stopping = False
            if self.task is None or self.task.done():
                self.task = asyncio.create_task(self._run())
            if self.beat is None or self.beat.done():
                self.beat = asyncio.create_task(self._beat())

    def _owned_meanwhile(self, item):
        """Record an `owned` answer that nothing took before the stop."""
        try:
            answer = item["attempt"].result() if item["attempt"] is not None and item["attempt"].done() else None
            return answer is not None and answer["disposition"] == "owned" and not self._settle(item, answer)
        except BaseException:
            return False

    async def stop(self):
        """At most STOP_SECONDS to finish, a fifth of it to cancel and STOP_SECONDS to report."""
        async def wait(tasks, seconds):
            if tasks:
                await asyncio.wait(tasks, timeout=seconds)

        self.stopping = True
        workers = [task for task in (self.task, self.beat) if task is not None]
        for task in workers:
            task.cancel()
        self.task = self.beat = None
        # The bridge is still up here. First let what has started finish: an answer is recorded, and a dispatch or a
        # line is not reported as well.
        waiting = [item for queue in self.held.values() for item in queue]
        asks = [item["attempt"] for item in (*waiting, self.inline) if item is not None and item["attempt"] is not None]
        await wait([*asks, *self.drains.values(), *self.outcomes.values(), *self.lines], STOP_SECONDS)
        cut = [*self.drains.values(), *self.outcomes.values()]
        # Whatever a cancelled dispatch still does, its message counts as not released.
        held, self.held, self.drains, self.outcomes = self.held, {}, {}, {}
        for task in cut:
            task.cancel()
        # An answer that is due now still counts. What ignores the cancellation is left behind.
        await wait([*workers, *cut, *(task for task in asks if not task.done())], STOP_SECONDS / 5)
        if self.inline is not None:
            held[None], self.inline = [self.inline], None
        last = []
        for queue in held.values():
            for item in queue:
                self.admitting.discard(item.get("key"))
            unsent = [item for item in queue if not self._owned_meanwhile(item) and self._unanswered(item)]
            if unsent:
                last.append(asyncio.create_task(self._line(unsent[-1]["chat"], unsent[-1]["mid"])))
        deadline = time.monotonic() + STOP_SECONDS
        while time.monotonic() < deadline:  # and the lines for events that arrive meanwhile
            pending = [task for task in (*last, *self.lines, *self.receipt_tasks) if not task.done()]
            if not pending:
                break
            await asyncio.wait(pending, timeout=max(0, deadline - time.monotonic()))


def _owner_runner(adapter):
    handler = getattr(adapter, "_message_handler", None)
    runner = getattr(handler, "__self__", None)
    if runner is not None and callable(getattr(runner, "_aira_photo_preflight", None)):
        return runner
    return None


def _owner_preflight(adapter, event):
    runner = _owner_runner(adapter)
    # Keep plugin subprocess/session context isolated from the adapter's poll task.
    try:
        return contextvars.copy_context().run(runner._aira_photo_preflight, event) if runner else "defer"
    except Exception:
        return "defer"


def _instance(adapter):
    helper = getattr(adapter, "_aira_photo_helper", None)
    if helper is None:
        from hermes_constants import get_hermes_home
        helper = adapter._aira_photo_helper = LegacyPhoto(adapter, get_hermes_home(),
            lambda: _owner_runner(adapter) is not None, preflight=lambda event: _owner_preflight(adapter, event))
    return helper


async def consume(adapter, event):
    helper = None
    try:
        helper = _instance(adapter)
        if getattr(adapter, "_shutting_down", False):
            await helper.refuse(event)
            return configured() or helper.path.exists()
        result = await helper.handle(event)
        helper.start()
        return result
    except Exception:
        return configured() or (helper is not None and helper.path.exists())


def start(adapter):
    _instance(adapter).start()
