import type { Client } from './clients.js'
import { script, style } from './connect-assets.js'
import { setupCommands } from './facts.js'
import type { ClientApp } from './types.js'

const names: Record<ClientApp, string> = {
  'claude-code': 'Claude Code',
  opencode: 'OpenCode',
  codex: 'Codex',
  unknown: 'Your App'
}

const scopes: Record<ClientApp, string> = {
  'claude-code':
    'This connection covers one project, unless you added it with "--scope user". Then it covers every project on this computer.',
  opencode:
    'This connection covers one project, unless you added it with "--global". Then it covers every project on this computer.',
  codex:
    "Codex uses this connection in every project on this computer, unless you put it in one project's own .codex/config.toml.",
  unknown: "Check your app's settings: this connection may cover every project on this computer."
}

const paths = {
  monitor: '<rect x="1.5" y="2.25" width="15" height="10.5" rx="1.5"/><path d="M6 15.75h6M9 12.75v3"/>',
  send: '<path d="M10.9 16.26a.38.38 0 0 0 .7-.01L16.48 2a.37.37 0 0 0-.48-.48L1.75 6.4a.38.38 0 0 0-.01.7l5.94 2.39a1.5 1.5 0 0 1 .84.83zM16.39 1.61 8.19 9.81"/>',
  clock: '<circle cx="9" cy="9" r="7.5"/><path d="M9 4.5V9h3"/>',
  alert: '<circle cx="9" cy="9" r="7.5"/><path d="M9 6v3M9 12h.01"/>',
  next: '<path d="m6.75 4.5 4.5 4.5-4.5 4.5"/>'
}

function icon(name: keyof typeof paths, extra = '') {
  return `<svg class="icon ${extra}" viewBox="0 0 18 18" aria-hidden="true">${paths[name]}</svg>`
}

const brand = `<div class="brand" role="img" aria-label="AIRA">
<svg width="44" height="44" viewBox="0 0 44 44"><path fill-rule="evenodd" d="M20.9 11h2.2v2.1h-2.2zM21.56 13.1h.88v3.14h-.88zM11 19.38l4.4-4.19h13.2l4.4 4.19v8.38H11zM14.85 22h5.5v2.62h-5.5zM23.65 22h5.5v2.62h-5.5zM17.6 29.33h8.8V33h-8.8z"/></svg>
<svg width="74" height="15" viewBox="0 0 74 15"><path d="M4.29656 12.12V8.78H14.6366V12.12H4.29656ZM12.2766 0L19.0966 15H14.6766L8.95656 1.76H10.1566L4.41656 15H0L6.81656 0H12.2766ZM24.5172 0H28.6572V15H24.5172V0ZM38.3108 6.56H43.7708C44.4374 6.56 44.9574 6.40667 45.3308 6.1C45.7041 5.79333 45.8908 5.36667 45.8908 4.82C45.8908 4.26 45.7041 3.83333 45.3308 3.54C44.9574 3.23333 44.4374 3.08 43.7708 3.08H37.7308L39.5908 1.1V15H35.4508V0H44.3508C45.4974 0 46.4974 0.206666 47.3508 0.619999C48.2041 1.02 48.8708 1.58 49.3508 2.3C49.8308 3.00667 50.0708 3.84667 50.0708 4.82C50.0708 5.76667 49.8308 6.6 49.3508 7.32C48.8708 8.04 48.2041 8.6 47.3508 9C46.4974 9.4 45.4974 9.6 44.3508 9.6H38.3108V6.56ZM40.5508 7.98H45.2108L50.5908 15H45.7908L40.5508 7.98ZM59.0895 12.12V8.78H69.4295V12.12H59.0895ZM67.0695 0L73.8895 15H69.4695L63.7495 1.76H64.9495L59.2095 15H54.7895L61.6095 0H67.0695Z"/></svg></div>`

const summary = [
  ['monitor', 'What AIRA Gets', 'Session name, project folder name, status and short messages.'],
  ['send', 'Where It Goes', 'Your own DM. A group only when you confirm it.'],
  ['clock', 'How Long It Stays', 'Messages: up to 24 hours. Names: up to 30 days after you disconnect.']
] as const

function escapeHtml(value: string) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function steps(step: number, label: string) {
  const bars = [1, 2, 3].map((n) => (n <= step ? '<i class="on"></i>' : '<i></i>')).join('')
  return `<div class="steps">${bars}<span>Step ${step} of 3 · ${label}</span></div>`
}

function heading(title: string, text: string) {
  return `<div aria-live="polite"><h1 tabindex="-1">${title}</h1><p>${text}</p></div>`
}

function codeBox(value: string, extra = '') {
  return `<div class="code ${extra}"><code>${escapeHtml(value)}</code><button type="button" class="copy" aria-live="polite">Copy</button></div>`
}

function note(text: string) {
  return `<p class="note">${icon('alert', 'amber')}<span>${text}</span></p>`
}

export function pagePolicy(nonce: string) {
  return `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' http://localhost:* http://127.0.0.1:* http://[::1]:* https://localhost:* https://127.0.0.1:* https://[::1]:*; connect-src 'self'; font-src data:; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`
}

function page(nonce: string, body: string) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect This Agent To AIRA</title>
<style nonce="${nonce}">${style}</style></head><body><main>${brand}<div class="card">${body}</div></main></body></html>`
}

export function errorPage(nonce: string) {
  return page(
    nonce,
    `<section>${icon('alert', 'big down')}${heading('Cannot Connect', 'Start a new login in your agent.')}</section>
<script nonce="${nonce}">${script}</script>`
  )
}

export function consentPage(
  nonce: string,
  client: Client,
  request: string,
  token: string,
  id: string,
  publicUrl: string
) {
  // Cloudflare ends the encrypted connection for every address under workers.dev.
  const carrier = new URL(publicUrl).hostname.endsWith('.workers.dev') ? ' and Cloudflare' : ''
  return page(
    nonce,
    `<section id="consent">${steps(1, 'Review')}<div class="split"><div class="stack">
${heading(`Connect ${names[client.app]} to AIRA`, 'Get its results and questions in your WhatsApp DM.')}
<p class="brief">AIRA gets names, status and short messages, and sends them to your DM. It keeps messages for up to 24 hours, and names for up to 30 days after you disconnect.</p>
${client.source === 'registered' ? '<span class="badge">App Not Verified</span>' : ''}
<ul class="summary">${summary.map(([name, title, text]) => `<li><span class="icon-box">${icon(name)}</span><div><b>${title}</b><span>${text}</span></div></li>`).join('')}</ul></div>
<form method="post" action="/oauth/connect">
<input type="hidden" name="login_id" value="${escapeHtml(id)}">
<input type="hidden" name="request" value="${escapeHtml(request)}">
<input type="hidden" name="csrf" value="${escapeHtml(token)}">
${note(`Your agent writes these messages and could include something sensitive. AIRA’s operator${carrier} could read them in transit.`)}
<button type="button" class="toggle" id="open-details">Privacy Details${icon('next')}</button>
<label class="field">Computer Name<input type="text" name="machine" maxlength="64" autocomplete="off" required><small>Suggested by your browser. You can change it.</small></label>
<label class="consent"><input type="checkbox" name="consent" autocomplete="off" required>I understand and want to connect this agent.</label>
<button type="submit">Connect</button></form></div></section>
<section id="details" hidden>${steps(1, 'Review')}
<div><h1 tabindex="-1">Privacy Details</h1><p id="details-page">What happens to your messages.</p></div>
<ul class="details">${summary.map(([, title, text]) => `<li data-summary><b>${title}</b>${text}</li>`).join('')}
<li>AIRA cannot open your session, transcript or files. It gets a file only when you ask for one. It sends your agent’s own words and shortens long messages.</li>
<li>AIRA’s AI provider gets a message only when you reply “explain this”. If you ask about sessions in plain words, it gets their names, projects, computers, apps, status and times. Its rules apply. Commands such as /dev avoid this.</li>
<li>WhatsApp keeps its own copy of the chat. AIRA’s WhatsApp link can hold recent messages in memory for more than a day.</li>
<li>Sessions go when you disconnect, or after seven silent days. Your computer’s name and the session names of missed messages can stay for 30 more days. IDs of messages, without text, stay for a week if you sent them, and for a year after the session ends if AIRA did.</li>
<li>If AIRA is off when a message is due for deletion, it is deleted at the next start. Names, projects and status can stay in backups after you delete them.</li>
<li>A session name used in normal chat stays in that chat’s history, even after you stop sharing it.</li>
<li>${escapeHtml(scopes[client.app]).replace(/&quot;.+?&quot;/, '<span class="whole">$&</span>')} Leaving sensitive projects out is the strongest protection.</li></ul>
<div class="pair"><button type="button" id="back">Back</button><button type="button" id="next" hidden>Next</button></div></section>
${approval(nonce, id, client.app)}`
  )
}

export function waitingPage(nonce: string, id: string, code: string, app: ClientApp) {
  return page(nonce, approval(nonce, id, app, code))
}

// Native form posts under no-referrer can have a null Origin. Fetch in CORS mode keeps the
// exact origin while continuing to omit the Referer on the form and the loopback callback.
function approval(nonce: string, id: string, app: ClientApp, code = '') {
  const login = setupCommands('').find((setup) => setup.app === app)?.commands[1]
  return `<section id="approval" data-code="${escapeHtml(code)}"${code ? '' : ' hidden'}>${steps(2, 'Approve')}
${heading('Send This to AIRA', 'Paste it into your own WhatsApp DM with AIRA.')}
${codeBox('link ' + code)}
<p class="live"><i></i><span id="status" aria-live="polite">Waiting for your message</span><time id="clock"></time></p></section>
<section id="finish" hidden>${steps(3, 'Finish')}
${heading('Is This You?', 'Finish only if you approved this in WhatsApp.')}
<dl><div><dt>Approved By</dt><dd id="name"></dd></div><div><dt>App</dt><dd>${names[app]}</dd></div>
<div><dt>Computer</dt><dd id="machine"></dd></div></dl>
<form method="post" action="/oauth/finish"><input type="hidden" name="login_id" value="${escapeHtml(id)}">
<input type="hidden" name="csrf"><button type="submit">Finish</button></form>
<p class="hint center">Not you? Close this page. Nothing will be connected.</p></section>
<section id="expired" hidden>${icon('clock', 'big amber')}
${heading('This Sign-In Expired', `Codes last ten minutes. Start again from your ${login ? 'terminal' : 'app'}.`)}
${login ? codeBox(login, 'command') : ''}<p class="hint">Nothing was connected.</p></section>
<section id="denied" hidden>${icon('alert', 'big down')}
${heading('Connection Declined', 'This request was not approved, so nothing was connected.')}
${note('If you did not start this sign-in, you can safely close this page.')}</section>
<p role="alert" id="error"></p>
<script nonce="${nonce}">${script}</script>`
}
