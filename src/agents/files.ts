import { createHash, randomBytes } from 'node:crypto'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import type { Db } from '../storage/database.js'
import { allowedDm } from './membership.js'
import { agentPath, checkSpoolCapacity, syncDirectory, unlinkIfPresent } from './spool.js'
import { AgentError, type AgentRuntime, type AgentsService, type Authority, FILE_TYPES, type Outbox } from './types.js'

const digest = (token: string) => createHash('sha256').update(token).digest('hex')
const missing = () => new AgentError('no_file_request', 'Use an open file request from this session.')
const refused = (max: number) =>
  new AgentError('file_refused', 'Send ' + FILE_TYPES.join(', ') + ' up to ' + max + ' bytes.')
const signatures: Record<string, Buffer> = {
  pdf: Buffer.from('%PDF-'),
  jpg: Buffer.from([0xff, 0xd8, 0xff]),
  png: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
}

function documentName(name: string): string | undefined {
  const base = name.split(/[\\/]/).at(-1) ?? ''
  const dot = base.lastIndexOf('.')
  const ext = base.slice(dot + 1).toLowerCase()
  if (dot <= 0 || !FILE_TYPES.some((t) => t === ext)) return
  const stem = base
    .slice(0, dot)
    .normalize('NFC')
    .replace(/[^\p{L}\p{Nd}_.-]/gu, '')
    .replace(/^\.+|\.+$/g, '')
  if (!stem || name.length > 80) return
  return stem + '.' + ext
}

interface Upload {
  file_id: string
  target_chat_id: string
  session_id: string
  connection_id: string
  subject_id: string
  name: string
  bytes: number
  upload_expires_at: string
  expires_at: string
}

// Neither the path nor the target ever comes from the uploader.
export function createFiles(
  runtime: AgentRuntime,
  authority: Pick<Authority, 'check'>,
  outbox: Pick<Outbox, 'queue'>
): Pick<AgentsService, 'startFile' | 'storeFile'> {
  const { storage, config } = runtime
  const directory = join(runtime.root, 'agents', 'files')
  const reject = () => refused(config.maxFileBytes)
  const available = (target: string) =>
    runtime.config.enabled === 'on' && runtime.held?.() !== false && runtime.enabledHere(target) && runtime.diskOk()
  // Standalone takes a file only for a request from this person's own allowed DM.
  const dm = (db: Db, actor: { subjectId: string }) => (runtime.held ? allowedDm(runtime, db, actor.subjectId) : null)
  return {
    startFile(actor, input) {
      return storage.tx((db) => {
        authority.check(db, actor, { do: 'call', session: input.session, clientSessionId: input.clientSessionId })
        if (actor.door !== 'mcp') throw missing()
        const now = runtime.now()
        const at = now.toISOString()
        const name = documentName(input.filename)
        if (!name || !Number.isSafeInteger(input.bytes) || input.bytes < 1 || input.bytes > config.maxFileBytes)
          throw reject()
        const row = db
          .prepare(
            `SELECT f.target_chat_id, f.expires_at FROM agent_file f
      JOIN agent_message m USING(message_id)
      WHERE file_id=? AND f.connection_id=? AND m.session_id=? AND m.state='picked_up'
      AND f.tries<3 AND f.expires_at>? AND (f.state='requested' OR (f.state='issued' AND f.upload_expires_at<=?))
      AND (? IS NULL OR m.origin_chat_id=?)`
          )
          .get(input.requestId, actor.connectionId, input.session, at, at, dm(db, actor), dm(db, actor)) as
          Pick<Upload, 'target_chat_id' | 'expires_at'> | undefined
        if (!row || !available(row.target_chat_id)) throw missing()
        const bytes = db
          .prepare(
            `SELECT coalesce(sum(bytes),0) FROM agent_file JOIN agent_connection USING(connection_id)
      WHERE subject_id=? AND file_id<>? AND agent_file.state IN ('issued','uploading','stored') AND expires_at>?`
          )
          .pluck()
          .get(actor.subjectId, input.requestId, at) as number
        if (bytes + input.bytes > 15 * 1024 * 1024) throw new AgentError('slow_down', 'File limit reached.', 60)
        checkSpoolCapacity(runtime, input.bytes)
        const token = randomBytes(32).toString('base64url')
        const expiry = new Date(Math.min(now.getTime() + 600000, Date.parse(row.expires_at))).toISOString()
        if (
          !db
            .prepare(
              `UPDATE agent_file SET state='issued',upload_hash=?,upload_expires_at=?,bytes=?,name=?
       WHERE file_id=? AND (state='requested' OR (state='issued' AND upload_expires_at<=?))`
            )
            .run(digest(token), expiry, input.bytes, name, input.requestId, at).changes
        )
          throw missing()
        return { token, expires_at: expiry }
      })
    },
    async storeFile(token, length, body) {
      if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw missing()
      const hash = digest(token)
      const upload = storage.tx((db) => {
        const at = runtime.now().toISOString()
        const row = db
          .prepare(
            `UPDATE agent_file SET state='uploading',tries=tries+1
      WHERE upload_hash=? AND state='issued' AND tries<3 AND upload_expires_at>? AND expires_at>?
      RETURNING *, (SELECT session_id FROM agent_message WHERE message_id=agent_file.message_id) AS session_id,
      (SELECT subject_id FROM agent_connection WHERE connection_id=agent_file.connection_id AND state='active') AS subject_id`
          )
          .get(hash, at, at) as Upload | undefined
        if (!row?.subject_id) throw missing()
        return row
      })
      const path = agentPath(directory, upload.file_id)
      let created = false
      try {
        if (length !== upload.bytes || length < 1 || length > config.maxFileBytes || !available(upload.target_chat_id))
          throw reject()
        checkSpoolCapacity(runtime, 0)
        const file = await open(path, 'wx', 0o600)
        created = true
        try {
          const signature = signatures[upload.name.split('.').at(-1) ?? '']
          const decoder = signature ? undefined : new TextDecoder('utf-8', { fatal: true })
          let total = 0
          for await (const chunk of body) {
            if (total + chunk.length > length || !runtime.diskOk()) throw reject()
            if (signature && total < signature.length) {
              const end = Math.min(total + chunk.length, signature.length)
              if (!signature.subarray(total, end).equals(chunk.subarray(0, end - total))) throw reject()
            } else if (decoder) {
              if (chunk.includes(0)) throw reject()
              decoder.decode(chunk, { stream: true })
            }
            await file.writeFile(chunk)
            total += chunk.length
          }
          decoder?.decode()
          if (total !== length || (signature && total < signature.length)) throw reject()
          await file.sync()
        } finally {
          await file.close()
        }
        syncDirectory(directory)
        storage.tx((db) => {
          const now = runtime.now()
          const at = now.toISOString()
          const expiry = new Date(now.getTime() + 3600000).toISOString()
          if (
            !available(upload.target_chat_id) ||
            !db
              .prepare(
                `UPDATE agent_file SET state='stored',upload_hash=NULL,upload_expires_at=NULL,expires_at=?
      WHERE file_id=? AND state='uploading' AND upload_hash=? AND upload_expires_at>? AND expires_at>?
      AND EXISTS(SELECT 1 FROM agent_connection JOIN agent_person USING(subject_id)
        WHERE connection_id=agent_file.connection_id AND agent_connection.state='active' AND agent_person.state='allowed')`
              )
              .run(expiry, upload.file_id, hash, at, at).changes
          )
            throw missing()
          outbox.queue(db, {
            class: 'card',
            chatId: upload.target_chat_id,
            session: upload.session_id,
            forSubject: upload.subject_id,
            moment: 'file',
            fileId: upload.file_id
          })
        })
      } catch (error) {
        if (created) unlinkIfPresent(path)
        storage.tx((db) =>
          db
            .prepare(
              `UPDATE agent_file SET state=CASE WHEN tries=3 THEN 'cancelled' ELSE 'requested' END,
     upload_hash=NULL,upload_expires_at=NULL,bytes=NULL,name=NULL WHERE upload_hash=? AND state='uploading'`
            )
            .run(hash)
        )
        throw error instanceof AgentError ? error : reject()
      }
    }
  }
}
