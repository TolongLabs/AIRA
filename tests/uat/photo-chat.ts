import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect } from 'vitest'
import { z } from 'zod'
import { ensurePrivateDirectory, writePrivateText } from '../../src/config/private-store.js'
import type { ModelClient } from '../../src/models/types.js'
import { ensureChat, setChatStatus } from '../../src/settings/chats.js'
import { setSetting } from '../../src/settings/settings.js'
import type { ToolPorts } from '../../src/tools/ports.js'
import { CHAT, startApp } from '../support/app.js'
import { tmpDir } from '../support/tmp.js'

const routeId = '00000000-0000-4000-8000-000000000361'
const profile = 'default'
const dm = 'test-member-dm'
const receipt = z.object({
  owned: z.boolean(),
  replayed: z.boolean(),
  calls: z.array(
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('image'), chat: z.string(), base64: z.string() }),
      z.object({ kind: z.literal('text'), chat: z.string(), text: z.string() })
    ])
  )
})

export async function photoChat(
  client: ModelClient,
  model: string,
  ports: Partial<ToolPorts>,
  kind: 'dm' | 'group',
  disabled = false
) {
  const dataDir = tmpDir('aira-recipient-')
  const dir = join(dataDir, 'legacy-photo')
  ensurePrivateDirectory(dir)
  const file = join(dir, 'gateway.token')
  writePrivateText(file, 'a'.repeat(64) + '\n')
  writePrivateText(
    join(dir, 'route.json'),
    JSON.stringify({
      schemaVersion: 3,
      state: 'active',
      routeId,
      profile,
      notBeforeMs: Date.now() - 60000,
      mimes: ['image/jpeg', 'image/png']
    })
  )
  const { app, baseUrl, gateway, chatId } = await startApp(client, {
    character: 'example',
    dataDir,
    ports,
    config(config) {
      config.llm.transport = 'api'
      config.llm.main.model = model
      config.memory.enabled = 'off'
      config.links.baseUrl = ''
    }
  })
  const direct = ensureChat(app.storage, { waId: dm, type: 'dm' })
  setChatStatus(app.storage, { chatId: direct.chatId, status: 'active', actor: 'test' })
  const group = kind === 'group'
  const chat = group ? CHAT : dm
  const sender = group ? 'test-member-river' : dm
  if (disabled)
    setSetting(app.storage, {
      level: 'chat',
      scope: group ? chatId : direct.chatId,
      key: 'features.photos',
      value: false,
      actor: 'test'
    })
  app.completeStartup()

  return async function send(mid: string, text: string) {
    // Let the installed helper make real ingress, claim and ack requests. Only its native send methods are local.
    const recipient = promisify(execFile)('python3', ['-B', '-m', 'tests.uat.photo_recipient'], {
      env: {
        PATH: process.env.PATH,
        TMPDIR: dataDir,
        AIRA_CORE_URL: baseUrl,
        AIRA_PHOTO_ROUTE_ID: routeId,
        AIRA_PHOTO_PROFILE: profile,
        AIRA_PHOTO_TOKEN_FILE: file
      },
      timeout: 75_000,
      maxBuffer: 8_000_000
    })
    recipient.child.stdin!.end(JSON.stringify({ chat, sender, kind, mid, text }))
    const { owned, replayed, calls } = receipt.parse(JSON.parse((await recipient).stdout))
    expect(replayed).toBe(owned)
    expect(calls.every((call) => call.chat === chat)).toBe(true)
    if (!owned) {
      expect(calls).toHaveLength(0)
      const reply = await gateway.send({ chat: { waId: chat, kind }, sender, mid, text })
      expect(reply.status).toBe('delivered')
      expect(reply.media).toHaveLength(0)
      return { images: [], answer: reply.content, replayed }
    }
    const images = calls.flatMap((call) => (call.kind === 'image' ? [Buffer.from(call.base64, 'base64')] : []))
    const answer = calls.flatMap((call) => (call.kind === 'text' ? [call.text] : [])).join('\n')
    return { images, answer, replayed }
  }
}
