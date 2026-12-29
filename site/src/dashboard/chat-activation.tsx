import { useId, useState } from 'react'
import { Button, Empty, Picker } from '@/components/ui'
import { Loading } from '@/dashboard/loading'
import { personaChoices, personaLabel } from '@/lib/chat-view-model'
import { type CoreCharacter, type CoreChat, CoreError, core, reasonText } from '@/lib/core'
import { toast } from '@/lib/hooks'

/* Standalone activation of one pending chat (docs/trd/site.md#starter-selection). Choosing only previews:
   the one write binds the previewed pack and turns replies on. */

const RELOADABLE = ['unknown_character', 'stale_character', 'stale_revision']

export function ChatActivation({
  chat,
  characters,
  loading,
  error,
  onActivated,
  onReload
}: {
  chat: Pick<CoreChat, 'chatId' | 'settingsRevision'>
  characters: CoreCharacter[]
  loading: boolean
  error?: string
  onActivated: () => void
  /** Refreshes both the characters and the chat. */
  onReload: () => void
}) {
  // The previewed copy, not the id: it stays on screen and keeps its revision when the list changes.
  const [chosen, setChosen] = useState<CoreCharacter | null>(null)
  const [refusal, setRefusal] = useState<{ text: string; reload: boolean } | null>(null)
  const [busy, setBusy] = useState(false)
  const headingId = useId()
  const previewId = useId()
  const outdated =
    chosen !== null && !characters.some((pack) => pack.id === chosen.id && pack.revision === chosen.revision)

  async function activate() {
    if (!chosen?.revision || !chat.settingsRevision) return
    setBusy(true)
    try {
      await core.activateChat(chat.chatId, {
        character: chosen.id,
        characterRevision: chosen.revision,
        expectedRevision: chat.settingsRevision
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
            setChosen(characters.find((pack) => pack.id === id) ?? null)
            setRefusal(null)
          }}
          disabled={busy}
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
        outdated && (
          <p role="alert" className="m-0 text-[0.92rem] text-down">
            This character changed or is no longer loaded. Choose a character again.
          </p>
        )
      )}
      <div>
        <Button
          size="sm"
          disabled={busy || !chosen?.revision || !chat.settingsRevision || outdated || refusal?.reload === true}
          onClick={() => void activate()}
        >
          Turn replies on
        </Button>
      </div>
    </section>
  )
}
