// Run the pinned bridge's actual /send handler with synthetic native acknowledgements.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { runInNewContext } from 'node:vm'

const source = readFileSync('scripts/whatsapp-bridge/bridge.js', 'utf8')
const { buildTextSendPayload } = await import(pathToFileURL(resolve('scripts/whatsapp-bridge/bridge_helpers.js')))
function block(start, end) {
  const at = source.indexOf(start)
  assert.ok(at >= 0 && at === source.lastIndexOf(start))
  const stop = source.indexOf(end, at + start.length)
  assert.ok(stop > at)
  return source.slice(at, stop + end.length)
}
const code = [
  block('function formatOutgoingMessage(', '\n}'),
  block('function splitLongMessage(', '\n}'),
  block("app.post('/send',", '\n});')
].join('\n')

async function send(mode, body, ids, limit) {
  let handler, response
  const calls = []
  runInNewContext(code, {
    app: {
      post: (_path, fn) => {
        handler = fn
      }
    },
    sock: {},
    connectionState: 'connected',
    WHATSAPP_MODE: mode,
    REPLY_PREFIX: 'fixture: ',
    MAX_MESSAGE_LENGTH: limit,
    CHUNK_DELAY_MS: 0,
    buildTextSendPayload,
    messageStore: { get() {}, remember() {} },
    trackSentMessageId() {},
    sleep: async () => {},
    async sendWithTimeout(_chat, payload) {
      calls.push(payload.text)
      return { key: { id: ids[calls.length - 1] } }
    }
  })
  await handler(
    { body: typeof body === 'string' ? { chatId: 'fixture@lid', message: body } : body },
    {
      status() {
        return this
      },
      json(value) {
        response = value
      }
    }
  )
  return { calls, response }
}

if (process.argv[2] === '--wire') {
  const { mode, body, ids } = JSON.parse(readFileSync(0, 'utf8'))
  console.log(JSON.stringify(await send(mode, body, ids, 4096)))
  process.exit(0)
}

const single = await send('bot', 'fixture', ['native'], 20)
assert.deepEqual(single.calls, ['fixture'])
assert.equal(single.response.messageId, 'native')
assert.equal(single.response.airaExactBotText, true)

const self = await send('self-chat', 'fixture', ['native'], 20)
assert.deepEqual(self.calls, ['fixture: fixture'])
assert.equal(self.response.airaExactBotText, false)

const split = await send('bot', 'first second', ['only-known-id', undefined], 6)
assert.equal(split.calls.length, 2)
assert.equal(split.response.messageIds.length, 1)
assert.equal(split.response.airaExactBotText, false)

const missing = await send('bot', 'fixture', [], 20)
assert.equal(missing.response.airaExactBotText, false)
