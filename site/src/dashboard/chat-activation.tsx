import { useCallback, useEffect, useId, useState } from 'react'
import { Button, Empty, Picker } from '@/components/ui'
import { Loading } from '@/dashboard/loading'
import { ACTIVATION_REFUSAL_CODES, personaChoices, personaLabel } from '@/lib/chat-view-model'
import { type CoreCharacter, type CoreChat, CoreError, core, reasonText } from '@/lib/core'
import { toast } from '@/lib/hooks'

/* Standalone activation of one pending chat (docs/trd/site.md#starter-selection). Choosing only previews:
   the one write binds the previewed pack and turns replies on. */

/** One of the page's reads, numbered so that a caller can tell a later read from one already on its way. */
export interface PageRead {
  loading: boolean
  error?: string
  /** The number of the latest read that succeeded. */
  read: number
  /** The number of the latest read that started. */
  started: () => number
  reload: () => void
}

type ActivationChat = Pick<CoreChat, 'chatId' | 'status' | 'activationRevision'>

/** What the owner reviewed: the pack as shown, and the chat as it stood then. */
interface Preview {
  pack: CoreCharacter
  revision: string | undefined
}

interface Refusal {
  text: string
  reload: boolean
  /** The reads that had started when Reload was asked. */
  after?: { chats: number; characters: number }
}

/** An activation the page has not read back. Unconfirmed: the answer was lost, so it may or may not have landed. */
interface Written {
  after: number
  unconfirmed: boolean
}

/** The preview, the refusal and the unread write of one chat. The caller keys its component by chat id. */
export function useActivation(standalone: boolean, chat: ActivationChat, chats: PageRead, characters: PageRead) {
  // The previewed copy, not the id: it stays on screen and keeps both revisions when the lists change.
  const [preview, setPreview] = useState<Preview | null>(null)
  const [refusal, setRefusal] = useState<Refusal | null>(null)
  const [written, setWritten] = useState<Written | null>(null)
  const [busy, setBusy] = useState(false)
  const after = refusal?.after
  const reread = after !== undefined && chats.read > after.chats && characters.read > after.characters
  const preselect = useCallback(
    (pack: CoreCharacter) => setPreview((previous) => previous ?? { pack, revision: chat.activationRevision }),
    [chat.activationRevision]
  )

  /** No read that started after the activation's answer has succeeded. */
  const unread = written !== null && chats.read <= written.after

  return {
    /** The one test of whether this chat's character and replies go through the block. It holds while an
     *  activation is unanswered or unread, whatever status the page holds by then. */
    gated: standalone && (chat.status === 'pending' || busy || unread),
    preview,
    refusal,
    busy,
    reread,
    reading: chats.loading || characters.loading,
    readError: chats.error ?? characters.error,
    unread,
    unconfirmed: unread && written?.unconfirmed === true,
    preselect,
    choose(pack: CoreCharacter | undefined, revision = chat.activationRevision) {
      setPreview(pack ? { pack, revision } : null)
      if (!refusal?.reload || reread) setRefusal(null)
    },
    reload() {
      setRefusal((value) => value && { ...value, after: { chats: chats.started(), characters: characters.started() } })
      characters.reload()
      chats.reload()
    },
    async activate() {
      if (!preview?.pack.revision || !preview.revision) return
      setBusy(true)
      setRefusal(null)
      try {
        await core.activateChat(chat.chatId, {
          character: preview.pack.id,
          characterRevision: preview.pack.revision,
          expectedRevision: preview.revision
        })
        setWritten({ after: chats.started(), unconfirmed: false })
        toast('Replies are on for this chat.')
        chats.reload()
      } catch (cause) {
        // Only a 4xx says that nothing was written.
        if (cause instanceof CoreError && cause.status < 500)
          setRefusal({ text: reasonText(cause), reload: ACTIVATION_REFUSAL_CODES.includes(cause.code) })
        else {
          setWritten({ after: chats.started(), unconfirmed: true })
          chats.reload()
        }
      } finally {
        setBusy(false)
      }
    }
  }
}

export function ChatActivation({
  activation,
  chat,
  current,
  characters,
  loading,
  error
}: {
  activation: ReturnType<typeof useActivation>
  chat: ActivationChat
  /** The chat's effective character, previewed without a choice when it is loaded. */
  current?: string
  characters: CoreCharacter[]
  loading: boolean
  error?: string
}) {
  const { preview, refusal, busy, reread, reading, readError, unread, unconfirmed, preselect } = activation
  const chosen = preview?.pack ?? null
  const headingId = useId()
  const previewId = useId()
  const inherited = characters.find((pack) => pack.id === current)

  useEffect(() => {
    if (inherited) preselect(inherited)
  }, [inherited, preselect])

  let outdated: string | undefined
  if (chosen && !characters.some((pack) => pack.id === chosen.id && pack.revision === chosen.revision))
    outdated = 'This character changed or is no longer loaded. Choose a character again.'
  else if (preview && preview.revision !== chat.activationRevision)
    outdated = 'This chat changed since the preview. Choose a character again.'
  else if (chosen && !chosen.revision)
    outdated = 'This character’s files could not be read in full, so it cannot be activated.'

  let notice: { text: string; action?: string } | undefined
  const failed = readError ? ' This page could not refresh. ' + readError : ''
  if (unconfirmed) {
    const next = readError ? failed : ' Reading the chat again…'
    notice = { text: 'The activation result is not confirmed.' + next, action: readError ? 'Retry' : undefined }
  } else if (unread) {
    if (readError) notice = { text: 'Replies are on, but the chat is unread.' + failed, action: 'Retry' }
  } else if (refusal) {
    const again = refusal.reload && reread ? ' Choose a character again.' : ''
    notice = { text: refusal.text + again + failed, action: refusal.reload && !reread ? 'Reload' : undefined }
  } else if (readError) notice = { text: failed.trim(), action: 'Reload' }
  else if (outdated && !busy) notice = { text: outdated }

  let body = null
  if (!chosen && !characters.length) {
    if (loading) body = <Loading>Loading characters…</Loading>
    else if (error) body = <Empty>Character list unavailable: {error}</Empty>
    else body = <Empty>No character pack is loaded.</Empty>
  }
  return (
    <section aria-labelledby={headingId} className="flex flex-col gap-3 border-b border-line-2 px-4 py-4">
      <div>
        <h3 id={headingId} className="m-0 font-serif text-[1.15rem] leading-tight font-normal">
          Activate with a Character
        </h3>
        <p className="m-0 text-[0.92rem] text-muted">Choose Who Answers This Chat</p>
      </div>
      {unread && !unconfirmed && !readError && <Loading>Refreshing this chat…</Loading>}
      {body ?? (
        <Picker
          ariaLabel="Character"
          options={personaChoices(characters, null, 'standalone').map((pack) => ({
            value: pack.id,
            label: personaLabel(pack, 'standalone'),
            hint: `${pack.id} · ${pack.source === 'data' ? 'uploaded' : 'built in'}`
          }))}
          value={chosen?.id ?? null}
          placeholder={chosen ? personaLabel(chosen, 'standalone') : 'Choose a character'}
          onChange={(id) => activation.choose(characters.find((pack) => pack.id === id))}
          disabled={busy || unread}
        />
      )}
      {chosen && (
        <div className="flex flex-col gap-1">
          <span id={previewId} className="font-mono text-[0.68rem] font-medium tracking-[0.14em] text-muted">
            Preview
          </span>
          <dl aria-labelledby={previewId} className="m-0 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[0.92rem]">
            <dt className="text-muted">Name</dt>
            <dd className="m-0 break-words">{chosen.displayName}</dd>
            <dt className="text-muted">Id</dt>
            <dd className="m-0 break-all">{chosen.id}</dd>
            <dt className="text-muted">Languages</dt>
            <dd className="m-0 break-words">{chosen.languages.join(', ') || 'No language set'}</dd>
            <dt className="text-muted">Source</dt>
            <dd className="m-0">{chosen.source === 'data' ? 'Uploaded' : 'Built in'}</dd>
          </dl>
        </div>
      )}
      {notice && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="m-0 text-[0.92rem] text-down">{notice.text}</p>
          {notice.action && (
            <Button size="sm" variant="outline" onClick={activation.reload}>
              {notice.action}
            </Button>
          )}
        </div>
      )}
      <div>
        <Button
          size="sm"
          disabled={
            busy ||
            unread ||
            reading ||
            readError !== undefined ||
            refusal?.reload === true ||
            outdated !== undefined ||
            !chosen?.revision ||
            !preview?.revision
          }
          onClick={() => void activation.activate()}
        >
          Turn replies on
        </Button>
      </div>
    </section>
  )
}
