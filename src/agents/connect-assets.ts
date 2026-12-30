import { readFileSync } from 'node:fs'

// The page policy allows no outside request, so the dashboard's own font files travel inside the page.
// scripts/copy-assets.mjs keeps this relative path valid in the built image.
function font(family: string, file: string) {
  const data = readFileSync(new URL('../../site/public/dashboard/fonts/' + file, import.meta.url)).toString('base64')
  return `@font-face{font-family:${family};src:url(data:font/woff2;base64,${data}) format('woff2');font-weight:100 900}`
}

// Colors follow the approved Figma tokens, which come from site/src/dashboard/shell.css.
export const style = `${font('Outfit', 'outfit.woff2')}${font("'Geist Mono'", 'geist-mono.woff2')}
:root{color-scheme:light dark;--ink:#102725;--muted:#364f4f;--accent:#00675c;--on-accent:#fff;--active:#d6f5ef;
--sunk:#fbfdfc;--line:#718985;--down:#bd3149;--amber:#7a4a00;--tile:#ffffffba;--edge:#ffffff96;--inset:#105a530e;
--track:#1d54501c;--shadow:#0a242114;--wash:#d4e7e4 17.3%,#edf3f1 37.8%,#b9d6d3 59.6%,#c4d9d8 81.4%;
font:14px/1.45 Outfit,system-ui,sans-serif}
@media(prefers-color-scheme:dark){:root{--ink:#eff7f5;--muted:#b0c7c2;--accent:#80e5d2;--on-accent:#0d2826;
--active:#164f47;--sunk:#14292c;--line:#637e7a;--down:#ff6b81;--amber:#ffc247;--tile:#252d2fd1;--edge:#ffffff2b;
--inset:#e5f9f811;--track:#b8e1dc21;--shadow:#0000003d;--wash:#0a1c22 17.3%,#193137 38.5%,#264347 57%,#0d242b 81.4%}}
*{box-sizing:border-box}[hidden]{display:none!important}
html{min-height:100%;background:linear-gradient(to bottom right,var(--wash)) fixed;color:var(--ink)}
body{margin:0;min-height:100vh;display:grid;grid-template-columns:100%;place-items:center}
[data-mode],[data-mode] body{height:100%;min-height:0;overflow:hidden}
[data-mode] body{grid-template-rows:100%}
main{width:100%;min-width:300px;max-width:528px;padding:20px 24px;display:grid;gap:20px;overflow-wrap:anywhere}
h1,p,ul,dl,dd{margin:0}svg{display:block;flex:none}svg.icon{width:18px;height:18px;fill:none;stroke:currentColor;
stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
.brand{display:flex;align-items:center;justify-content:center;gap:8px;fill:var(--ink)}
.card{min-width:0;padding:28px;border:1px solid var(--edge);border-radius:16px;background:var(--tile);
box-shadow:0 4px 22px var(--shadow)}
.split,.stack,form,.card section{display:grid;gap:18px;grid-template-columns:minmax(0,1fr)}
h1{font-size:26px;font-weight:600;line-height:1.22;letter-spacing:-.03em}h1:focus-visible{outline:none}
h1+p{color:var(--muted);margin-top:6px}
.steps{display:grid;grid-template-columns:repeat(3,1fr);gap:8px 6px;font-size:12px;font-weight:500;color:var(--muted)}
.steps i{height:4px;border-radius:2px;background:var(--track)}.steps i.on{background:var(--accent)}
.steps span{grid-column:1/-1}
.badge{justify-self:start;padding:4px 10px;border-radius:8px;background:var(--inset);color:var(--amber);
font-size:12px;font-weight:500}
.summary{display:grid;gap:14px;padding:0;list-style:none}.summary li{display:flex;gap:12px}
.summary .icon-box{display:grid;place-items:center;flex:none;width:36px;height:36px;border-radius:10px;
background:var(--active);color:var(--accent)}
.summary b,.details b{display:block;font-size:14px;font-weight:600;color:var(--ink)}
.summary span,.details{font-size:13px;color:var(--muted)}
.note{display:flex;gap:10px;padding:12px 14px;border-radius:12px;background:var(--inset);font-size:13px}
.amber{color:var(--amber)}.down{color:var(--down)}svg.big{width:28px;height:28px}
.details{display:grid;gap:10px;padding:0 0 0 13px}.details li{padding:0}.details li::marker{font-size:10px}
button{font:600 15px/1.3 Outfit,system-ui,sans-serif;cursor:pointer;border:0;border-radius:10px;min-height:44px;
padding:0 16px;background:var(--accent);color:var(--on-accent)}
button:disabled{opacity:.6;cursor:default}
button.toggle{display:flex;justify-content:space-between;align-items:center;min-height:24px;padding:0;
background:none;color:var(--accent);font-size:14px;font-weight:500;text-align:left}
#back:has(+:not([hidden])){background:none;border:1px solid var(--accent);color:var(--accent)}
button.copy{min-height:42px;border-radius:8px;background:var(--active);color:var(--accent);font-size:14px}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.field{display:grid;gap:6px;font-size:12px;font-weight:500}.field small{font-size:12px;font-weight:400;color:var(--muted)}
input[type=text]{width:100%;height:44px;padding:0 14px;border:1px solid var(--line);border-radius:10px;
background:var(--sunk);color:var(--ink);-webkit-text-fill-color:var(--ink);font:16px Outfit,system-ui,sans-serif}
.consent{display:flex;gap:10px;align-items:center;cursor:pointer}
input[type=checkbox]{appearance:none;flex:none;display:grid;place-items:center;width:22px;height:22px;margin:0;
border:1px solid var(--line);border-radius:6px;background:var(--sunk);cursor:pointer}
input[type=checkbox]:checked{background:var(--accent);border-color:var(--accent)}
input[type=checkbox]:checked::after{content:'';width:6px;height:11px;margin-top:-3px;
border:solid var(--on-accent);border-width:0 2px 2px 0;transform:rotate(45deg)}
.pair{display:flex;gap:10px}.pair button{flex:1}
.code{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:16px;border:1px solid var(--line);
border-radius:12px;background:var(--sunk)}
code{font:600 26px/1.2 'Geist Mono',ui-monospace,monospace;user-select:all}.code.command code{font-size:15px}
.live{display:flex;align-items:center;gap:10px;font-size:13px;font-weight:500}
.live i{flex:none;width:8px;height:8px;border-radius:50%;background:var(--accent);animation:pulse 1.6s infinite}
.live time{margin-left:auto;font-weight:400;color:var(--muted);font-variant-numeric:tabular-nums}
@keyframes pulse{50%{opacity:.35}}@media(prefers-reduced-motion:reduce){.live i{animation:none}}
dl{display:grid;gap:8px;padding:18px;border-radius:12px;background:var(--inset)}
dl div{display:flex;justify-content:space-between;gap:16px}dt{color:var(--muted)}dd{font-weight:600;text-align:right}
.whole{white-space:nowrap}.hint{font-size:13px;color:var(--muted)}.center{text-align:center}
#error{margin-top:12px;color:var(--down);font-size:13px}.brief{display:none}#error:empty{display:none}
@media(max-width:560px){main{padding:14px}.card{padding:20px}}
[data-mode=compact] main,[data-mode=small] main,[data-mode=columns] main{padding:14px;gap:12px}
[data-mode=compact] .card,[data-mode=small] .card,[data-mode=columns] .card{padding:16px 20px}
:is([data-mode=compact],[data-mode=small],[data-mode=columns]) :is(.split,.stack,form,.card section){gap:12px}
:is([data-mode=compact],[data-mode=columns]) .summary{gap:8px}
:is([data-mode=compact],[data-mode=small],[data-mode=columns]) .field small{display:none}
[data-mode=compact] h1,[data-mode=columns] h1{font-size:22px}
[data-mode=small] main{padding:8px 14px;gap:8px}[data-mode=small] h1{font-size:19px}
[data-mode=small] #consent :is(.summary,h1+p){display:none}
[data-mode=small] #consent .brief{display:block;font-size:13px;color:var(--muted)}
[data-mode=columns] main{max-width:908px}
[data-mode=columns] .split{grid-template-columns:repeat(2,minmax(0,1fr));gap:28px;align-items:start}
[data-mode=columns] .details{display:block;columns:2;column-gap:41px}
[data-mode=columns] .details li{break-inside:avoid;margin-bottom:10px}`

// Runs in the page. It picks the first layout that fits the window, then shrinks the card as a last resort.
export const script = `
const root = document.documentElement
const shell = document.querySelector('main')
const get = (id) => document.getElementById(id)
const consent = get('consent')
const details = get('details')
const approval = get('approval')
const points = details ? [...details.querySelectorAll('li')] : []
let page = 0
const fits = () => shell.offsetHeight <= innerHeight
function layout(modes) {
  for (const mode of modes) {
    root.dataset.mode = mode
    if (fits()) return mode
  }
  return modes.at(-1)
}
function choose() {
  return layout(innerWidth >= 720 ? ['full', 'columns'] : ['full', 'compact', 'small'])
}
function paginate(extra) {
  const items = points.filter((item) => extra || !('summary' in item.dataset))
  const show = (from, to) => {
    for (const item of points) item.hidden = true
    for (const item of items.slice(from, to)) item.hidden = false
  }
  const label = get('details-page')
  const held = document.activeElement
  const next = get('next')
  label.textContent = 'What happens to your messages.'
  next.hidden = true
  show(0)
  choose()
  if (fits()) {
    page = 0
    if (held === next) get('back').focus()
    return
  }
  next.hidden = false
  const pages = []
  for (let from = 0; from < items.length; ) {
    let to = from + 1
    while (to < items.length && (show(from, to + 1), fits())) to++
    pages.push([from, to])
    from = to
  }
  page = Math.min(page, pages.length - 1)
  show(...pages[page])
  label.textContent = 'Page ' + (page + 1) + ' of ' + pages.length
  next.hidden = page === pages.length - 1
  if (held === next) (next.hidden ? get('back') : next).focus()
}
function fit() {
  shell.style.transform = ''
  if (details && !details.hidden) {
    // The small layout moves the summary into the details, so measure the first view before this one.
    details.hidden = true
    consent.hidden = false
    const small = choose() === 'small'
    consent.hidden = true
    details.hidden = false
    paginate(small)
  } else if (consent && !consent.hidden) choose()
  else root.dataset.mode = 'full'
  const scale = Math.min(1, innerHeight / shell.offsetHeight, innerWidth / shell.offsetWidth)
  if (scale < 1) shell.style.transform = 'scale(' + scale + ')'
}
function show(view, focus) {
  for (const id of ['consent', 'details', 'approval', 'finish', 'expired', 'denied'])
    if (get(id)) get(id).hidden = id !== view
  fit()
  if (focus) get(view).querySelector(focus).focus()
}
addEventListener('resize', fit)
document.fonts.ready.then(fit)
// A screen reader repeats every rewrite of live text, so write only a change.
function write(element, text) {
  if (element.textContent !== text) element.textContent = text
}
let copied
for (const button of document.querySelectorAll('.copy'))
  button.addEventListener('click', async () => {
    const code = button.parentElement.querySelector('code')
    const text = code.textContent
    try {
      await navigator.clipboard.writeText(text)
      // The command can change while the browser copies.
      if (code.textContent !== text) return
      write(button, 'Copied')
      clearTimeout(copied)
      copied = setTimeout(() => write(button, 'Copy'), 2000)
    } catch {
      getSelection().selectAllChildren(code)
    }
  })
function computer() {
  const agent = navigator.userAgent
  const names = { iPhone: 'iPhone', iPad: 'iPad', Android: 'Android', CrOS: 'Chromebook', Windows: 'Windows PC', Mac: 'Mac' }
  for (const [part, name] of Object.entries(names)) if (agent.includes(part)) return name
  return agent.includes('Linux') ? 'Linux PC' : ''
}
if (consent) {
  const field = consent.querySelector('[name=machine]')
  field.value ||= computer()
  // A page restored by Back must ask for consent again.
  addEventListener('pageshow', () => (consent.querySelector('[name=consent]').checked = false))
  if (!field.value) field.nextElementSibling.textContent = 'You will see this name in WhatsApp.'
  const close = () => show('consent', '.toggle')
  get('open-details').addEventListener('click', () => {
    page = 0
    show('details', 'h1')
  })
  get('next').addEventListener('click', () => {
    page++
    show('details', 'h1')
  })
  get('back').addEventListener('click', () => {
    if (!page) return close()
    page--
    show('details', 'h1')
  })
  details.addEventListener('keydown', (event) => event.key === 'Escape' && close())
}
const form = get('finish')?.querySelector('form')
let code = approval?.dataset.code
let ends = 0
let ticking
let state = 'waiting'
function clock() {
  const left = Math.max(0, Math.ceil((ends - Date.now()) / 1000))
  get('clock').textContent = 'Expires in ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0')
  if (!left) end('expired')
}
function end(view) {
  if (state === 'ended') return
  state = 'ended'
  clearInterval(ticking)
  fail('')
  show(view, 'h1')
}
function fail(text) {
  if (get('error').textContent === text) return
  get('error').textContent = text
  fit()
}
// The server's ten minutes start after this was sent, so the clock never runs past them.
function wait(sent) {
  approval.querySelector('code').textContent = 'link ' + code
  ends = sent + 600000
  show('approval', 'h1')
  clock()
  ticking = setInterval(clock, 1000)
  poll()
}
async function submit(event) {
  event.preventDefault()
  const target = event.currentTarget
  const button = target.querySelector('[type=submit]')
  if (button.disabled) return
  button.disabled = true
  const sent = Date.now()
  fail('')
  try {
    const response = await fetch(target.action, {
      method: 'POST', mode: 'cors', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Accept: 'application/json' },
      body: new URLSearchParams(new FormData(target))
    })
    // The page may have said that nothing was connected. An unused grant ends by itself.
    if (target === form) clock()
    if (state === 'ended') return
    // A refusal is final. A server or network fault can be tried again.
    if (response.status >= 400 && response.status < 500 && response.status !== 429)
      return fail('Cannot connect. Start a new login in your agent.')
    if (!response.ok) throw new Error()
    const result = await response.json()
    if (target === form) clock()
    if (state === 'ended') return
    if (target === form) {
      clearInterval(ticking)
      location.assign(result.location)
      return
    }
    code = result.code
    wait(sent)
  } catch {
    if (state === 'ended') return
    button.disabled = false
    // AIRA may have accepted it before the answer was lost. Then only a new login works.
    fail('No answer. Try again, or start a new login in your agent.')
  }
}
async function poll() {
  if (state === 'ended') return
  clock()
  if (state === 'ended') return
  try {
    const response = await fetch('/oauth/connect/status?login_id=' + encodeURIComponent(form.elements.login_id.value))
    if (response.status === 429) return setTimeout(poll, 1200)
    if (response.status === 400) return end('expired')
    if (!response.ok) throw new Error()
    const result = await response.json()
    // The answer can arrive after the deadline.
    clock()
    if (state === 'ended') return
    if (result.status === 'claimed' || result.status === 'waiting') {
      const claimed = result.status === 'claimed'
      if (claimed && state !== 'claimed') {
        state = 'claimed'
        approval.querySelector('h1').textContent = 'Now Confirm It'
        approval.querySelector('h1+p').textContent =
          'Read AIRA’s message in WhatsApp first. If everything there is right, reply with this.'
        approval.querySelector('code').textContent = 'yes ' + code
        clearTimeout(copied)
        write(approval.querySelector('.copy'), 'Copy')
        fit()
      }
      write(get('status'), claimed ? 'Waiting for your reply' : 'Waiting for your message')
      return setTimeout(poll, 1200)
    }
    if (result.status === 'approved') {
      get('name').textContent = result.name
      get('machine').textContent = result.machine
      form.elements.csrf.value = result.csrf
      // The same deadline holds for Finish, so the clock keeps running.
      show('finish', 'h1')
    } else end(result.status === 'denied' ? 'denied' : 'expired')
  } catch {
    if (state === 'ended') return
    write(get('status'), 'Cannot check. Retrying…')
    setTimeout(poll, 3000)
  }
}
form?.addEventListener('submit', submit)
if (consent) consent.querySelector('form').addEventListener('submit', submit)
if (approval && !consent) wait(Date.now() - performance.now())
else fit()
`
