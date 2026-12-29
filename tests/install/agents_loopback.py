"""Run the adapter against a temporary AIRA gateway. The only send target is the list below."""
import asyncio
from contextlib import asynccontextmanager
from http.client import HTTPConnection
import json
import os
import time
from types import SimpleNamespace
from unittest.mock import patch
from urllib.parse import urlsplit

from deploy.gateway import aira_agents as agents
from deploy.gateway.tests.test_agents import message


class Loopback:
    """The HTTP subset the adapter uses, so CI needs only the standard library."""

    @asynccontextmanager
    async def post(self, url, **options):
        target = urlsplit(url)
        assert target.hostname == "127.0.0.1"
        assert target.port == urlsplit(os.environ["AIRA_CORE_URL"]).port
        assert target.path.startswith("/v1/aira/agents/")
        conn = HTTPConnection("127.0.0.1", target.port, timeout=options["timeout"])
        try:
            conn.request("POST", target.path, body=json.dumps(options["json"]),
                         headers={"Content-Type": "application/json", **options["headers"]})
            response = conn.getresponse()

            async def data():
                return json.loads(response.read())

            yield SimpleNamespace(status=response.status, json=data)
        finally:
            conn.close()


async def run():
    sent = []

    async def bridge(adapter, route, body):
        assert route == "send" and body["chatId"] == "fixture@lid"
        sent.append(body["message"])
        return {"messageId": "native-" + str(len(sent))}

    adapter = SimpleNamespace(_http_session=Loopback(), _bridge_port=1, _running=True,
                              _is_sender_authorized=lambda *_: True)
    state = agents._state(adapter)
    state.capabilities = {"groups": False, "resolveLid": False}
    with patch.object(agents, "_bridge", bridge):
        try:
            await agents.poll_once(adapter)
            assert len(sent) == 1
            assert "1. Yes, send it" in sent[0] and "2. No, cancel" in sent[0]
            # Keep ordinary conversation flowing while a decision is pending.
            normal = message("2 pm works", chat="fixture@lid", mid="ordinary")
            normal.update(senderId=normal["chatId"], timestamp=int(time.time()), quotedText="")
            assert await agents.before_hermes(adapter, [normal]) == [normal]
            # A clock adjustment can move wall time backwards during a fixed sleep.
            # The ordinary message was timestamped after the delivery acknowledgement.
            while (stamp := int(time.time())) <= normal["timestamp"]:
                await asyncio.sleep(0.05)
            quote = "native-1" if os.environ["REPLY_MODE"] == "quoted" else None
            reply = message("YeP, go ahead!", quote, "fixture@lid")
            reply.update(senderId=reply["chatId"], timestamp=stamp, quotedText=sent[0] if quote else "")
            assert not await agents.before_hermes(adapter, [reply, reply])
            await asyncio.gather(*state.drains)
            await agents.poll_once(adapter)
            assert len(sent) == 2 and "Waiting For Check-In" in sent[1]
            assert not json.loads(state.journal.read_text("utf-8"))
        finally:
            if state.worker:
                state.worker.cancel()
                await asyncio.gather(state.worker, return_exceptions=True)


if __name__ == "__main__":
    asyncio.run(run())
