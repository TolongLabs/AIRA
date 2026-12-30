import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { AgentLimits } from './limits.js'
import { handleMcp } from './mcp.js'
import { AgentError, type AgentRuntime, type AgentsService, type Login } from './types.js'

export function createAgentServer(runtime: AgentRuntime, login: Login, service: AgentsService): Server {
  const { publicUrl, maxFileBytes } = runtime.config
  const url = new URL(publicUrl)
  if (url.protocol !== 'https:' || url.origin !== publicUrl) throw new Error('Invalid agents public URL')
  const limits = new AgentLimits()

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
