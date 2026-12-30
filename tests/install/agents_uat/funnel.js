// TEST ONLY. Behaves like Funnel where the command depends on it: keeps Host, replaces the client address
// header, serves only an allowed, signed-in device, and answers `status --json` and `logout`.
const fs = require('node:fs')
const http = require('node:http')
const https = require('node:https')
const { randomBytes } = require('node:crypto')

const STATE = '/var/lib/tailscale/node.json'
const read = (path, fallback) => {
  try {
    return fs.readFileSync(path, 'utf8').trim()
  } catch {
    return fallback
  }
}
// ok | signin (until `fixture-login`) | expired (always signed out) | down (the tunnel drops every request)
const mode = () => read('/control/mode', 'ok')
const node = () => JSON.parse(read(STATE, '{}'))
const save = (value) => fs.writeFileSync(STATE, JSON.stringify(value), { mode: 0o600 })
const host = () => read('/tmp/hostname', '')
const signedIn = () => node().loggedIn === true && mode() !== 'expired'
const login = () => save({ loggedIn: true, nodeKey: 'fixture-node-key-' + randomBytes(24).toString('hex') })

const [command, ...rest] = process.argv.slice(2).filter((arg) => !arg.startsWith('--socket='))

if (command === 'status' && rest.includes('--json')) {
  const up = signedIn()
  process.stdout.write(
    JSON.stringify({
      BackendState: up ? 'Running' : 'NeedsLogin',
      AuthURL: up ? '' : read('/tmp/auth-url', ''),
      Self: {
        DNSName: host() + '.fixture.ts.net.',
        Tags: up ? ['tag:aira-agents'] : [],
        CapMap: up ? { funnel: null, https: null } : {}
      },
      CurrentTailnet: up ? { Name: 'fixture-tailnet' } : null
    })
  )
} else if (command === 'logout') {
  save({ loggedIn: false })
  fs.appendFileSync('/control/logout', host() + '\n')
} else if (command === 'fixture-login') {
  login()
} else if (command === 'serve') {
  const name = process.env.TS_HOSTNAME
  fs.writeFileSync('/tmp/hostname', name)
  fs.writeFileSync('/tmp/auth-url', 'https://login.tailscale.com/a/fixture-' + randomBytes(12).toString('hex'))
  if (!fs.existsSync(STATE) && mode() !== 'signin') login()
  const domain = name + '.fixture.ts.net'
  const config = JSON.parse(
    // biome-ignore lint/suspicious/noTemplateCurlyInString: the placeholder that Tailscale replaces
    fs.readFileSync(process.env.TS_SERVE_CONFIG, 'utf8').replaceAll('${TS_CERT_DOMAIN}', domain)
  )
  const target = new URL(config.Web[`${domain}:443`].Handlers['/'].Proxy)
  https
    .createServer(
      { key: fs.readFileSync('/fake/server.key'), cert: fs.readFileSync('/fake/server.crt') },
      (req, res) => {
        if (!signedIn() || mode() === 'down' || config.AllowFunnel?.[`${domain}:443`] !== true)
          return req.socket.destroy()
        const headers = { ...req.headers }
        delete headers['x-forwarded-for']
        headers['x-forwarded-for'] = req.socket.remoteAddress.replace('::ffff:', '')
        headers['x-forwarded-proto'] = 'https'
        const upstream = http.request(
          { host: target.hostname, port: target.port, method: req.method, path: req.url, headers },
          (answer) => {
            res.writeHead(answer.statusCode, answer.headers)
            res.flushHeaders()
            answer.pipe(res)
          }
        )
        upstream.on('error', () => (res.headersSent ? res.destroy() : res.writeHead(502).end()))
        res.on('close', () => upstream.destroy())
        req.pipe(upstream)
      }
    )
    .listen(443)
  process.on('SIGTERM', () => process.exit(0))
} else process.exit(1)
