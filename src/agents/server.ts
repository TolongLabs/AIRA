import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AgentLimits } from './limits.js'
import { handleMcp } from './mcp.js'
import { AgentError, type AgentRuntime, type AgentsService, type Login } from './types.js'

const leaveLimit = 1024

/** The whole body, or null when it passes the limit, takes over 2 seconds or stops. Nothing stays attached. */
function smallBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    function done(body: Buffer | null) {
      clearTimeout(timer)
      req.off('data', data).off('end', end).off('error', stop).off('close', stop).pause()
      resolve(body)
    }
    function data(chunk: Buffer) {
      size += chunk.length
      if (size > leaveLimit) done(null)
      else chunks.push(chunk)
    }
    const end = () => done(Buffer.concat(chunks))
    const stop = () => done(null)
    const timer = setTimeout(stop, 2000)
    req.on('data', data).on('end', end).on('error', stop).on('close', stop)
  })
}

export function createAgentServer(runtime: AgentRuntime, login: Login, service: AgentsService): Server {
  const { publicUrl, maxFileBytes } = runtime.config
  const url = new URL(publicUrl)
  if (url.protocol !== 'https:' || url.origin !== publicUrl) throw new Error('Invalid agents public URL')
  const limits = new AgentLimits()

  /** No login (docs/trd/agents.md#leaving). Every call the listener accepts gets the same empty 204. */
  async function leave(req: IncomingMessage, res: ServerResponse) {
    // The request belongs to the route that admitted it, whatever arrives while its body is read.
    const admittedOn = runtime.route?.()
    const { clientIpHeader } = runtime.config
    const header = req.headers[clientIpHeader.toLowerCase()]
    const address = clientIpHeader && typeof header === 'string' ? header : ''
    const admitted = limits.admitLeave(address, runtime.now().getTime())
    // A call over the rate limit, or one that declares too much, is answered without reading it.
    const read = admitted && !(Number(req.headers['content-length']) > leaveLimit)
    const body = read ? await smallBody(req) : null
    if (runtime.held?.() === false || runtime.route?.() !== admittedOn)
      return res.writeHead(503, { Connection: 'close' }).end()
    // The answer is written before the lookup. A caller on the same connection may still measure a difference.
    res.writeHead(204, body ? {} : { Connection: 'close' }).end()
    if (!body) return
    let id: unknown
    try {
      id = JSON.parse(body.toString())?.client_session_id
    } catch {
      return
    }
    if (typeof id !== 'string') return
    try {
      service.leave(id)
    } catch {
      runtime.log('agents.leave_failed', {})
    }
  }

  async function route(req: IncomingMessage, res: ServerResponse) {
    // The listener closes after a revoke. Refuse what arrives before it has.
    if (runtime.held?.() === false) return res.writeHead(503, { Connection: 'close' }).end()
    const { host, origin, authorization } = req.headers
    if (host !== url.host || req.headersDistinct.host?.length !== 1 || (origin !== undefined && origin !== publicUrl))
      return res.writeHead(403).end()

    const path = req.url ?? ''
    if (path === '/healthz' && req.method === 'GET') return res.writeHead(204).end()
    if (path === '/mcp') {
      if (req.method === 'GET' || req.method === 'DELETE') return res.writeHead(405, { Allow: 'POST' }).end()
      if (req.method !== 'POST') return res.writeHead(404).end()
      const token = /^Bearer +([^\s]+)$/i.exec(authorization ?? '')?.[1]
      const actor = token && req.headersDistinct.authorization?.length === 1 ? login.verify(token) : null
      if (actor?.door !== 'mcp')
        return res
          .writeHead(401, {
            'WWW-Authenticate': `Bearer resource_metadata="${publicUrl}/.well-known/oauth-protected-resource/mcp", scope="sessions"`
          })
          .end()
      const retry = limits.retryAfter(actor.connectionId, runtime.now().getTime())
      if (retry) return res.writeHead(429, { 'Retry-After': retry }).end()
      return handleMcp(req, res, runtime, service, actor, limits)
    }

    if (path === '/sessions/leave' && req.method === 'POST') return leave(req, res)

    const token = /^\/files\/([A-Za-z0-9_-]+)$/.exec(path)?.[1]
    if (token && req.method === 'PUT') {
      // Even a missing or incorrect length spends the one-time grant.
      const length = Number(req.headers['content-length'] ?? -1)
      try {
        await service.storeFile(token, length, req.iterator({ destroyOnReturn: false }))
        return res.writeHead(204).end()
      } catch (error) {
        const missing = error instanceof AgentError && error.code === 'no_file_request'
        return res.writeHead(missing ? 404 : length > maxFileBytes ? 413 : 400, { Connection: 'close' }).end()
      }
    }
    if (!(await login.handle(req, res))) res.writeHead(404).end()
  }

  const server = createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, (req, res) => {
    route(req, res).catch(() => {
      if (res.headersSent) res.destroy()
      else res.writeHead(500, { Connection: 'close' }).end()
    })
  })
  server.maxConnections = 200
  return server
}
