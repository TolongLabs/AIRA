"""Run the adapter against a temporary AIRA gateway. The only send target is the list below."""
import asyncio
from contextlib import asynccontextmanager
from http.client import HTTPConnection
import json
import os
import re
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
            command = re.search(r"send [A-Z][0-9]", sent[0]).group()
            # A send code needs a whole native timestamp strictly after the draft.
            await asyncio.sleep(1)
            reply = message(command, "native-1", "fixture@lid")
            reply.update(senderId=reply["chatId"], timestamp=int(time.time()), quotedText=sent[0])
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

