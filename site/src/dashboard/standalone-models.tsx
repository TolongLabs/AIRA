import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { Button, Input, Spinner, Toggle } from '@/components/ui'
import { toast } from '@/lib/hooks'
import { CoreError, core, reasonText, type StandaloneConfigState, type StandaloneModelPair } from '@/lib/core'
import { Loading } from './loading'
import { ModelCards } from './model-card'
import { ModelRoleFields, providerOptions, RouteForm, type RoleField } from './model-role-fields'
import { ModelsHead, SaveState } from './model-save-state'
import { createAnswerGuard } from './answer-guard'
import {
  boundStatus,
  capabilities,
  cardModel,
  conflicts,
  configurationLabel,
  differences,
  editMedia,
  editRole,
  followDraft,
  formMedia,
  formRole,
  isComplete,
  lostCapability,
  movesSavedKey,
  rebaseDraft,
  sameEndpoint,
  saveBody,
  saveProblem,
  saveState,
  seedDraft,
  shortRevision,
  type Keys,
  type MediaValues,
  type ModelDraft,
  type ReplyRole,
  type RoleValues,
  type Typed
} from './standalone-model-adapter'
import { credentialFeed } from './credential'
import { useModelStatus } from './use-model-status'
import './deployment-settings.css'

/* The standalone adapter of the shared model editor (docs/trd/dashboard-state.md#shared-model-editor). It only
   calls protected core routes. Keys stay in uncontrolled inputs, never in state. */

const fieldIds = { provider: 'provider', model: 'model', baseUrl: 'base', effort: 'effort', deepEffort: 'deep' }
const roleFields: readonly RoleField[] = ['model', 'effort', 'deepEffort', 'baseUrl']
const placeholders: Partial<Record<RoleField, string>> = {
  model: 'model id',
  effort: 'empty means the model default',
  deepEffort: 'empty means the role default',
  baseUrl: 'https://…'
}

/** A write ends with its controller: at the deadline or at a refused credential. A transport that was waiting for
 *  sign-in then does not send it again, and whatever it answers is dropped. */
function abandonable<T>(controller: AbortController, request: Promise<T>): Promise<T> {
  const ended = new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject()))
  return Promise.race([request, ended])
}

const unsent = (error: unknown) => error instanceof CoreError && error.status === 401
const notSent = 'The change was not sent. Sign in and try again.'
const replacedMidway = 'The owner token changed before the answer. Check the saved state before trying again.'

/** One Save or Apply: its request and every read that recovers from it share this deadline. */
interface Operation {
  controller: AbortController
  deadline: number
}

function PairSummary({ pair, title }: { pair: StandaloneModelPair | null; title: string }) {
  if (!pair || (!pair.main && !pair.fallback && pair.media === undefined)) return null
  const rows = [
    ['Main', pair.main],
    ['Fallback', pair.fallback],
    ...(pair.media !== undefined ? [['Media', pair.media] as const] : [])
  ] as const
  return (
    <div>
      <p className="font-medium">{title}</p>
      <dl className="system-facts">
        {rows.map(([name, target]) => (
          <div key={name} className="contents">
            <dt>{name}</dt>
            <dd>
              {!target
                ? 'Disabled'
                : `${target.provider || '—'} · ${target.model || '—'} · ${target.credentialConfigured ? 'key saved' : 'no key'}${'imageInput' in target ? (target.imageInput ? ' · images on' : ' · images off') : ''}`}
            </dd>
          </div>
        ))}
      </dl>
    </div>
  )
}

function KeyField({
  id,
  disabled,
  keyInput,
  onInput
}: {
  id: string
  disabled: boolean
  keyInput: RefObject<HTMLInputElement | null>
  onInput: (entered: boolean) => void
}) {
  // Presence follows the mounted input: a key that leaves the page no longer counts.
  const report = useRef(onInput)
  report.current = onInput
  useEffect(() => () => report.current(false), [])
  return (
    <label>
      API key
      <Input
        id={id}
        aria-label="API key"
        type="password"
        ref={keyInput}
        disabled={disabled}
        autoComplete="new-password"
        onChange={(event) => onInput(event.target.value !== '')}
      />
      <small>Empty keeps the saved key. Never shown back.</small>
    </label>
  )
}

function RoleEditor({
  role,
  values,
  firstSetup,
  supportsImageInput,
  watcherEnabled,
  disabled,
  keyInput,
  movesKey,
  keyCleared,
  onKey,
  onChange
}: {
  role: ReplyRole
  values: RoleValues
  firstSetup: boolean
  supportsImageInput: boolean
  watcherEnabled: boolean
  disabled: boolean
  keyInput: RefObject<HTMLInputElement | null>
  movesKey: boolean
  keyCleared: boolean
  onKey: (entered: boolean) => void
  onChange: (patch: Partial<RoleValues>) => void
}) {
  const id = `standalone-${role}`
  const off = disabled || !values.enabled
  const known = providerOptions.some((option) => option.value === values.provider)
  return (
    <ModelRoleFields
      role={role}
      disabled={off}
      id={(field) => `${id}-${fieldIds[field]}`}
      before={
        role === 'fallback' && (
          <Toggle
            checked={values.enabled}
            disabled={disabled}
            onChange={(enabled) => onChange({ enabled })}
            label="Use a fallback model"
          />
        )
      }
      route={{ value: 'api', options: [{ value: 'api', label: 'Model API' }], onChange: () => {} }}
      provider={{
        value: values.provider,
        // A provider saved by something else stays visible and is kept.
        options: known ? providerOptions : [...providerOptions, { value: values.provider, label: values.provider }],
        hint: firstSetup && role === 'main' ? 'Anthropic is the recommended choice.' : undefined,
        onChange: (provider) => onChange({ provider })
      }}
      fields={roleFields}
      value={(field) => values[field]}
      placeholder={(field) => placeholders[field]}
      onChange={(field, next) => onChange({ [field]: next })}
    >
      <KeyField id={id + '-key'} disabled={off || values.clearKey} keyInput={keyInput} onInput={onKey} />
      {keyCleared && <p role="status">The typed key was for the previous endpoint and was cleared.</p>}
      {movesKey && (
        <>
          <p role="status">The saved key will be sent to the new endpoint. Keep it, enter another, or remove it.</p>
          <Toggle
            checked={values.keepKey}
            disabled={off}
            onChange={(keepKey) => onChange({ keepKey })}
            label="Keep the saved key for the new endpoint"
          />
        </>
      )}
      <Toggle
        checked={values.clearKey}
        disabled={off}
        onChange={(clearKey) => {
          if (clearKey && keyInput.current) keyInput.current.value = ''
          if (clearKey) onKey(false)
          onChange({ clearKey })
        }}
        label="Remove the saved key on save"
      />
      {supportsImageInput && (
        <div>
          <Toggle
            // The displayed provider default is not the owner's permission for watcher-free intake.
            checked={values.imageInput ?? (watcherEnabled && values.provider.trim() === 'anthropic')}
            disabled={off}
            onChange={(imageInput) => onChange({ imageInput })}
            label={`Send images to the ${role} model`}
          />
          <small>
            Enable only if the model accepts images. When off, it receives text only. Chat permissions still apply.
          </small>
        </div>
      )}
      {(
        [
          ['priceIn', 'in', 'Input price'],
          ['priceOut', 'out', 'Output price'],
          ['priceCached', 'cached', 'Cached price']
        ] as const
      ).map(([field, suffix, label]) => (
        <label key={field}>
          {label}
          <Input
            id={`${id}-${suffix}`}
            aria-label={label}
            value={values[field]}
            disabled={off}
            inputMode="decimal"
            placeholder="0"
            autoComplete="off"
            onChange={(e) => onChange({ [field]: e.target.value })}
          />
          <small>USD per million tokens</small>
        </label>
      ))}
    </ModelRoleFields>
  )
}

function MediaEditor({
  values,
  disabled,
  keyInput,
  onKey,
  onChange
}: {
  values: MediaValues
  disabled: boolean
  keyInput: RefObject<HTMLInputElement | null>
  onKey: (entered: boolean) => void
  onChange: (patch: Partial<MediaValues>) => void
}) {
  const off = disabled || !values.enabled
  return (
    <fieldset>
      <legend>Media Model</legend>
      <Toggle
        checked={values.enabled}
        disabled={disabled}
        onChange={(enabled) => onChange({ enabled })}
        label="Use a media model"
      />
      <p>Gemini only. Saving a media model does not enable inbound media or link reading.</p>
      <label>
        Model ID
        <Input
          id="standalone-media-model"
          aria-label="Model ID"
          value={values.model}
          disabled={off}
          placeholder="Gemini model ID"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => onChange({ model: e.target.value })}
        />
      </label>
      <KeyField id="standalone-media-key" disabled={off || values.clearKey} keyInput={keyInput} onInput={onKey} />
      <Toggle
        checked={values.clearKey}
        disabled={off}
        onChange={(clearKey) => {
          if (clearKey && keyInput.current) keyInput.current.value = ''
          if (clearKey) onKey(false)
          onChange({ clearKey })
        }}
        label="Remove the saved media key on save"
      />
    </fieldset>
  )
}

export function StandaloneModels() {
  const [snapshot, setSnapshot] = useState<StandaloneConfigState | null>(null)
  const [draft, setDraft] = useState<ModelDraft | null>(null)
  const [offline, setOffline] = useState(false)
  const [saving, setSaving] = useState(false)
  /** An activation in hand. `recovering` follows a lost answer: the first settled readback ends it. */
  const [activation, setActivation] = useState<{ revision: string; accepted: boolean; recovering?: boolean } | null>(
    null
  )
  const [deadline, setDeadline] = useState<number | null>(null)
  const running = useRef<Operation | null>(null)
  /** Health's word that an unreadable store still has a running primary model. */
  const [runs, setRuns] = useState(false)
  /** A refused or lost write leaves the shown state unconfirmed until the next readback. */
  const [doubted, setDoubted] = useState(false)
  const [timedOut, setTimedOut] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [typed, setTyped] = useState<Typed>({})
  const [offered, setOffered] = useState({ media: false, images: false })
  const seen = useRef(offered)
  const [cleared, setCleared] = useState<Typed>({})
  const [refused, setRefused] = useState(false)
  const [guard] = useState(createAnswerGuard)
  const mainKey = useRef<HTMLInputElement>(null)
  const fallbackKey = useRef<HTMLInputElement>(null)
  const mediaKey = useRef<HTMLInputElement>(null)
  // Only a core that serves the cached address is read without the owner asking.
  const cachedStatus = snapshot?.cachedStatus === true
  const status = useModelStatus({
    read: core.modelStatus,
    active: cachedStatus,
    applied: snapshot ? (snapshot.appliedRevision ?? '') : undefined,
    reload: true
  })

  const keys = (): Keys => ({
    main: mainKey.current?.value,
    fallback: fallbackKey.current?.value,
    media: mediaKey.current?.value
  })
  const clearKeys = useCallback(() => {
    for (const input of [mainKey, fallbackKey, mediaKey]) if (input.current) input.current.value = ''
    setTyped({})
    setCleared({})
  }, [])
  const accept = useCallback((next: StandaloneConfigState) => {
    setSnapshot(next)
    setOffline(false)
    setDoubted(false)
    const now = capabilities(next)
    const all = { media: seen.current.media || now.media, images: seen.current.images || now.images }
    seen.current = all
    setOffered(all)
    // A settled readback ends the doubt an expired deadline left.
    if (next.activation === 'idle') setTimedOut(false)
    // Only a complete valid readback becomes a baseline.
    setDraft((current) => {
      if (current) return followDraft(current, next, all)
      return isComplete(next) && !lostCapability(all, next) ? seedDraft(next) : null
    })
  }, [])
  /** The readback, or null when it failed, came too late or a newer answer is already shown. */
  const load = useCallback(
    async (until = Infinity) => {
      for (;;) {
        const current = guard.read()
        const sent = credentialFeed.epoch()
        try {
          const next = await core.standaloneConfig()
          if (!current() || Date.now() >= until) return null
          // Read under a credential that has been replaced since: read again under the new one.
          if (credentialFeed.epoch() !== sent) continue
          accept(next)
          return next
        } catch {
          if (current() && Date.now() < until) setOffline(true)
          return null
        }
      }
    },
    [guard, accept]
  )

  const begin = useCallback((): Operation => {
    const operation = { controller: new AbortController(), deadline: Date.now() + 60_000 }
    running.current = operation
    setDeadline(operation.deadline)
    setTimedOut(false)
    return operation
  }, [])
  /** Releases the controls. Whatever the operation still hears no longer counts. */
  const finish = useCallback(() => {
    running.current = null
    setDeadline(null)
    setSaving(false)
    setActivation(null)
  }, [])
  useEffect(() => {
    if (deadline === null) return
    const timer = window.setTimeout(
      () => {
        running.current?.controller.abort()
        guard.withdraw()
        finish()
        setTimedOut(true)
      },
      Math.max(0, deadline - Date.now())
    )
    return () => window.clearTimeout(timer)
  }, [deadline, guard, finish])
  useEffect(
    () => () => {
      running.current = null
    },
    []
  )

  useEffect(
    () =>
      credentialFeed.subscribe({
        refused() {
          // Nothing started under this credential counts any more. The draft stays in memory.
          guard.withdraw()
          setSaveError(running.current ? 'The last change is unconfirmed. Check the saved state.' : '')
          finish()
          setRefused(true)
          setSnapshot(null)
          setOffline(false)
          setTimedOut(false)
        },
        renewed() {
          setRefused(false)
          void load()
        },
        replaced() {
          // Answers that are out belong to the old credential.
          guard.withdraw()
          setRefused(false)
          setDoubted(true)
          void load()
        },
        written: () => {}
      }),
    [guard, load, finish]
  )

  useEffect(() => {
    void load()
  }, [load])
  useEffect(() => {
    if (activation) return
    const onFocus = () => void load()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [load, activation])
  // An activation that another tab or an earlier visit started is followed too.
  useEffect(() => {
    if (running.current || timedOut || !snapshot?.savedRevision || snapshot.activation === 'idle') return
    begin()
    setActivation({ revision: snapshot.savedRevision, accepted: true })
  }, [timedOut, snapshot, begin])
  useEffect(() => {
    const operation = running.current
    if (!activation?.accepted || !operation) return
    let live = true
    let timer = 0
    async function poll() {
      // A failed read is not a failed activation. Keep polling until the deadline.
      const next = await load(operation!.deadline)
      if (!live || running.current !== operation) return
      if (next && next.activation === 'idle') {
        const applied = next.appliedRevision === activation!.revision
        if (applied || next.lastFailure || activation!.recovering) {
          finish()
          if (next.lastFailure) toast('Activation failed. The previous applied revision is unchanged.', false)
          else if (applied)
            toast(next.configuration === 'configured' ? 'Model revision applied.' : 'Setup still required.')
          return
        }
      }
      timer = window.setTimeout(() => void poll(), 2000)
    }
    void poll()
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [activation, load, finish])

  // Only health can say that an unreadable store still has a running model.
  useEffect(() => {
    setRuns(false)
    if (snapshot?.configuration !== 'invalid' || !snapshot.appliedRevision) return
    let live = true
    core.checkedHealth().then(
      (health) => {
        if (live) setRuns(health.roles.main?.configured === true && health.appliedRevision === snapshot.appliedRevision)
      },
      () => {}
    )
    return () => {
      live = false
    }
  }, [snapshot])

  // A call, so that the compiler does not take the operation in hand for gone for good.
  const inHand = () => running.current !== null

  async function save(from: ModelDraft) {
    if (!snapshot || inHand() || offline || snapshot.activation !== 'idle') return
    const problem = saveProblem(from, snapshot, { offered, typed })
    // A lost capability is already said above the buttons.
    if (problem) return setSaveError(lostCapability(offered, snapshot) ? '' : problem)
    setSaveError('')
    setSaving(true)
    const operation = begin()
    const answered = guard.write()
    const sent = credentialFeed.epoch()
    try {
      const body = saveBody(from, snapshot, keys())
      const request = core.saveStandaloneConfig(body, operation.controller.signal)
      const next = await abandonable(operation.controller, request)
      answered()
      if (running.current !== operation) return
      if (credentialFeed.epoch() !== sent) {
        setDoubted(true)
        setSaveError(replacedMidway)
        await abandonable(operation.controller, load(operation.deadline)).catch(() => {})
        return
      }
      accept(next)
      // A core that lost an offered role does not become the baseline.
      if (!lostCapability(seen.current, next)) setDraft(seedDraft(next))
      clearKeys()
      toast('Saved. Apply to activate it.')
    } catch (error) {
      answered()
      if (unsent(error)) setSaveError(notSent)
      if (running.current !== operation) return
      // Refused or lost, the write is unconfirmed until read again.
      setDoubted(true)
      if (error instanceof CoreError && error.code === 'model_config_invalid')
        setSaveError('The core refused the model setup (model_config_invalid). Check the fields and save again.')
      else if (
        !unsent(error) &&
        !(error instanceof CoreError && (error.code === 'stale_revision' || error.code === 'revision_required'))
      )
        toast(reasonText(error), false)
      await abandonable(operation.controller, load(operation.deadline)).catch(() => {})
    } finally {
      if (running.current === operation) finish()
    }
  }

  async function applyRevision() {
    const revision = snapshot?.savedRevision
    if (!revision || inHand() || offline || snapshot.activation !== 'idle') return
    if (lostCapability(offered, snapshot)) return
    setSaveError('')
    const operation = begin()
    setActivation({ revision, accepted: false })
    const answered = guard.write()
    const sent = credentialFeed.epoch()
    try {
      const request = core.activateStandaloneConfig(revision, operation.controller.signal)
      const next = await abandonable(operation.controller, request)
      answered()
      if (running.current !== operation) return
      if (credentialFeed.epoch() !== sent) {
        setDoubted(true)
        setSaveError(replacedMidway)
        return setActivation({ revision, accepted: true, recovering: true })
      }
      accept(next)
      setActivation({ revision, accepted: true })
    } catch (error) {
      answered()
      if (unsent(error)) setSaveError(notSent)
      if (running.current !== operation) return
      setDoubted(true)
      if (unsent(error)) return finish()
      toast(reasonText(error), false)
      // Recovery reads until one settles, under the same deadline.
      setActivation({ revision, accepted: true, recovering: true })
    }
  }

  if (refused)
    return (
      <div role="alert">
        <p>The core refused the owner token. Sign in to read the model settings again.</p>
      </div>
    )
  if (!snapshot) {
    if (!offline) return <Loading>Loading model settings…</Loading>
    return (
      <div role="alert">
        <p>The core did not answer. Model settings are offline.</p>
        <Button size="sm" onClick={() => void load()}>
          Retry
        </Button>
      </div>
    )
  }

  // Without a baseline yet the form shows what was read, locked.
  const shown = draft ?? seedDraft(snapshot)
  const complete = isComplete(snapshot)
  const stale = complete && shown.revision !== snapshot.savedRevision
  const applying = Boolean(activation)
  const lost = lostCapability(offered, snapshot)
  // With a role unknown there is nothing to compare, and nothing to move onto.
  const blocked = stale && !lost && conflicts(shown, snapshot, typed).length > 0
  const locked = saving || applying || offline || !complete || snapshot.activation !== 'idle'
  const view = saveState(snapshot, { applying, timedOut, unconfirmed: doubted || offline, runs })
  const media = formMedia(shown)
  const offersMedia = snapshot.optionalRoles?.includes('media')
  const watcherEnabled = Boolean(
    media.enabled && !media.clearKey && (typed.media || snapshot.saved?.media?.credentialConfigured)
  )
  const discard = () => {
    clearKeys()
    setSaveError('')
    // While a role is unknown, only the owner's changes go: the kept baseline stays.
    setDraft(lost && draft ? { ...draft, main: {}, fallback: {}, media: {} } : seedDraft(snapshot))
  }
  return (
    <div className="core-settings">
      <ModelsHead
        title="Reply Models"
        intro="The primary route handles WhatsApp replies. The fallback takes eligible failures."
        disabled={saving || applying}
        onRefresh={() => void load()}
      />
      {offline && <p role="alert">The readback failed. Showing the last known values.</p>}
      {view && (
        <SaveState
          state={view.word}
          action={
            !blocked &&
            snapshot.savedRevision !== snapshot.appliedRevision && (
              <Button disabled={locked || lost} onClick={() => void applyRevision()}>
                {applying && <Spinner />} Apply saved revision
              </Button>
            )
          }
        >
          <span>{view.message}</span> <span title={snapshot.appliedRevision ?? ''}>{view.running}</span>
        </SaveState>
      )}
      {stale && (
        <div className="core-apply" role="alert">
          <div>
            <p>Settings changed in another session. Your draft is kept.</p>
            <ul className="core-compare">
              {(lost ? [] : differences(shown, snapshot, typed)).map((difference) => (
                <li key={difference.role}>
                  {difference.role} differs: {difference.fields.join(', ')}
                </li>
              ))}
            </ul>
          </div>
          {blocked && <p>Both sessions changed the same role. Copy what you need, then discard this draft.</p>}
          <div className="core-actions">
            {!blocked && !lost && (
              <Button
                size="sm"
                disabled={locked}
                onClick={() => {
                  const rebased = rebaseDraft(shown, snapshot, typed)
                  setDraft(rebased)
                  void save(rebased)
                }}
              >
                Save my draft over the new revision
              </Button>
            )}
            <Button size="sm" variant="outline" disabled={saving} onClick={discard}>
              Discard draft
            </Button>
          </div>
        </div>
      )}
      <ModelCards
        models={{
          main: cardModel(snapshot.applied?.main),
          fallback: cardModel(snapshot.applied?.fallback, Boolean(snapshot.applied?.main?.credentialConfigured))
        }}
        status={{ ...status, status: cachedStatus ? boundStatus(status.status, snapshot) : { roles: [] } }}
        canRefresh={cachedStatus}
      />
      <section className="dashboard-pane core-router">
        <h2>Reply Routes</h2>
        <RouteForm
          onSubmit={() => {
            if (!stale) void save(shown)
          }}
          roles={(['main', 'fallback'] as const).map((role) => (
            <RoleEditor
              key={role}
              role={role}
              values={formRole(shown, role)}
              firstSetup={snapshot.savedRevision === null}
              supportsImageInput={snapshot.supportsImageInput === true}
              watcherEnabled={watcherEnabled}
              disabled={locked}
              keyInput={role === 'main' ? mainKey : fallbackKey}
              movesKey={movesSavedKey(shown, role, typed)}
              keyCleared={Boolean(cleared[role])}
              onKey={(entered) => {
                setTyped((current) => ({ ...current, [role]: entered }))
                if (entered) setCleared((current) => ({ ...current, [role]: false }))
              }}
              onChange={(patch) => {
                if (!draft) return
                const next = editRole(draft, role, patch)
                const input = (role === 'main' ? mainKey : fallbackKey).current
                if (input?.value && !sameEndpoint(formRole(draft, role), formRole(next, role))) {
                  input.value = ''
                  setTyped((current) => ({ ...current, [role]: false }))
                  setCleared((current) => ({ ...current, [role]: true }))
                }
                setDraft(next)
              }}
            />
          ))}
          actions={
            <>
              <Button type="submit" disabled={locked || stale}>
                {saving && <Spinner />} Save revision
              </Button>
              {!blocked && (
                <Button type="button" variant="ghost" disabled={saving || applying || !complete} onClick={discard}>
                  Reset to saved
                </Button>
              )}
            </>
          }
        >
          {offersMedia && (
            <MediaEditor
              values={media}
              disabled={locked}
              keyInput={mediaKey}
              onKey={(entered) => setTyped((current) => ({ ...current, media: entered }))}
              onChange={(patch) => setDraft((current) => current && editMedia(current, patch))}
            />
          )}
          {(!complete || lost) && <p role="alert">{saveProblem(shown, snapshot, { offered })}</p>}
          {saveError && <p role="alert">{saveError}</p>}
        </RouteForm>
      </section>
      <section className="dashboard-pane">
        <h2>Revision Details</h2>
        <dl className="system-facts">
          <dt>Configuration</dt>
          <dd>{configurationLabel(snapshot.configuration)}</dd>
          <dt>Activation</dt>
          <dd>{snapshot.activation}</dd>
          <dt>Saved revision</dt>
          <dd title={snapshot.savedRevision ?? ''}>
            <code>{shortRevision(snapshot.savedRevision)}</code>
          </dd>
          <dt>Applied revision</dt>
          <dd title={snapshot.appliedRevision ?? ''}>
            <code>{shortRevision(snapshot.appliedRevision)}</code>
          </dd>
          {snapshot.lastFailure && (
            <>
              <dt>Last failure</dt>
              <dd>{snapshot.lastFailure}</dd>
            </>
          )}
        </dl>
        <PairSummary pair={snapshot.applied} title="Applied Models (Last Good)" />
        <PairSummary pair={snapshot.saved} title="Saved Models" />
      </section>
    </div>
  )
}
