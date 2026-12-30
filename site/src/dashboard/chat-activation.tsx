import { useCallback, useEffect, useId, useRef, useState } from 'react'
import { Button, Empty, Picker } from '@/components/ui'
import { Loading } from '@/dashboard/loading'
import { personaChoices, personaLabel, pinnedStarter } from '@/lib/chat-view-model'
import { type CoreCharacter, type CoreChat, CoreError, core, reasonText } from '@/lib/core'
import { toast } from '@/lib/hooks'
import {
  type Activation,
  type ActivationEvent,
  type Answer,
  canActivate,
  canChoose,
  type ChatFacts,
  gated,
  initialActivation,
  isRefusal,
  notice,
  readError,
  reduce,
  unread
} from './activation-state'

/* Standalone activation of one pending chat (docs/trd/site.md#starter-selection). Choosing only previews:
   the one write binds the previewed pack and turns replies on. The states are in activation-state.ts. */

/** One of the page's reads, numbered so that a caller can tell a later read from one already on its way. */
export interface PageRead<T> {
  data?: T
  loading: boolean
  error?: string
  /** The number of the latest read that succeeded, and of the latest that settled either way. */
  read: number
  settled: number
  /** The number of the latest read that started. */
  started: () => number
  reload: () => void
  /** Reads now, applies the answer to the page and also returns it. */
  reread: () => Promise<{ n: number; data: T }>
}

type ChatsRead = PageRead<{ chats: CoreChat[] }>
type CharactersRead = PageRead<{ characters: CoreCharacter[] }>

export function chatFacts(chat: CoreChat): ChatFacts {
  const character = chat.settings.character?.value
  return {
    status: chat.status,
    activationRevision: chat.activationRevision,
    ...(typeof character === 'string' && character !== '' ? { character } : {})
  }
}

/** What the page has read, as the events the state has not seen yet leave it. */
function observe(state: Activation, chat: CoreChat, chats: ChatsRead, characters: CharactersRead): Activation {
  const events: ActivationEvent[] = [
    { type: 'started', source: 'chats', n: chats.started() },
    { type: 'started', source: 'characters', n: characters.started() }
  ]
  if (chats.read) events.push({ type: 'succeeded', source: 'chats', n: chats.read, chat: chatFacts(chat) })
  if (chats.error) events.push({ type: 'failed', source: 'chats', n: chats.settled, error: chats.error })
  const packs = characters.data?.characters
  if (packs) events.push({ type: 'succeeded', source: 'characters', n: characters.read, packs })
  if (characters.error)
    events.push({ type: 'failed', source: 'characters', n: characters.settled, error: characters.error })
  return events.reduce(reduce, state)
}

/** The activation state of one chat, fed by the page's reads. The caller keys its component by chat id. */
export function useActivation(standalone: boolean, chat: CoreChat, chats: ChatsRead, characters: CharactersRead) {
  const [, render] = useState(0)
  // Held in a ref, so that a second click in the same frame sees the first one's state.
  const store = useRef<Activation | null>(null)
  const state = observe(store.current ?? initialActivation(chatFacts(chat)), chat, chats, characters)
  store.current = state

  const dispatch = useCallback((event: ActivationEvent) => {
    const before = store.current as Activation
    const next = reduce(before, event)
    if (next !== before) {
      store.current = next
      render((n) => n + 1)
    }
    return next !== before
  }, [])
  /** The reads that have started by now, told to the state before an event that depends on them. */
  const mark = () => {
    dispatch({ type: 'started', source: 'chats', n: chats.started() })
    dispatch({ type: 'started', source: 'characters', n: characters.started() })
  }

  useEffect(() => {
    if (state.phase.name === 'done') toast('Replies are on for this chat.')
  }, [state.phase])

  return {
    state,
    gated: standalone && gated(state),
    unread: unread(state),
    canChoose: canChoose(state),
    preselect: useCallback(() => dispatch({ type: 'preselect' }), [dispatch]),
    choose: (id: string) => dispatch({ type: 'choose', id }),
    /** A read made outside the page's own cycle, so that what it returned cannot be lost. */
    seen: (n: number, facts: ChatFacts) => dispatch({ type: 'succeeded', source: 'chats', n, chat: facts }),
    reload() {
      mark()
      dispatch({ type: 'reload' })
      characters.reload()
      chats.reload()
    },
    async activate() {
      if (!dispatch({ type: 'activate' })) return
      // What is sent is what the state shows.
      const { preview } = store.current as Activation
      let answer: Answer = { kind: 'accepted' }
      try {
        await core.activateChat(chat.chatId, {
          character: preview!.pack.id,
          characterRevision: preview!.pack.revision!,
          expectedRevision: preview!.revision!
        })
      } catch (cause) {
        answer =
          cause instanceof CoreError && isRefusal(cause.status)
            ? { kind: 'refused', code: cause.code, text: reasonText(cause) }
            : { kind: 'unknown' }
      }
      mark()
      dispatch({ type: 'answered', answer })
      if (answer.kind !== 'refused') chats.reload()
    }
  }
}

export function ChatActivation({ activation }: { activation: ReturnType<typeof useActivation> }) {
  const { state, preselect } = activation
  const { packs: characters, preview, phase, characters: source } = state
  const chosen = preview?.pack ?? null
  const shown = notice(state)
  const headingId = useId()
  const previewId = useId()

  // The block is on screen, so the chat's own character is previewed.
  useEffect(() => {
    preselect()
  })

  let body = null
  if (!chosen && !characters.length) {
    if (source.settled < source.started) body = <Loading>Loading characters…</Loading>
    else if (source.error) body = <Empty>Character list unavailable: {source.error}</Empty>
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
      {phase.name === 'unread' && phase.confirmed && !readError(state) && <Loading>Refreshing this chat…</Loading>}
      {body ?? (
        <Picker
          ariaLabel="Character"
          options={personaChoices(characters, null, 'standalone').map((pack) => ({
            value: pack.id,
            label: personaLabel(pack, 'standalone'),
            hint: `${pack.id} · ${pack.source === 'data' ? 'uploaded' : 'built in'}`,
            keep: pinnedStarter(pack, 'standalone')
          }))}
          value={chosen?.id ?? null}
          placeholder={chosen ? personaLabel(chosen, 'standalone') : 'Choose a character'}
          onChange={activation.choose}
          disabled={!activation.canChoose}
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
      {shown && (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="m-0 text-[0.92rem] text-down">{shown.text}</p>
          {shown.action && (
            <Button size="sm" variant="outline" onClick={activation.reload}>
              {shown.action}
            </Button>
          )}
        </div>
      )}
      <div>
        <Button size="sm" disabled={!canActivate(state)} onClick={() => void activation.activate()}>
          Turn replies on
        </Button>
      </div>
    </section>
  )
}
