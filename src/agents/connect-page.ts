import type { Client } from './clients.js'
import type { ClientApp } from './types.js'

const scopes: Record<ClientApp, string> = {
  'claude-code':
    'This connection covers one project, unless you added it with "--scope user". Then it covers every project on this machine.',
  opencode:
    'This connection covers one project, unless you added it with "--global". Then it covers every project on this machine.',
  codex:
    "Codex uses this connection in every project on this machine, unless you put it in one project's own .codex/config.toml.",
  unknown: "Check your app's settings: this connection may cover every project on this machine."
}

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function page(nonce: string, body: string) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect This Agent To AIRA</title>
<style nonce="${nonce}">
:root{color-scheme:light dark;font:14px/1.55 Outfit,system-ui,sans-serif}
main{max-width:44rem;margin:auto;padding:clamp(16px,4vw,48px) 16px;overflow-wrap:anywhere}
h1{font-size:24px;line-height:1.25}h2{font-size:18px;margin:24px 0 6px}
p,ul{margin:6px 0}ul{padding-left:20px}li{margin-bottom:6px}
code{font: bold 24px "Geist Mono",monospace}
form{display:grid;gap:16px;margin-top:24px}
label{font-size:12px}button,input{font:inherit;accent-color:CanvasText}
input[type=text],button{box-sizing:border-box;border:1px solid;border-radius:10px;padding:10px 14px;min-height:44px}
input[type=text]{display:block;width:100%;font-size:16px;margin-top:4px}
button{background:CanvasText;color:Canvas;cursor:pointer;font-weight:600}
:focus-visible{outline:3px solid Highlight;outline-offset:3px}
[hidden]{display:none}
</style></head><body><main>${body}</main></body></html>`
}

export function consentPage(nonce: string, client: Client, request: string, token: string, id: string) {
  const names = { 'claude-code': 'Claude Code', opencode: 'OpenCode', codex: 'Codex', unknown: 'Unknown App' }
  return page(
    nonce,
    `<section id="consent"><p>${names[client.app]}${client.source === 'registered' ? ' (Not Verified)' : ''}</p>
<h1>Connect This Agent To AIRA</h1>
<h2>What AIRA gets</h2>
<p>Only what your agent sends: a session name, the project folder's name, a state, and short texts such as a result
or a question. AIRA cannot open your session, transcript or files. A file is sent only when you ask for one.</p>
<h2>What AIRA does with it</h2>
<p>Texts go to your own WhatsApp DM, word for word, and to a group only when you confirm it. AIRA's AI does not read them, unless you reply "explain this".</p>
<p>Each text is deleted from AIRA within 24 hours. If AIRA is switched off at that moment, it is deleted when it starts.</p>
<p>Names, projects and states are kept while you are connected, and can stay in AIRA's backups after you delete them.</p>
<h2>What you should know</h2>
<ul>
<li>Your agent writes the texts. It could include something sensitive.</li>
<li>The person who runs AIRA could read texts while they pass through the server.</li>
<li>WhatsApp keeps its own copy of every message in the chat. AIRA's WhatsApp link can hold recent messages in memory
for longer than a day.</li>
<li>When you talk to AIRA in plain words about a session, its name and state go to AIRA's AI provider, whose rules
apply. So does a message you ask it to explain. Commands such as /dev avoid this.</li>
<li>A session name used in normal chat stays in that chat's history, even after you stop sharing the session.</li>
<li>${scopes[client.app]}
Leaving sensitive projects out is the strongest protection.</li>
</ul>
<form method="post" action="/oauth/connect">
<input type="hidden" name="login_id" value="${escapeHtml(id)}">
<input type="hidden" name="request" value="${escapeHtml(request)}">
<input type="hidden" name="csrf" value="${escapeHtml(token)}">
<label><input type="checkbox" name="consent" required> I understand, and I want to connect this agent.</label>
<label>Machine Name<input type="text" name="machine" maxlength="64" placeholder="work-laptop" autocomplete="off" required></label>
<button type="submit">Connect</button></form></section>
${approval(nonce, id)}`
  )
}

export function waitingPage(nonce: string, id: string, code: string) {
  return page(nonce, approval(nonce, id, code))
}

// Native form posts under no-referrer can have a null Origin. Fetch in CORS mode keeps the
// exact origin while continuing to omit the Referer on the form and the loopback callback.
function approval(nonce: string, id: string, code?: string) {
  return `<section id="approval"${code ? '' : ' hidden'}><section id="instructions">
<h1 tabindex="-1">Link Your Machine</h1>
<p>Send this in your own WhatsApp DM to AIRA within ten minutes.</p>
<p><code>link ${escapeHtml(code ?? '')}</code></p></section>
<h1 id="status" aria-live="polite">Waiting For Approval</h1>
<form hidden method="post" action="/oauth/finish">
<input type="hidden" name="login_id" value="${escapeHtml(id)}">
<input type="hidden" name="csrf">
<button type="submit">Finish</button></form></section>
<p role="alert" id="error"></p>
<script nonce="${nonce}">
const consent = document.getElementById('consent')
const approval = document.getElementById('approval')
const form = approval.querySelector('form')
const statusLine = document.getElementById('status')
async function submit(event) {
  event.preventDefault()
  const target = event.currentTarget
  const button = target.querySelector('button')
  if (button.disabled) return
  button.disabled = true
  try {
    const response = await fetch(target.action, {
      method: 'POST', mode: 'cors', redirect: 'error',
      headers: { Accept: 'application/json' },
      body: new URLSearchParams(new FormData(target))
    })
    if (!response.ok) throw new Error()
    const result = await response.json()
    if (target === form) {
      location.assign(result.location)
      return
    }
    consent.hidden = true
    approval.querySelector('code').textContent = 'link ' + result.code
    approval.hidden = false
    approval.querySelector('h1').focus()
    poll()
  } catch {
    document.getElementById('error').textContent = 'Cannot connect. Start a new login in your agent.'
  }
}
form.addEventListener('submit', submit)
if (consent) consent.querySelector('form').addEventListener('submit', submit)
else poll()
async function poll() {
  try {
    const response = await fetch('/oauth/connect/status?login_id=' + encodeURIComponent(form.elements.login_id.value))
    if (response.status === 429) return setTimeout(poll, 1200)
    const result = await response.json()
    if (result.status === 'claimed' || result.status === 'waiting') {
      if (result.status === 'claimed') statusLine.textContent = 'Confirm In WhatsApp'
      return setTimeout(poll, 1200)
    }
    document.getElementById('instructions').hidden = true
    if (result.status === 'approved') {
      statusLine.textContent = 'Connecting As ' + result.name
      form.elements.csrf.value = result.csrf
      form.hidden = false
    } else statusLine.textContent = result.status === 'denied' ? 'Connection Denied' : 'Login Expired'
  } catch {
    statusLine.textContent = 'Cannot Check Approval. Retrying…'
    setTimeout(poll, 3000)
  }
}
</script>`
}
