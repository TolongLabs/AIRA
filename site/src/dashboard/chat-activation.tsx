import { useEffect, useId, useState } from 'react'
import { Button, Empty, Picker } from '@/components/ui'
import { Loading } from '@/dashboard/loading'
import { personaChoices, personaLabel } from '@/lib/chat-view-model'
import { type CoreCharacter, type CoreChat, CoreError, core, reasonText } from '@/lib/core'
import { toast } from '@/lib/hooks'

/* Standalone activation of one pending chat (docs/trd/site.md#starter-selection). Choosing only previews:
   the one write binds the previewed pack and turns replies on. */

const RELOADABLE = ['unknown_character', 'unverifiable_character', 'stale_character', 'stale_revision']

/** What the owner reviewed: the pack as shown, and the chat settings it was shown against. */
interface Preview {
  pack: CoreCharacter
  settingsRevision: string | undefined
}

export function ChatActivation({
  chat,
  current,
  characters,
  loading,
  error,
  activated,
  refreshError,
  onActivated,
  onReload
}: {
  chat: Pick<CoreChat, 'chatId' | 'settingsRevision'>
  /** The chat's effective character, previewed without a choice when it is loaded. */
  current?: string
  characters: CoreCharacter[]
  loading: boolean
  error?: string
  /** The activation was written and the chat has not been read back since. */
  activated: boolean
  /** Why the latest read of the chat failed. */
  refreshError?: string
  onActivated: () => void
  /** Refreshes both the characters and the chat. */
  onReload: () => void
}) {
  // The previewed copy, not the id: it stays on screen and keeps both revisions when the lists change.
  const [preview, setPreview] = useState<Preview | null>(null)
  const chosen = preview?.pack ?? null
  const [refusal, setRefusal] = useState<{ text: string; reload: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const headingId = useId()
  const previewId = useId()
  const review = (pack: CoreCharacter | undefined) =>
    setPreview(pack ? { pack, settingsRevision: chat.settingsRevision } : null)

  useEffect(() => {
    const pack = characters.find((item) => item.id === current)
    if (pack) setPreview((previous) => previous ?? { pack, settingsRevision: chat.settingsRevision })
  }, [characters, current, chat.settingsRevision])

  let outdated: string | undefined
  if (chosen && !characters.some((pack) => pack.id === chosen.id && pack.revision === chosen.revision))
    outdated = 'This character changed or is no longer loaded. Choose a character again.'
  else if (preview && preview.settingsRevision !== chat.settingsRevision)
    outdated = 'This chat’s settings changed since the preview. Choose a character again.'
  else if (chosen && !chosen.revision)
    outdated = 'This character’s files could not be read in full, so it cannot be activated.'

  async function activate() {
    if (!chosen?.revision || !preview?.settingsRevision) return
    setBusy(true)
    try {
      await core.activateChat(chat.chatId, {
        character: chosen.id,
        characterRevision: chosen.revision,
        expectedRevision: preview.settingsRevision
      })
      toast('Replies are on for this chat.')
      onActivated()
    } catch (cause) {
      setRefusal({ text: reasonText(cause), reload: cause instanceof CoreError && RELOADABLE.includes(cause.code) })
    } finally {
      setBusy(false)
    }
  }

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
      {activated &&
        (refreshError ? (
          <div role="alert" className="flex flex-wrap items-center gap-3">
            <p className="m-0 text-[0.92rem] text-down">
              Replies are on, but this page could not refresh. {refreshError}
            </p>
            <Button size="sm" variant="outline" onClick={onReload}>
              Retry
            </Button>
          </div>
        ) : (
          <Loading>Refreshing this chat…</Loading>
        ))}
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
          onChange={(id) => {
            review(characters.find((pack) => pack.id === id))
            setRefusal(null)
          }}
          disabled={busy || activated}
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
      {refusal ? (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="m-0 text-[0.92rem] text-down">{refusal.text}</p>
          {refusal.reload && (
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                setRefusal(null)
                onReload()
              }}
            >
              Reload
            </Button>
          )}
        </div>
      ) : (
        outdated &&
        !activated && (
          <p role="alert" className="m-0 text-[0.92rem] text-down">
            {outdated}
          </p>
        )
      )}
      <div>
        <Button
          size="sm"
          disabled={
            busy ||
            activated ||
            !chosen?.revision ||
            !preview?.settingsRevision ||
            outdated !== undefined ||
            refusal?.reload === true
          }
          onClick={() => void activate()}
        >
          Turn replies on
        </Button>
      </div>
    </section>
  )
}
