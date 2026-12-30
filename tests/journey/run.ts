// `bun run test:journey`: the unattended synthetic journey of `aira start` (docs/trd/guided-start.md#synthetic-journey).
// Real: the CLI on a pseudo-terminal, Docker, both containers from an image of this checkout, the pinned bridge and the
// dashboard. Simulated: the WhatsApp library, the bundle download and package install, and the model provider.
import { execFileSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type Browser, chromium, type Page } from 'playwright'
import {
  ACCOUNT,
  all,
  BASE_IMAGE,
  check,
  DECLINED,
  docker,
  dockerAnswer,
  freePort,
  IMAGE,
  Installation,
  imageBuildTried,
  installations,
  KEY,
  pinDaemon,
  REPLY,
  REPO,
  RUN,
  removeFromDaemon,
  removeTree,
  SECRETS,
  SENDER,
  sh,
  sha256,
  stopCommands,
  TEXTS,
  type Terminal,
  transcripts,
  until,
  violations,
  watchEgress
} from './lib.js'

const DEADLINE_MS = 400_000
const began = Date.now()
const root = mkdtempSync(join(tmpdir(), 'aira-journey-'))
let browser: Browser | undefined
let failedStage = ''

async function stage<T>(name: string, run: () => Promise<T>): Promise<T> {
  const from = Date.now()
  try {
    const value = await run()
    console.log(`ok   ${name}  ${((Date.now() - from) / 1000).toFixed(1)}s`)
    return value
  } catch (error) {
    failedStage ||= name
    console.log(`FAIL ${name}  ${((Date.now() - from) / 1000).toFixed(1)}s`)
    console.log(redact(String(error instanceof Error ? error.message : error)).slice(0, 1500))
    throw error
  }
}

async function buildImage() {
  const build = join(root, 'image')
  const dist = join(build, 'dist')
  mkdirSync(build)
  const bin = (name: string) => join(REPO, 'node_modules/.bin', name)
  await all(
    sh(bin('tsc'), ['-p', 'tsconfig.build.json', '--outDir', dist]),
    // Vite's `runner` loader writes nothing into node_modules, which may be shared. The config reads `__dirname`.
    sh(
      'node',
      [
        '--input-type=module',
        '-e',
        `globalThis.__dirname = process.cwd()
         const { build } = await import('vite')
         await build({ configLoader: 'runner', logLevel: 'warn', build: { outDir: process.argv[1] } })`,
        join(build, 'site')
      ],
      { cwd: join(REPO, 'site') }
    )
  )
  // What scripts/copy-assets.mjs adds to a build.
  for (const [from, to] of [
    ['src/storage/migrations', 'src/storage/migrations'],
    ['site/public/dashboard/fonts', 'site/public/dashboard/fonts'],
    ['scripts/updater/offline-snapshot.py', 'scripts/updater/offline-snapshot.py'],
    ['src/whatsapp-runtime/bundle.json', 'src/whatsapp-runtime/bundle.json'],
    ['src/whatsapp-runtime/gate', 'src/whatsapp-runtime/gate'],
    ['src/render/templates', 'src/render/templates']
  ] as const)
    cpSync(join(REPO, from), join(dist, to), { recursive: true })
  for (const name of ['prompts', 'characters/example', 'config.yml'])
    cpSync(join(REPO, name), join(build, name), { recursive: true })
  writeFileSync(
    join(build, 'Dockerfile'),
    [
      `FROM ${BASE_IMAGE}`,
      'LABEL io.tolonglabs.aira.whatsapp-runtime=1',
      'USER root',
      'RUN rm -rf /app/dist /app/site/dist /app/prompts /app/characters',
      'COPY dist /app/dist',
      'COPY site /app/site/dist',
      'COPY prompts /app/prompts',
      'COPY characters /app/characters',
      'COPY config.yml /app/config.yml',
      'USER node',
      ''
    ].join('\n')
  )
  imageBuildTried()
  await docker('build', '-q', '--pull=false', '--network=none', '-t', IMAGE, build)
  return docker('image', 'inspect', IMAGE, '--format', '{{.Id}}')
}

// The neighbor: installed first, with its own ports, and then only looked at.

async function fingerprint(neighbor: Installation, port: number) {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      // The database changes with the core's own upkeep; what it holds is read through the owner routes below.
      else if (entry.isFile() && !/\.(sqlite|db)(-wal|-shm)?$/.test(entry.name))
        files.push(`${path.slice(neighbor.env['HOME']!.length)} ${sha256(path)}`)
    }
  }
  walk(neighbor.env['HOME']!)
  const container = await docker(
    'inspect',
    neighbor.core,
    '--format',
    '{{.Id}} {{.Image}} {{.State.StartedAt}} {{.RestartCount}}'
  )
  const owner = { 'x-tolongai-token': neighbor.file('owner.token').trim() }
  const settings = await Promise.all(
    ['setup', 'chats', 'characters'].map(async (name) => {
      const response = await fetch(`http://127.0.0.1:${port}/owner-api/core/${name}`, { headers: owner })
      return `${name} ${response.status} ${await response.text()}`
    })
  )
  return JSON.stringify({ files: files.sort(), container, settings })
}

async function prerequisites(occupied: Installation) {
  const bin = join(root, 'no-docker-bin')
  mkdirSync(bin)
  for (const name of ['python3', 'systemctl'])
    execFileSync('ln', ['-s', (await sh('sh', ['-c', 'command -v ' + name])).trim(), join(bin, name)])
  for (const [label, env] of [
    ['an unreachable engine', { DOCKER_HOST: 'unix://' + join(root, 'no.sock') }],
    ['no docker command', { PATH: bin }]
  ] as const) {
    const run = new Installation('absent-' + label.split(' ')[1], root, IMAGE)
    Object.assign(run.env, env)
    const terminal = run.start(label)
    await terminal.expect('error [docker_')
    await terminal.end(3)
    check(!existsSync(run.home), 'a blocked computer changes nothing')
  }
  // `aira start` takes no port. `aira setup` does.
  const holder = createServer()
  await new Promise<void>((done) => holder.listen(0, '127.0.0.1', done))
  const { port } = holder.address() as { port: number }
  try {
    const { result, exit } = await occupied.cli([
      'setup',
      '--non-interactive',
      '--no-open',
      '--site-port',
      String(port)
    ])
    check(result.error?.code === 'port_conflict' && exit !== 0, 'an occupied explicit port is refused')
  } finally {
    holder.close()
  }
  check(!existsSync(join(occupied.home, 'compose.yml')), 'a refused port stages no deployment')
}

// The dashboard.

async function openPage(installation: Installation) {
  const context = await browser!.newContext({ viewport: { width: 1440, height: 810 }, reducedMotion: 'reduce' })
  context.setDefaultTimeout(30_000)
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.hostname === '127.0.0.1') return route.continue()
    violations.push('the browser asked outside the host')
    return route.abort()
  })
  const page = await context.newPage()
  let origin = ''
  return {
    page,
    /** Signs in with the link the terminal printed, then opens a dashboard route. */
    async go(link: string | undefined, path: string) {
      if (link) {
        origin = new URL(link).origin
        await page.goto(link)
        await page.waitForURL((url) => !url.hash.includes('token'))
      }
      check(origin, `a sign-in link for ${installation.name}`)
      await page.goto(origin + '/app/preview/' + path)
    }
  }
}

async function fillModel(page: Page) {
  await page.locator('#standalone-main-provider').click()
  await page.getByRole('option', { name: 'OpenAI-Compatible', exact: true }).click()
  await page.locator('#standalone-main-model').fill('journey-model')
  await page.locator('#standalone-main-base').fill('http://model.journey:8080/v1')
  await page.locator('#standalone-main-key').fill(KEY)
}

async function saveModel(page: Page) {
  await page.getByRole('button', { name: 'Save revision' }).click()
  await page.getByText('Saved, waiting to apply', { exact: true }).waitFor()
  check(!(await page.content()).includes(KEY), 'the saved key is not shown back')
}

const apply = async (page: Page) => {
  const answered = page.waitForResponse((response) => response.request().method() === 'POST')
  await page.getByRole('button', { name: 'Apply saved revision' }).click()
  return answered
}

const pane = (page: Page) => page.getByRole('region', { name: 'WhatsApp Connection', exact: true })
const codeImage = (page: Page) => pane(page).getByRole('img', { name: 'WhatsApp Pairing Code', exact: true })

/** Pages read on load, on focus and after an action. An owner who comes back to the tab gives them the focus. */
const refocus = (page: Page) => page.evaluate("window.dispatchEvent(new Event('focus'))")

async function showCode(page: Page) {
  const show = pane(page).getByRole('button', { name: 'Show Code', exact: true })
  const again = pane(page).getByRole('button', { name: 'Check Again', exact: true })
  // Until the runtime has reported, the pane names the host command and offers Check Again.
  await until('the runtime to report', async () => {
    if (await show.isVisible()) return true
    if (await again.isVisible()) await again.click()
    return false
  })
  await show.click()
  await codeImage(page).waitFor()
}

async function scanAndConfirm(installation: Installation, page: Page) {
  await installation.scan()
  await pane(page)
    .getByRole('button', { name: 'Confirm +' + ACCOUNT, exact: true })
    .click()
  await installation.online()
  await shownOnline(page)
}

/** The connected pane reads again when its window gets focus, not on a timer. */
async function shownOnline(page: Page) {
  await until(
    'the dashboard showing Online',
    async () => {
      await refocus(page)
      return pane(page).getByText('Online', { exact: true }).isVisible()
    },
    60_000
  )
}

const request = (page: Page, number: string) => page.getByRole('article', { name: '+' + number, exact: true })

async function requested(page: Page, number: string) {
  await until('the request on the Requests page', async () => {
    await refocus(page)
    return request(page, number).isVisible()
  })
}

async function approve(installation: Installation, page: Page) {
  const row = request(page, SENDER)
  await row.getByRole('button', { name: 'Approve DM', exact: true }).click()
  const review = row.getByRole('group', { name: 'Approve This Private Chat' })
  await review.getByRole('button', { name: /^Character, / }).click()
  await page.getByRole('option', { name: /Example · starter/ }).click()
  await review.getByRole('button', { name: 'Approve DM', exact: true }).click()
  await page
    .locator('section', { has: page.getByRole('heading', { name: 'Approved Chats', exact: true }) })
    .getByRole('article', { name: '+' + SENDER, exact: true })
    .getByText('Active', { exact: true })
    .waitFor()
  const active = await installation.activeChats()
  const only = active.length === 1 && active[0]!.type === 'dm' && active[0]!.wa_id.split('@')[0] === SENDER
  check(only, `exactly one active chat, the sender's, not ${active.length}`)
}

/** Only a message after the cutoff counts. The core's own record says which second that is. */
async function pastCutoff(installation: Installation) {
  const shown = Math.floor(Date.now() / 1000)
  const cutoff = await installation.cutoff()
  console.log(`note ${installation.name}: the cutoff is ${cutoff - shown} s after the page showed Active`)
  await until('the cutoff of the approval', () => Math.floor(Date.now() / 1000) > cutoff)
}

async function finishesAtOnce(installation: Installation, label: string) {
  const terminal = installation.start(label)
  await terminal.expect('Setup is finished.')
  await terminal.end(0)
  check(!terminal.text.includes('Step ') && !terminal.links.length, 'a finished setup asks and links nothing')
}

// Scenario A: the owner's path, without a detour.

async function mainPath(a: Installation, installed: () => void) {
  const dashboard = await openPage(a)
  const { page } = dashboard
  let terminal: Terminal
  await stage('A plan and install', async () => {
    terminal = a.start('journey')
    await terminal.expect('Step 2 of 6: Install AIRA')
    await terminal.ask('Show the installation plan?', 'enter')
    await terminal.expect('Image: ' + IMAGE)
    await terminal.ask('Install AIRA now?', 'down', 'enter')
    await terminal.expect('AIRA is installed and running.', 120_000)
    installed()
    await a.startProvider()
  })
  await stage('A model page: key, save, apply', async () => {
    await terminal.ask('Open the model page?', 'enter')
    await terminal.expect('Press Esc to pause.')
    await dashboard.go(terminal.links.at(-1), 'system/settings')
    await fillModel(page)
    // The page has no spend limit control, so the terminal sends the owner to the provider for it.
    const said = terminal.text.replace(/\s+/g, ' ')
    check(said.includes("on the provider's own site"), 'the spend limit is set with the provider')
    check(!/set the spend limit|on the same page/.test(said), 'the terminal claims no control that the page lacks')
    await saveModel(page)
    await apply(page)
    await page.getByText('Running the saved revision.').waitFor({ timeout: 90_000 })
  })
  await stage('A runtime plan and prepare', async () => {
    await terminal.ask('Show the WhatsApp runtime plan?', 'enter')
    await terminal.ask('Prepare and start the WhatsApp runtime?', 'down', 'enter')
    await terminal.expect('Press Esc to pause.', 120_000)
  })
  await stage('A pairing, scan and account confirmation', async () => {
    await dashboard.go(undefined, 'system/health')
    await showCode(page)
    await scanAndConfirm(a, page)
    await terminal.expect('Step 5 of 6: Approve a Chat')
  })
  await stage('A first message stays unanswered, one approval', async () => {
    await a.deliver(a.message(TEXTS[0]!))
    await dashboard.go(undefined, 'chats/requests')
    await requested(page, SENDER)
    check((await page.getByRole('button', { name: 'Approve DM', exact: true }).count()) === 1, 'one request')
    check((await a.sent()).length === 0 && (await a.calls()) === 0, 'silence and no model call before approval')
    await approve(a, page)
    check((await a.sent()).length === 0 && (await a.calls()) === 0, 'approving sends nothing')
    await terminal.expect('Step 6 of 6: Check the Reply')
    await terminal.expect('Press Esc to pause.')
    check(terminal.text.replace(/\s+/g, ' ').includes('send one more'), 'the terminal allows for an ignored message')
  })
  const second = (id: string) => a.message(TEXTS[1]!, SENDER, `journey-${id}-${RUN}`)
  let message: ReturnType<typeof second>
  await stage('A second message, one reply, owner confirms', async () => {
    // At once, as the terminal instructs: no look at the cutoff.
    message = second('second')
    await a.deliver(message)
    const patience = Date.now() + 15_000
    while (!(await a.sent()).length && Date.now() < patience) await new Promise((done) => setTimeout(done, 500))
    if (!(await a.sent()).length) {
      console.log('note: the message right after the approval was ignored, so one more is sent')
      message = second('third')
      await a.deliver(message)
    }
    await terminal.expect('WhatsApp accepted it.')
    await terminal.ask('Did the reply arrive', 'down', 'enter')
    await terminal.expect('Setup is finished.')
    await terminal.end(0)
    const sent = await a.sent()
    check(sent.length === 1, `exactly one reply, not ${sent.length}`)
    check(sent[0]!.message === REPLY, "the reply is the model's text")
    check(sent[0]!.chatId === SENDER + '@s.whatsapp.net', 'to the approved chat')
  })
  await stage('A repeat finishes at once; restart repeats nothing', async () => {
    await finishesAtOnce(a, 'repeat')
    const [calls, sends] = [await a.calls(), await a.sent()]
    check(calls >= 1 && sends.length === 1, 'the reply used the model provider')
    await docker('restart', '-t', '30', a.core, a.runtime)
    await a.online()
    await dashboard.go(undefined, 'system/health')
    await shownOnline(page)
    // WhatsApp may offer an old message again.
    await a.deliver(message)
    // An absence can only be watched: three synchronizations.
    await new Promise((done) => setTimeout(done, 3000))
    check((await a.calls()) === calls, 'no further model call')
    check((await a.sent()).length === 0, 'no further send')
    // So that the silence is not a dead route: a new message is answered, and the old one still is not.
    await a.deliver(a.message(TEXTS[3]!))
    await until('a reply after the restart', async () => (await a.sent()).length > 0)
    check((await a.sent()).length === 1, 'only the new message is answered')
    await finishesAtOnce(a, 'after the restart')
  })
  return dashboard
}

// Scenario B: the detours, on a second installation.

async function detours(b: Installation, mayInstall: Promise<void>) {
  const dashboard = await openPage(b)
  const { page } = dashboard
  const step = async (label: string, header: string) => {
    const terminal = b.start(label)
    await terminal.expect(header)
    return terminal
  }
  await mayInstall
  await stage('B install: Esc, back and resume', async () => {
    let terminal = await step('leave the plan question', 'Step 2 of 6')
    await terminal.ask('Show the installation plan?', 'esc')
    await terminal.expect('Resume with: aira start')
    await terminal.end(0)
    check(!existsSync(b.home), 'a paused plan changes nothing')
    terminal = await step('back from the plan', 'Step 2 of 6')
    await terminal.ask('Show the installation plan?', 'enter')
    await terminal.ask('Install AIRA now?', 'esc')
    await terminal.ask('Show the installation plan?', 'esc')
    await terminal.end(0)
    check(!existsSync(b.home), 'going back changes nothing')
    terminal = await step('install', 'Step 2 of 6')
    await terminal.ask('Show the installation plan?', 'enter')
    await terminal.ask('Install AIRA now?', 'down', 'enter')
    await terminal.expect('AIRA is installed and running.', 120_000)
    await terminal.ask('Open the model page?', 'esc')
    await terminal.expect('Resume with: aira start')
    await terminal.end(0)
    await b.startProvider()
  })
  await stage('B model: Esc, refused settings, failed apply, recovery', async () => {
    const terminal = await step('model', 'Step 3 of 6')
    await terminal.ask('Open the model page?', 'enter')
    await terminal.expect('Press Esc to pause.')
    await dashboard.go(terminal.links.at(-1), 'system/settings')
    await terminal.pause(true)
    await fillModel(page)
    await page.locator('#standalone-main-base').fill('http://user:password@model.journey:8080/v1')
    // The page holds a new endpoint's key back until it is typed again.
    await page.locator('#standalone-main-key').fill(KEY)
    const refused = page.waitForResponse((response) => response.request().method() === 'PUT')
    await page.getByRole('button', { name: 'Save revision' }).click()
    check((await refused).status() === 400, 'an invalid model is refused')
    check(!existsSync(b.path('models.json')), 'and saves nothing')
    await page.reload()
    await fillModel(page)
    await saveModel(page)
    const models = () =>
      JSON.parse(b.file('models.json')) as { savedRevision: string; appliedRevision: string; lastFailure: string }
    // The candidate is unreadable when the restarted core takes it up.
    const credentials = b.path('revisions', models().savedRevision + '.credentials.json')
    check((await apply(page)).ok(), 'the apply is accepted')
    renameSync(credentials, credentials + '.away')
    await until('a failed activation', () => models().lastFailure === 'activation_failed', 90_000)
    renameSync(credentials + '.away', credentials)
    check(!models().appliedRevision, 'nothing was applied')
    await until('the core after the failed apply', () =>
      page.reload().then(
        () => true,
        () => false
      )
    )
    await page.getByRole('button', { name: 'Apply saved revision' }).waitFor()
    const stuck = await step('after the failed apply', 'Step 3 of 6')
    await stuck.ask('Open the model page?', 'esc')
    await stuck.end(0)
    await apply(page)
    await page.getByText('Running the saved revision.').waitFor({ timeout: 90_000 })
  })
  await stage('B runtime: Esc, back and resume, prepare', async () => {
    let terminal = await step('leave the runtime question', 'Step 4 of 6')
    await terminal.ask('Show the WhatsApp runtime plan?', 'esc')
    await terminal.end(0)
    terminal = await step('prepare', 'Step 4 of 6')
    await terminal.ask('Show the WhatsApp runtime plan?', 'enter')
    await terminal.ask('Prepare and start the WhatsApp runtime?', 'esc')
    await terminal.ask('Show the WhatsApp runtime plan?', 'enter')
    check(!existsSync(join(b.home, 'whatsapp')), 'no runtime before Prepare')
    await terminal.ask('Prepare and start the WhatsApp runtime?', 'down', 'enter')
    await terminal.expect('Press Esc to pause.', 120_000)
    await dashboard.go(terminal.links.at(-1), 'system/health')
    await terminal.pause(true)
  })
  await stage('B an expired code, then a new one', async () => {
    await showCode(page)
    // The core ends an attempt after three minutes. No clock of it is changed.
    await pane(page).getByRole('heading', { name: 'The Code Expired', exact: true }).waitFor({ timeout: 200_000 })
    check((await codeImage(page).count()) === 0, 'an expired code is not shown')
    await pane(page).getByRole('button', { name: 'New Code', exact: true }).click()
    await codeImage(page).waitFor()
    const terminal = await step('resume pairing', 'Step 4 of 6')
    await terminal.expect('Press Esc to pause.')
    await scanAndConfirm(b, page)
    await terminal.expect('Step 5 of 6: Approve a Chat')
    await terminal.pause()
  })
  await stage('B a declined request, then an approval', async () => {
    const terminal = await step('resume approval', 'Step 5 of 6')
    await terminal.expect('Press Esc to pause.')
    await b.deliver(b.message(TEXTS[2]!, DECLINED))
    await dashboard.go(undefined, 'chats/requests')
    await requested(page, DECLINED)
    await request(page, DECLINED).getByRole('button', { name: 'Decline', exact: true }).click()
    await request(page, DECLINED).getByText('Declined', { exact: true }).waitFor()
    await b.deliver(b.message(TEXTS[2]!, DECLINED))
    check((await b.sent()).length === 0 && (await b.calls()) === 0, 'a declined chat stays unanswered')
    await b.deliver(b.message(TEXTS[0]!))
    await requested(page, SENDER)
    await approve(b, page)
    await pastCutoff(b)
    await terminal.expect('Step 6 of 6: Check the Reply')
    await terminal.pause()
  })
  await stage('B a failed delivery and the two-minute help', async () => {
    const terminal = await step('failed delivery', 'Step 6 of 6')
    await terminal.expect('Send a new message')
    await b.failSends(true)
    await b.deliver(b.message(TEXTS[3]!))
    await terminal.expect('has not confirmed it')
    await terminal.expect('Press Esc to pause.')
    check(!terminal.text.includes('still has not confirmed'), 'no help before two minutes')
    b.advanceClock(121)
    await terminal.expect('still has not confirmed')
    await terminal.expect('aira doctor')
    await terminal.expect('aira logs --component gateway')
    await terminal.ask('Did the reply arrive', 'enter')
    await terminal.expect('Next: aira doctor')
    await terminal.end(0)
    b.advanceClock(0)
    const sent = await b.sent()
    check(sent.length === 1 && sent[0]!.failed, 'one attempt, never repeated')
    check(
      (JSON.parse(b.file('setup.json')) as { state: string }).state === 'open',
      'No Reply Arrived completes nothing'
    )
  })
  return dashboard
}

// What no output may hold.

async function leaks() {
  const secrets = [...SECRETS, ...installations.flatMap((installation) => installation.tokens())]
  const found: string[] = []
  const scan = (where: string, text: string) => {
    for (const [at, secret] of secrets.entries())
      if (text.includes(secret)) found.push(`${where} holds secret ${at < SECRETS.length ? at : 'token'}`)
  }
  for (const terminal of transcripts) {
    // The one place a credential may be: the sign-in link, once a run, at a step that opens the dashboard.
    check(terminal.links.length <= 1, `one sign-in link at most in ${terminal.label}`)
    let text = terminal.text
    for (const link of terminal.links) text = text.replace(link, '')
    check(!text.includes('#token='), `no other link in ${terminal.label}`)
    scan('the terminal of ' + terminal.label, text)
  }
  for (const installation of installations)
    for (const log of await installation.logs()) scan(`${log.name} of ${installation.name}`, log.text)
  check(found.length === 0, 'no secret, number, code or message text in output:\n' + [...new Set(found)].join('\n'))
}

// Removal.

let removed = false
function cleanup() {
  if (removed) return
  removed = true
  for (const terminal of transcripts) terminal.kill()
  stopCommands()
  const left = removeFromDaemon()
  // What is left is found again through the installations' own files.
  if (left.length) console.log('kept for recovery: ' + root)
  else {
    removeTree(root)
    if (existsSync(root)) left.push('directory')
  }
  console.log(`cleanup: ${left.length} left${left.length ? ' (' + left.join(', ') + ')' : ''}`)
  if (left.length) process.exitCode = 1
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
  process.once(signal, () => {
    console.log('stopped by ' + signal)
    cleanup()
    process.exit(1)
  })

function redact(text: string) {
  let clean = text.replace(/#token=[0-9a-f]+/g, '#token=[redacted]').replace(/\b[0-9a-f]{64}\b/g, '[hex]')
  for (const secret of SECRETS) clean = clean.replaceAll(secret, '[redacted]')
  return clean
}

async function main() {
  check(process.env['AIRA_BRIDGE_FIXTURE'], 'AIRA_BRIDGE_FIXTURE names a copy of the pinned bridge and its packages')
  await pinDaemon()
  check(dockerAnswer(['image', 'inspect', BASE_IMAGE]), `${BASE_IMAGE} is on this engine: pull it first`)
  const commit = await sh('git', ['rev-parse', '--short', 'HEAD'])
  const dirty = (await sh('git', ['status', '--porcelain', '--untracked-files=no'])) ? ' with uncommitted changes' : ''
  const version = await sh('python3', ['aira', '--version'], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } })
  const neighbor = new Installation('neighbor', root)
  const a = new Installation('main', root, IMAGE)
  const b = new Installation('detours', root, IMAGE)
  const ports = { site: await freePort(), core: await freePort() }
  const stopWatching = watchEgress(() => [neighbor, a, b])

  const [image] = await all(
    stage('image of this checkout', buildImage),
    stage('D neighbor installed with its own ports', async () => {
      const { result } = await neighbor.cli([
        ...['setup', '--non-interactive', '--no-open', '--image', BASE_IMAGE],
        ...['--site-port', String(ports.site), '--core-port', String(ports.core)]
      ])
      check(result.outcome === 'ok', `the neighbor installs, not ${result.error?.code}`)
    })
  )
  const before = await fingerprint(neighbor, ports.site)
  await stage('C missing Docker and an occupied port', () => prerequisites(new Installation('occupied', root, IMAGE)))

  browser = await chromium.launch()
  let installed = () => {}
  const mayInstall = new Promise<void>((done) => (installed = done))
  // One installs first, so that the two do not choose the same ports.
  // A failed first scenario still lets the second one start, and end.
  await all(
    mainPath(a, installed).finally(() => installed()),
    detours(b, mayInstall)
  )

  await stage('D neighbor unchanged', async () => {
    check((await fingerprint(neighbor, ports.site)) === before, "the neighbor's files, container and settings")
  })
  await stage('no secret in output; nothing left the host', async () => {
    await leaks()
    const refused = join(root, 'violations.log')
    if (existsSync(refused)) violations.push(...readFileSync(refused, 'utf8').trim().split('\n'))
    check((await stopWatching()) > 0, 'the containers were watched')
    check(violations.length === 0, [...new Set(violations)].join(', '))
  })
  console.log(`source commit ${commit}${dirty}; image ${image}; CLI ${version}`)
  console.log('This journey proves nothing about real WhatsApp delivery.')
}

const deadline = setTimeout(() => {
  console.log(`FAIL the journey ran past ${DEADLINE_MS / 1000} s`)
  cleanup()
  process.exit(1)
}, DEADLINE_MS)

try {
  await main()
  console.log(`passed in ${((Date.now() - began) / 1000).toFixed(0)}s`)
} catch (error) {
  console.log(`failed at: ${failedStage || 'setup'}`)
  console.log(redact(String(error instanceof Error ? error.message : error)).slice(0, 3000))
  for (const terminal of transcripts.slice(-3))
    console.log(`--- ${terminal.label}\n${redact(terminal.text).split('\n').slice(-20).join('\n')}`)
  for (const installation of installations.filter((each) => each.project))
    for (const log of await installation.logs().catch(() => []))
      console.log(`--- ${log.name}\n${redact(log.text).split('\n').slice(-8).join('\n')}`)
  process.exitCode = 1
} finally {
  clearTimeout(deadline)
  await browser?.close()
  cleanup()
  // A scenario that was still running has nothing left to run against.
  process.exit()
}
