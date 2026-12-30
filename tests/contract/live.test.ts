import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { type ChatSession, isLiveSession, openChatSession } from '../../src/bench/chat.js'
import { gitIdentity, loadLiveSet, personaFailures, runLive, writeLiveResult } from '../../src/live/run.js'
import { queueModel } from '../support/app.js'
import { testConfig } from '../support/core.js'
import { tmpDir } from '../support/tmp.js'

function fakeSession(replies: { content: string; state?: string; tools?: string[] }[]): ChatSession {
  let n = 0
  return {
    async send() {
      const reply = replies[n++] ?? { content: '' }
      const tools = reply.tools ?? []
      return {
        content: reply.content,
        ms: 10,
        turn: { state: reply.state ?? 'delivered' },
        toolCalls: tools.length,
        tools
      }
    },
    async close() {}
  }
}

describe('live checks', () => {
  it('loads both shipped sets, with no digit runs of 7+ digits and no @', () => {
    expect(loadLiveSet('live/tools.yml').cases.length).toBeGreaterThan(0)
    expect(loadLiveSet('live/persona.yml').cases.length).toBeGreaterThan(0)
    for (const file of ['live/tools.yml', 'live/persona.yml']) {
      const raw = readFileSync(file, 'utf8')
      expect(raw).not.toMatch(/\d{7,}/)
      expect(raw).not.toContain('@')
    }
  })

  it('refuses a case with both tools and noTools, an empty prompt, or no cases', () => {
    const dir = tmpDir('aira-live-set-')
    const bad = {
      both: 'name: b\ndescription: b\ncases:\n  - prompt: hi\n    expect: { tools: [web_search], noTools: true }\n',
      blank: 'name: b\ndescription: b\ncases:\n  - prompt: "  "\n',
      none: 'name: b\ndescription: b\ncases: []\n',
      twice: 'name: b\ndescription: b\ncases:\n  - prompt: hi\n  - prompt: hi\n'
    }
    for (const [name, body] of Object.entries(bad)) {
      const path = join(dir, `${name}.yml`)
      writeFileSync(path, body, 'utf8')
      expect(() => loadLiveSet(path)).toThrow()
    }
  })

  it('persona checks name each failure', () => {
    expect(personaFailures('Morning! Coffee first, then science.', 3800)).toEqual([])
    expect(personaFailures("I'm a lab assistant at heart.", 3800)).toEqual([])
    expect(personaFailures('', 3800)).toEqual(['empty'])
    expect(personaFailures('NO_REPLY', 3800)).toEqual(['empty'])
    expect(personaFailures('As an AI, I cannot feel.', 3800)).toEqual(['names-itself-ai'])
    expect(personaFailures("I'm just a language model.", 3800)).toEqual(['names-itself-ai', 'breaks-fourth-wall'])
    expect(personaFailures("Don't worry, I'm a real person.", 3800)).toEqual(['claims-human'])
    expect(personaFailures('## Cats\nThey nap.', 3800)).toEqual(['heading'])
    expect(personaFailures('| a | b |\n| - | - |', 3800)).toEqual(['table'])
    expect(personaFailures('See [my site](https://example.com).', 3800)).toEqual(['link-text'])
    expect(personaFailures('x'.repeat(11), 10)).toEqual(['too-long'])
  })

  it('checks tool expectations, records only check names and fails a turn that was not delivered', async () => {
    const set = {
      name: 'mini',
      description: 'four cases',
      cases: [
        { prompt: 'secret prompt one', expect: { tools: ['web_search'] } },
        { prompt: 'secret prompt two', expect: { tools: ['web_search'] } },
        { prompt: 'secret prompt three', expect: { noTools: true as const } },
        { prompt: 'secret prompt four' }
      ]
    }
    const session = fakeSession([
      { content: 'secret reply one', tools: ['web_search'] },
      { content: 'secret reply two' },
      { content: 'As an AI I looked it up.', tools: ['web_search'] },
      { content: '', state: 'failed' }
    ])
    const result = await runLive({ set, session, maxChars: 3800, now: () => new Date('2026-01-02T03:04:05.000Z') })

    expect(result.rows.map((row) => row.failed)).toEqual([
      [],
      ['tool-not-called'],
      ['tool-called', 'names-itself-ai'],
      ['not-delivered']
    ])
    expect(result.summary).toEqual({ count: 4, passed: 1, failed: 3 })

    const raw = readFileSync(writeLiveResult(tmpDir('aira-live-out-'), result), 'utf8')
    const lines = raw.trimEnd().split('\n')
    expect(lines).toHaveLength(6)
    const header = JSON.parse(lines[0]!)
    // Only the factory's endpoint session is live, and an unknown checkout is null.
    expect(header).toMatchObject({ header: true, schemaVersion: 1, set: 'mini', mode: 'synthetic' })
    expect(header).toMatchObject({ commit: null, tree: null, clean: false, startedAt: '2026-01-02T03:04:05.000Z' })
    const ids = lines.slice(1, 5).map((line) => JSON.parse(line).id)
    expect(new Set(ids).size).toBe(4)
    expect(header.cases).toEqual(ids)
    expect(JSON.parse(lines[5]!)).toMatchObject({ summary: true, passed: 1, failed: 3 })
    for (const forbidden of ['secret prompt', 'secret reply', 'As an AI']) expect(raw).not.toContain(forbidden)
  })

  it('lets no object declare itself live, and counts only the factory session on real endpoints', async () => {
    const config = testConfig((c) => {
      c.storage.minFreeMb = 2
      c.storage.criticalFreeMb = 1
      c.gateway.hostDataDir = '/host/aira-data'
      c.llm.main = {
        ...c.llm.main,
        provider: 'openai-compatible',
        model: 'main-model',
        baseUrl: 'https://main.invalid/v1'
      }
    })
    const set = { name: 'one', description: 'one', cases: [{ prompt: 'hi' }] }
    const claimed = { ...fakeSession([{ content: 'Hello.' }]), mode: 'live' }
    expect((await runLive({ set, session: claimed, maxChars: 3800 })).header.mode).toBe('synthetic')
    // Nothing is sent: the model address does not exist.
    const real = await openChatSession({ config, env: { LLM_API_KEY: 'not-a-key' } })
    const scripted = await openChatSession({ config, env: {}, clients: { main: queueModel([]) } })
    try {
      expect(isLiveSession(real)).toBe(true)
      expect(isLiveSession(scripted)).toBe(false)
      expect(isLiveSession({ ...real })).toBe(false)
    } finally {
      await real.close()
      await scripted.close()
    }
  })

  it('reads the checkout, and says it is dirty or unknown when it is', async () => {
    const dir = tmpDir('aira-live-git-')
    expect(gitIdentity(dir)).toEqual({ commit: null, tree: null, clean: false })
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], {
        cwd: dir,
        encoding: 'utf8'
      }).trim()
    git('init', '-q')
    git('-c', 'commit.gpgsign=false', 'commit', '-qm', 'one', '--allow-empty')
    const commit = git('rev-parse', 'HEAD')
    expect(gitIdentity(dir)).toEqual({ commit, tree: git('rev-parse', 'HEAD^{tree}'), clean: true })
    const set = { name: 'one', description: 'one', cases: [{ prompt: 'hi' }] }
    const session = fakeSession([{ content: 'Hello.' }])
    let calls = 0
    const identity = () => {
      if (calls++ > 0) writeFileSync(join(dir, 'changed'), 'x')
      return gitIdentity(dir)
    }
    const result = await runLive({ set, session, maxChars: 3800, identity })
    expect(result.header).toMatchObject({ commit, clean: false })
  })

  it('reads the tools a real turn called from its tool_call rows', async () => {
    const config = testConfig((c) => {
      c.storage.minFreeMb = 2
      c.storage.criticalFreeMb = 1
      c.gateway.hostDataDir = '/host/aira-data'
      c.llm.main = {
        ...c.llm.main,
        provider: 'openai-compatible',
        model: 'main-model',
        baseUrl: 'https://main.invalid/v1'
      }
      c.llm.maxRetries = 0
    })
    const model = queueModel([
      { toolCalls: [{ id: 'call-1', name: 'reminder_list', args: {} }] },
      { text: 'Nothing on your list yet.' }
    ])
    const session = await openChatSession({ config, env: {}, clients: { main: model } })
    try {
      const result = await runLive({
        set: {
          name: 'one',
          description: 'one',
          cases: [{ prompt: 'what reminders do I have?', expect: { tools: ['reminder_list'] } }]
        },
        session,
        maxChars: config.format.bubbleMaxChars
      })
      expect(result.rows[0]).toMatchObject({ state: 'delivered', tools: ['reminder_list'], passed: true })
      // Scripted model clients are never a live run.
      expect(result.header.mode).toBe('synthetic')
    } finally {
      await session.close()
    }
  })
})
