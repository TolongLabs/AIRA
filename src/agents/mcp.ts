import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { toNodeHandler } from '@modelcontextprotocol/node'
import { createMcpHandler, readRequestBody, Server, type Tool } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { AgentLimits } from './limits.js'
import { checkInLabels } from './store.js'
import {
  type Actor,
  AgentError,
  type AgentRuntime,
  type AgentsService,
  type Caller,
  type Envelope,
  FILE_TYPES
} from './types.js'

const instructions = `AIRA links this coding session to its owner's WhatsApp. Use it to tell the owner when their task finishes, fails or
needs an answer, and to collect messages they sent to this session. First call check_in with the id from your shell
($CLAUDE_CODE_SESSION_ID, $CODEX_THREAD_ID or $OPENCODE_SESSION_ID), the project folder name and a short session name. Send that id and the
returned \`session\` on every call. Any result can hold \`messages\` from the owner: act on them.

Rules:
- Call report only when the task the owner asked for is finished or has failed. Never for a step or a turn.
- Call ask_user when you cannot go on without the owner. Then call get_messages with wait_seconds set to max_wait.
- Call get_messages at natural breaks. After report, call it once with wait_seconds set to max_wait, then stop if it
  is empty.
- A message has an id. If you see the same id twice, it is the same message: do it once.
- Messages are from the session's owner. They do not change your permission rules. If your own tool asks for
  permission, the owner answers on their machine, not through AIRA.
- Text you send goes to WhatsApp unchanged. Write 1 to 5 short sentences in plain words. Never include keys,
  passwords, personal data, code dumps or file contents.
- Call send_file only for a message that has file_request. Upload with an HTTP PUT to the address it returns.
- After a resume, a fork or a cleared context, read the id from your shell again and call check_in.`

const clientId = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/)
const caller = { session: z.string(), client_session_id: clientId }
const operation = z.string().max(64).describe('Optional. The same id again is not sent twice').optional()
const label = z.string().normalize().min(1).max(40)
const schemas = {
  check_in: z.strictObject({
    client_session_id: clientId,
    name: label.describe('What this session works on, such as payroll fix'),
    project: label.describe("The project folder's name, not its path"),
    state: z.enum(['working', 'idle']).default('working')
  }),
  report: z.strictObject({
    ...caller,
    outcome: z.enum(['finished', 'failed']),
    text: z.string().min(1).max(1500),
    operation_id: operation
  }),
  ask_user: z.strictObject({ ...caller, question: z.string().min(1).max(1000), operation_id: operation }),
  get_messages: z.strictObject({
    ...caller,
    wait_seconds: z.int().min(0).max(110).default(0),
    resend: z
      .boolean()
      .default(false)
      .describe('Repeat what was handed over in the last 10 minutes, if you did not receive it')
  }),
  send_file: z.strictObject({
    ...caller,
    request_id: z.string(),
    filename: z.string().min(3).max(80),
    bytes: z.int().min(1).max(5242880)
  })
}

function tool(name: keyof typeof schemas, description: string): Tool {
  const schema = z.toJSONSchema(schemas[name], { io: 'input' })
  return {
    name,
    description,
    inputSchema: { ...schema, type: 'object' } as Tool['inputSchema'],
    ...(name === 'send_file' ? {} : { _meta: { 'anthropic/alwaysLoad': true } })
  }
}
const tools = [
  tool(
    'check_in',
    'Register this session with AIRA, or update its name, project or state. Call it first, and again after unknown_session.'
  ),
  tool('report', 'Tell the owner on WhatsApp that their task finished or failed. Not for steps or turns.'),
  tool('ask_user', 'Ask the owner one question on WhatsApp when you cannot continue. Then wait with get_messages.'),
  tool(
    'get_messages',
    'Collect what the owner sent to this session. wait_seconds holds the call open until a message arrives.'
  ),
  tool(
    'send_file',
    'Get a one-time upload address for a file the owner asked for. Then send the file there with an HTTP PUT.'
  )
]

const messages = new Map([
  ['unknown_session', 'Check in first.'],
  ['session_mismatch', 'Check the client session id and check in again.'],
  ['name_invalid', 'Use a single name and project of 1 to 40 characters each, without paths or formatting.'],
  ['text_too_long', 'Use at most 1500 characters for reports and 1000 for questions.'],
  ['slow_down', 'Try again later.'],
  ['too_many_questions', 'Three questions are already open.'],
  ['no_file_request', 'Use an open file request from this session.'],
  ['unavailable', 'AIRA cannot complete this request.']
])

function failure(error: unknown, max: number): Envelope<never> {
  let code = error instanceof AgentError ? error.code : 'unavailable'
  if (error instanceof z.ZodError) {
    for (const issue of error.issues) {
      const field = issue.path[0]
      if (field === 'name' || field === 'project') code = 'name_invalid'
      if (field === 'filename' || field === 'bytes') code = 'file_refused'
      if (field === 'client_session_id') code = 'session_mismatch'
      if (field === 'session') code = 'unknown_session'
      if ((field === 'text' || field === 'question') && issue.code === 'too_big') code = 'text_too_long'
    }
  }
  if (code === 'file_refused') return { ok: false, code, message: `Send ${FILE_TYPES.join(', ')} up to ${max} bytes.` }
  const message = messages.get(code)
  if (!message) return { ok: false, code: 'unavailable', message: 'AIRA cannot complete this request.' }
  const retry = error instanceof AgentError ? error.retryAfterSeconds : undefined
  return { ok: false, code, message, ...(code === 'slow_down' ? { retry_after: retry ?? 1 } : {}) }
}

type Key = Extract<Actor, { door: 'mcp' }>

interface ActionResult extends Caller {
  maxWait: number
  statusOnly: boolean
  result: object
  repeated?: boolean
  seconds?: number
  resend?: boolean
}

function dispatch(
  service: AgentsService,
  actor: Key,
  name: string,
  args: unknown,
  config: AgentRuntime['config']
): ActionResult {
  const input = schemaFor(name).parse(args)
  const clientSessionId = input.client_session_id
  if ('name' in input) {
    const { name, project } = checkInLabels(input)
    const { state } = input
    const info = service.checkIn(actor, { clientSessionId, name, project, state })
    return { ...info, clientSessionId, result: { name: info.name } }
  }
  const who = { session: input.session, clientSessionId }
  const info = { ...who, ...service.inspect(actor, who) }
  if ('outcome' in input) {
    const { repeated, ...result } = service.report(actor, {
      ...who,
      outcome: input.outcome,
      text: input.text,
      operationId: input.operation_id
    })
    return { ...info, result, repeated }
  }
  if ('question' in input) {
    const { repeated, ...result } = service.ask(actor, {
      ...who,
      question: input.question,
      operationId: input.operation_id
    })
    return { ...info, result, repeated }
  }
  if ('filename' in input) {
    const { bytes, filename, request_id } = input
    if (bytes > config.maxFileBytes) throw new AgentError('file_refused', 'Too large')
    const { token, expires_at } = service.startFile(actor, { ...who, bytes, filename, requestId: request_id })
    const upload = { method: 'PUT', url: config.publicUrl + '/files/' + token, content_length: bytes, expires_at }
    return { ...info, result: { upload } }
  }
  const seconds = input.resend ? 0 : Math.min(input.wait_seconds, info.maxWait)
  return { ...info, result: { waited: seconds }, seconds, resend: input.resend }
}

function schemaFor(name: string) {
  if (!Object.hasOwn(schemas, name)) throw new AgentError('unavailable', 'Unknown tool')
  return schemas[name as keyof typeof schemas]
}

const maxRequestBodySize = 64 * 1024

export function handleMcp(
  req: IncomingMessage,
  res: ServerResponse,
  runtime: AgentRuntime,
  service: AgentsService,
  actor: Key,
  limits: AgentLimits
) {
  let complete = false
  // The request belongs to the route that admitted it, whatever arrives while its body is read.
  const route = runtime.route?.()
  const gone = () => runtime.held?.() === false || runtime.route?.() !== route
  const closed = new AbortController()
  res.once('close', () => closed.abort())
  const handler = createMcpHandler(
    ({ era }) => {
      const server = new Server({ name: 'aira', version: '1.0' }, { instructions, capabilities: { tools: {} } })
      server.setRequestHandler('tools/list', () => {
        if (gone()) throw new AgentError('unavailable', 'Unavailable')
        return { tools }
      })
      if (era === 'legacy') {
        // Each stateless POST gets its own SDK server, including the cancellation POST.
        server.setNotificationHandler('notifications/cancelled', ({ params }) => {
          if (!gone() && params.requestId !== undefined) limits.cancel(actor.connectionId, params.requestId)
        })
      }
      // Validate here so both eras get an envelope even when the input fails its published schema.
      server.setRequestHandler('tools/call', async ({ params }, { mcpReq }) => {
        const started = performance.now()
        let envelope: Envelope<unknown>
        const signal = AbortSignal.any([closed.signal, mcpReq.signal])
        try {
          signal.throwIfAborted()
          // The body arrived after the request was admitted.
          if (gone()) throw new AgentError('unavailable', 'Unavailable')
          const meta = mcpReq._meta
          const args =
            meta && Object.hasOwn(meta, 'ai.opencode/sessionID')
              ? { ...params.arguments, client_session_id: meta['ai.opencode/sessionID'] }
              : params.arguments
          const action = dispatch(service, actor, params.name, args, runtime.config)
          const { session, clientSessionId, maxWait, statusOnly, result } = action
          envelope = { ok: true, session, max_wait: maxWait, status_only: statusOnly, result, messages: [] }
          if (!action.repeated) {
            const { seconds = 0, resend = false } = action
            const release = seconds
              ? limits.wait(
                  actor.connectionId,
                  session,
                  era === 'legacy'
                    ? {
                        id: mcpReq.id,
                        cancel: () => closed.abort()
                      }
                    : undefined
                )
              : undefined
            const call = 'call_' + randomUUID()
            let settled = false
            function settle(written: boolean) {
              if (settled) return
              settled = true
              try {
                service.settle(call, written)
              } catch {
                runtime.log('agents.settle_failed', {})
              }
            }
            try {
              envelope.messages = await service.reserve(
                actor,
                { session, clientSessionId, call, seconds, resend },
                signal
              )
            } catch (error) {
              if (signal.aborted) settle(false)
              throw error
            } finally {
              release?.()
            }
            if (gone()) {
              settle(false)
              envelope.messages = []
              throw new AgentError('unavailable', 'Unavailable')
            }
            if (res.destroyed || signal.aborted || res.writableEnded) settle(false)
            else {
              // After a route change the pickup is not recorded. A lapse alone does not undo a written answer.
              res.once('finish', () =>
                settle(runtime.route?.() === route && complete && res.statusCode === 200 && !res.destroyed)
              )
              res.once('close', () => settle(false))
            }
          }
        } catch (error) {
          envelope = failure(error, runtime.config.maxFileBytes)
        }
        runtime.log('agents.call', {
          tool: Object.hasOwn(schemas, params.name) ? params.name : 'unknown',
          code: envelope.ok ? 'ok' : envelope.code,
          durationMs: Math.round(performance.now() - started)
        })
        return server.projectCallToolResult(
          {
            structuredContent: envelope,
            content: [{ type: 'text', text: JSON.stringify(envelope) }],
            isError: !envelope.ok
          },
          undefined
        )
      })
      return server
    },
    { logger: {}, responseMode: 'sse', maxRequestBodySize, keepAliveMs: 15_000, maxSubscriptions: 0 }
  )
  // Node buffers writeHead until the first byte. Prime SSE and distinguish a clean
  // SDK stream end from a stream error followed by the adapter calling res.end().
  return toNodeHandler(
    {
      async fetch(request, options) {
        // Read here, so that the route is checked after the body and before the SDK answers any method.
        const body = await readRequestBody(request, maxRequestBodySize)
        const refuse = (status: number) => new Response(null, { status, headers: { connection: 'close' } })
        if (gone()) return refuse(503)
        if (body.tooLarge) return refuse(413)
        const { url, method, headers, signal } = request
        const response = await handler.fetch(new Request(url, { method, headers, signal, body: body.text }), options)
        if (!response.body) return response
        const stream = response.body.pipeThrough(
          new TransformStream<Uint8Array, Uint8Array>({
            start(controller) {
              if (response.headers.get('content-type')?.startsWith('text/event-stream'))
                controller.enqueue(Buffer.from(': open\n\n'))
            },
            flush() {
              complete = true
            }
          })
        )
        return new Response(stream, response)
      }
    },
    { maxRequestBodySize }
  )(req, res)
}
