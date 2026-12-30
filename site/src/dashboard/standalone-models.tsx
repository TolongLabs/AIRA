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
  const [activation, setActivation] = useState<{ revision: string; deadline: number; accepted: boolean } | null>(null)
  /** A refused or lost write leaves the shown state unconfirmed until the next readback. */
  const [doubted, setDoubted] = useState(false)
  const [timedOut, setTimedOut] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [typed, setTyped] = useState<Typed>({})
  const [offered, setOffered] = useState({ media: false, images: false })
  const [cleared, setCleared] = useState<Typed>({})
  const [refused, setRefused] = useState(false)
  const write = useRef<AbortController | null>(null)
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
    setOffered((seen) => ({ media: seen.media || now.media, images: seen.images || now.images }))
    // A settled readback ends the doubt an expired deadline left.
    if (next.activation === 'idle') setTimedOut(false)
    // Only a complete valid readback becomes a baseline.
    setDraft((current) => (current ? followDraft(current, next) : isComplete(next) ? seedDraft(next) : null))
  }, [])
  /** The readback, or null when it failed, came too late or a newer answer is already shown. */
  const load = useCallback(
    async (deadline = Infinity) => {
      const current = guard.read()
      try {
        const next = await core.standaloneConfig()
        if (!current() || Date.now() >= deadline) return null
        accept(next)
        return next
      } catch {
        if (current() && Date.now() < deadline) setOffline(true)
        return null
      }
    },
    [guard, accept]
  )
  useEffect(
    () =>
      credentialFeed.subscribe({
        refused() {
          // Nothing started under this credential counts any more. The draft stays in memory.
          guard.withdraw()
          write.current?.abort()
          setRefused(true)
          setSnapshot(null)
          setOffline(false)
          setActivation(null)
          setTimedOut(false)
          setSaveError('')
        },
        renewed() {
          setRefused(false)
          void load()
        },
        written: () => {}
      }),
    [guard, load]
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
    if (activation || timedOut || !snapshot?.savedRevision || snapshot.activation === 'idle') return
    setActivation({ revision: snapshot.savedRevision, deadline: Date.now() + 60_000, accepted: true })
  }, [activation, timedOut, snapshot])
  useEffect(() => {
    if (!activation) return
    let live = true
    let timer = 0
    const limit = window.setTimeout(
      () => {
        // Reads that began before the deadline are dropped.
        guard.write()()
        setActivation(null)
        setTimedOut(true)
      },
      Math.max(0, activation.deadline - Date.now())
    )
    async function poll() {
      // A failed read is not a failed activation. Keep polling until the deadline.
      const next = await load(activation!.deadline)
      if (!live) return
      if (next && next.activation === 'idle') {
        if (next.appliedRevision === activation!.revision) {
          setActivation(null)
          if (!next.lastFailure)
            toast(next.configuration === 'configured' ? 'Model revision applied.' : 'Setup still required.')
          return
        }
        if (next.lastFailure) {
          setActivation(null)
          toast('Activation failed. The previous applied revision is unchanged.', false)
          return
        }
      }
      timer = window.setTimeout(() => void poll(), 2000)
    }
    if (activation.accepted) void poll()
    return () => {
      live = false
      window.clearTimeout(timer)
      window.clearTimeout(limit)
    }
  }, [activation, load, guard])

  async function save(from: ModelDraft) {
    if (!snapshot || saving || activation || offline || snapshot.activation !== 'idle') return
    const problem = saveProblem(from, snapshot, { offered, typed })
    // A lost capability is already said above the buttons.
    if (problem) return setSaveError(lostCapability(offered, snapshot) ? '' : problem)
    setSaveError('')
    setSaving(true)
    const answered = guard.write()
    const controller = (write.current = new AbortController())
    const timer = window.setTimeout(() => controller.abort(), 60_000)
    const refusals = credentialFeed.refusals()
    try {
      const body = saveBody(from, snapshot, keys())
      const next = await abandonable(controller, core.saveStandaloneConfig(body, controller.signal))
      answered()
      accept(next)
      setDraft(seedDraft(next))
      setTimedOut(false)
      clearKeys()
      toast('Saved. Apply to activate it.')
    } catch (error) {
      answered()
      // The refused page has said why. Renewal reads again.
      if (refusals !== credentialFeed.refusals()) return
      // Refused or lost, the write is unconfirmed until read again.
      setDoubted(true)
      if (error instanceof CoreError && error.code === 'model_config_invalid')
        setSaveError('The core refused the model setup (model_config_invalid). Check the fields and save again.')
      else if (!(error instanceof CoreError && (error.code === 'stale_revision' || error.code === 'revision_required')))
        toast(reasonText(error), false)
      await load()
    } finally {
      window.clearTimeout(timer)
      setSaving(false)
    }
  }

  async function applyRevision() {
    const revision = snapshot?.savedRevision
    if (!revision || saving || activation || offline || snapshot.activation !== 'idle') return
    if (lostCapability(offered, snapshot)) return
    const deadline = Date.now() + 60_000
    setTimedOut(false)
    setActivation({ revision, deadline, accepted: false })
    const answered = guard.write()
    const controller = (write.current = new AbortController())
    const timer = window.setTimeout(() => controller.abort(), 60_000)
    const refusals = credentialFeed.refusals()
    try {
      const next = await abandonable(controller, core.activateStandaloneConfig(revision, controller.signal))
      answered()
      if (Date.now() >= deadline) return expire()
      accept(next)
      setActivation({ revision, deadline, accepted: true })
    } catch (error) {
      answered()
      if (refusals !== credentialFeed.refusals()) return
      if (controller.signal.aborted || Date.now() >= deadline) return expire()
      setActivation(null)
      setDoubted(true)
      toast(reasonText(error), false)
      await load()
    } finally {
      window.clearTimeout(timer)
    }
  }

  function expire() {
    setActivation(null)
    setTimedOut(true)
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
  const blocked = stale && conflicts(shown, snapshot, typed).length > 0
  const applying = Boolean(activation)
  const lost = lostCapability(offered, snapshot)
  const locked = saving || applying || offline || !complete || snapshot.activation !== 'idle'
  const view = saveState(snapshot, { applying, timedOut, unconfirmed: doubted || offline })
  const media = formMedia(shown)
  const offersMedia = snapshot.optionalRoles?.includes('media')
  const watcherEnabled = Boolean(
    media.enabled && !media.clearKey && (typed.media || snapshot.saved?.media?.credentialConfigured)
  )
  const discard = () => {
    clearKeys()
    setSaveError('')
    setDraft(seedDraft(snapshot))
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
              {differences(shown, snapshot, typed).map((difference) => (
                <li key={difference.role}>
                  {difference.role} differs: {difference.fields.join(', ')}
                </li>
              ))}
            </ul>
          </div>
          {blocked && <p>Both sessions changed the same role. Copy what you need, then discard this draft.</p>}
          <div className="core-actions">
            {!blocked && (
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
