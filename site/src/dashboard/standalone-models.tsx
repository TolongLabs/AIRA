import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { Button, Input, Spinner, Toggle } from '@/components/ui'
import { toast } from '@/lib/hooks'
import { CoreError, core, reasonText, type StandaloneModelPair } from '@/lib/core'
import { Loading } from './loading'
import { ModelCards } from './model-card'
import {
  describedBy,
  type Mark,
  MarkHint,
  MarkWord,
  ModelRoleFields,
  providerOptions,
  RouteForm,
  type RoleField
} from './model-role-fields'
import { ModelsHead, SaveState } from './model-save-state'
import { ApplyButton } from './apply-button'
import { SaveBar } from './save-bar'
import {
  boundStatus,
  cardModel,
  conflicts,
  configurationLabel,
  differences,
  formMedia,
  formRole,
  isComplete,
  isDirty,
  lostCapability,
  movesSavedKey,
  saveBody,
  saveProblem,
  seedDraft,
  shortRevision,
  type Keys,
  type MediaValues,
  type ReplyRole,
  type RoleValues
} from './standalone-model-adapter'
import {
  boundKeys,
  editable,
  editorView,
  initialEditor,
  polls,
  reduce,
  submittable,
  typedPresence,
  unknownText,
  type EditorInput,
  type KeyRole,
  type WriteFailure
} from './model-editor-state'
import { credentialFeed } from './credential'
import { useModelStatus } from './use-model-status'
import './deployment-settings.css'

/* The standalone adapter of the shared model editor (docs/trd/dashboard-state.md#shared-model-editor). It only
   calls protected core routes. Keys stay in uncontrolled inputs, never in state. */

const fieldIds = { provider: 'provider', model: 'model', baseUrl: 'base', effort: 'effort', deepEffort: 'deep' }
const neededFields: readonly RoleField[] = ['model', 'baseUrl']
const optionalFields: readonly RoleField[] = ['effort', 'deepEffort']
const placeholders: Partial<Record<RoleField, string>> = { model: 'model id', baseUrl: 'https://…' }
const marks: Record<RoleField | 'provider', Mark> = {
  provider: { required: true },
  model: { required: true },
  baseUrl: { required: true },
  effort: { required: false, hint: 'Empty uses the model default.' },
  deepEffort: { required: false, hint: 'Empty uses the normal effort.' }
}
const priceMark: Mark = {
  required: false,
  hint: 'USD per million tokens. Empty counts as 0, so the monthly cap can miss calls.'
}

/** What the core's refusal or silence means for a write. */
function failure(error: unknown): { error: WriteFailure; text?: string } {
  const code = error instanceof CoreError ? error.code : ''
  if (error instanceof CoreError && error.status === 401) return { error: 'unsent' }
  if (code === 'model_config_invalid') return { error: 'invalid' }
  if (code === 'stale_revision' || code === 'revision_required') return { error: 'stale' }
  return { error: 'lost', text: reasonText(error) }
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
  on,
  saved,
  disabled,
  keyInput,
  onInput
}: {
  id: string
  /** The role that this key belongs to is on. */
  on: boolean
  saved: boolean
  disabled: boolean
  keyInput: RefObject<HTMLInputElement | null>
  onInput: (entered: boolean) => void
}) {
  // Presence follows the mounted input: a key that leaves the page no longer counts.
  const report = useRef(onInput)
  report.current = onInput
  useEffect(() => () => report.current(false), [])
  const hint = saved ? 'Empty keeps the saved key. Never shown back.' : 'Never shown back.'
  const mark = on ? { required: true, hint } : undefined
  return (
    <label>
      <span>
        API key <MarkWord id={id} mark={mark} />
      </span>
      <Input
        id={id}
        aria-label="API key"
        aria-describedby={describedBy(id, mark)}
        type="password"
        ref={keyInput}
        disabled={disabled}
        autoComplete="new-password"
        onChange={(event) => onInput(event.target.value !== '')}
      />
      <MarkHint id={id} mark={mark} />
    </label>
  )
}

function RoleEditor({
  role,
  values,
  firstSetup,
  savedKey,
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
  savedKey: boolean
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
        onChange: (provider) => onChange({ provider })
      }}
      fields={neededFields}
      optional={optionalFields}
      value={(field) => values[field]}
      placeholder={(field) => placeholders[field]}
      mark={(field) =>
        !values.enabled
          ? undefined
          : field === 'provider' && firstSetup && role === 'main'
            ? { required: true, hint: 'Anthropic is the recommended choice.' }
            : marks[field]
      }
      onChange={(field, next) => onChange({ [field]: next })}
      needed={
        <>
          <KeyField
            id={id + '-key'}
            on={values.enabled}
            saved={savedKey}
            disabled={off || values.clearKey}
            keyInput={keyInput}
            onInput={onKey}
          />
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
            onChange={(clearKey) => onChange({ clearKey })}
            label="Remove the saved key on save"
          />
        </>
      }
      extras={(
        [
          ['priceIn', 'in', 'Input price'],
          ['priceOut', 'out', 'Output price'],
          ['priceCached', 'cached', 'Cached price']
        ] as const
      ).map(([field, suffix, label]) => (
        <label key={field}>
          <span>
            {label} <MarkWord id={`${id}-${suffix}`} mark={values.enabled ? priceMark : undefined} />
          </span>
          <Input
            id={`${id}-${suffix}`}
            aria-label={label}
            aria-describedby={describedBy(`${id}-${suffix}`, values.enabled ? priceMark : undefined)}
            value={values[field]}
            disabled={off}
            inputMode="decimal"
            placeholder="0"
            autoComplete="off"
            onChange={(e) => onChange({ [field]: e.target.value })}
          />
          <MarkHint id={`${id}-${suffix}`} mark={values.enabled ? priceMark : undefined} />
        </label>
      ))}
    >
      {supportsImageInput && (
        <div>
          <Toggle
            // The displayed provider default is not the owner's permission for watcher-free intake.
            checked={values.imageInput ?? (watcherEnabled && values.provider.trim() === 'anthropic')}
            disabled={off}
            onChange={(imageInput) => onChange({ imageInput })}
            label={`Send images to the ${role} model`}
            describedBy={id + '-images-hint'}
          />
          <small id={id + '-images-hint'}>
            Enable only if the model accepts images. When off, it receives text only. Chat permissions still apply.
          </small>
        </div>
      )}
    </ModelRoleFields>
  )
}

function MediaEditor({
  values,
  savedKey,
  disabled,
  keyInput,
  onKey,
  onChange
}: {
  values: MediaValues
  savedKey: boolean
  disabled: boolean
  keyInput: RefObject<HTMLInputElement | null>
  onKey: (entered: boolean) => void
  onChange: (patch: Partial<MediaValues>) => void
}) {
  const off = disabled || !values.enabled
  const mark = values.enabled ? marks.model : undefined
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
        <span>
          Model ID <MarkWord id="standalone-media-model" mark={mark} />
        </span>
        <Input
          id="standalone-media-model"
          aria-label="Model ID"
          aria-describedby={describedBy('standalone-media-model', mark)}
          value={values.model}
          disabled={off}
          placeholder="Gemini model ID"
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => onChange({ model: e.target.value })}
        />
      </label>
      <KeyField
        id="standalone-media-key"
        on={values.enabled}
        saved={savedKey}
        disabled={off || values.clearKey}
        keyInput={keyInput}
        onInput={onKey}
      />
      <Toggle
        checked={values.clearKey}
        disabled={off}
        onChange={(clearKey) => onChange({ clearKey })}
        label="Remove the saved media key on save"
      />
    </fieldset>
  )
}

export function StandaloneModels() {
  const [state, setState] = useState(initialEditor)
  const editor = useRef(state)
  const send = useCallback((input: EditorInput) => {
    editor.current = reduce(editor.current, { ...input, now: Date.now() })
    setState(editor.current)
    return editor.current
  }, [])
  const issued = useRef(0)
  const write = useRef<{ id: number; controller: AbortController } | null>(null)
  /** Health's word that an unreadable store still has a running primary model. */
  const [runs, setRuns] = useState(false)
  const mainKey = useRef<HTMLInputElement>(null)
  const fallbackKey = useRef<HTMLInputElement>(null)
  const mediaKey = useRef<HTMLInputElement>(null)
  const staleNotice = useRef<HTMLDivElement>(null)
  const { snapshot, operation, offered, offline, refused, notice } = state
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
  // The fields follow the state: a key that it has let go of leaves the page too.
  useLayoutEffect(() => {
    for (const [role, input] of [
      ['main', mainKey],
      ['fallback', fallbackKey],
      ['media', mediaKey]
    ] as const)
      if (input.current?.value && !state.typed[role]) input.current.value = ''
  }, [state.typed])

  const load = useCallback(async () => {
    for (;;) {
      const id = ++issued.current
      send({ type: 'read', id })
      const sent = credentialFeed.epoch()
      try {
        const answer = await core.standaloneConfig()
        // Read under a credential that has been replaced since: read again, unless the answer no longer counts.
        if (credentialFeed.epoch() !== sent && editor.current.floor < id) continue
        send({ type: 'answered', id, answer })
      } catch {
        send({ type: 'failed', id, error: 'lost' })
      }
      return
    }
  }, [send])

  useEffect(
    () =>
      credentialFeed.subscribe({
        refused: () => void send({ type: 'refused' }),
        renewed() {
          send({ type: 'renewed' })
          void load()
        },
        replaced() {
          send({ type: 'replaced' })
          void load()
        },
        written: () => {}
      }),
    [send, load]
  )
  useEffect(() => {
    void load()
  }, [load])
  const reading = !operation || operation.kind === 'save'
  useEffect(() => {
    if (!reading) return
    const onFocus = () => void load()
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [load, reading])

  // The deadline of the operation in hand. A timer may fire a moment before the clock says so.
  const deadline = operation?.deadline
  useEffect(() => {
    if (deadline === undefined) return
    let timer = 0
    const arm = () => {
      timer = window.setTimeout(
        () => (Date.now() < deadline ? arm() : void send({ type: 'tick' })),
        Math.max(1, deadline - Date.now())
      )
    }
    arm()
    return () => window.clearTimeout(timer)
  }, [deadline, send])
  // A write that its operation no longer waits for is abandoned, so a waiting transport does not send it.
  useEffect(() => {
    if (write.current && write.current.id !== operation?.id) write.current.controller.abort()
  }, [operation])
  // Once a request is answered or lost, its operation reads until a readback ends it.
  const following = polls(state) ? operation!.id : null
  useEffect(() => {
    if (following === null) return
    let live = true
    let timer = 0
    async function poll() {
      // A failed read is not a failed activation. Keep polling until the deadline.
      await load()
      if (live && editor.current.operation?.id === following) timer = window.setTimeout(() => void poll(), 2000)
    }
    void poll()
    return () => {
      live = false
      window.clearTimeout(timer)
    }
  }, [following, load])
  useEffect(() => {
    if (!notice) return
    // With a newer change in the draft the bar speaks of that one, and the toast alone tells the news.
    const { draft } = editor.current
    const quiet = notice.inBar && !(draft && isDirty(draft, typedPresence(editor.current)))
    toast(notice.text, !notice.failed, quiet)
  }, [notice])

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

  async function submit(kind: 'save' | 'apply') {
    const id = ++issued.current
    // `snapshot` is the one that this render, and so its button, shows.
    const revision = snapshot?.savedRevision ?? null
    const next = send(kind === 'save' ? { type: kind, id } : { type: kind, id, revision })
    if (next.operation?.id !== id) return
    const controller = new AbortController()
    write.current = { id, controller }
    const sent = credentialFeed.epoch()
    try {
      const answer = await (kind === 'save'
        ? core.saveStandaloneConfig(saveBody(next.draft!, next.snapshot!, boundKeys(next, keys())), controller.signal)
        : core.activateStandaloneConfig(next.operation.revision, controller.signal))
      send({ type: 'answered', id, answer, replaced: credentialFeed.epoch() !== sent })
    } catch (error) {
      send({ type: 'failed', id, ...failure(error) })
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
  const shown = state.draft ?? seedDraft(snapshot)
  const complete = isComplete(snapshot)
  const stale = complete && shown.revision !== snapshot.savedRevision
  const saving = operation?.kind === 'save'
  const applying = operation?.kind === 'apply'
  const lost = lostCapability(offered, snapshot)
  const typed = typedPresence(state)
  // With a role unknown there is nothing to compare, and nothing to move onto.
  const blocked = stale && !lost && conflicts(shown, snapshot, typed).length > 0
  const locked = !editable(state)
  const waiting = !submittable(state)
  const view = editorView(state, runs)
  const media = formMedia(shown)
  const offersMedia = snapshot.optionalRoles?.includes('media')
  const watcherEnabled = Boolean(
    media.enabled && !media.clearKey && (typed.media || snapshot.saved?.media?.credentialConfigured)
  )
  const unapplied = !blocked && snapshot.savedRevision !== snapshot.appliedRevision
  const changes = saving || (state.draft !== null && isDirty(state.draft, typed))
  // An accepted activation shows progress only. Before the answer, the pressed button stays and waits.
  const activating = view?.word === 'Applying'
  const unknown = view?.word === 'Unknown'
  const pending = activating
    ? 'Applying changes'
    : changes
      ? 'Unsaved changes'
      : unapplied
        ? unknown
          ? 'Saved, not confirmed'
          : view?.word === 'Failed'
            ? 'Activation failed'
            : 'Saved, not applied'
        : ''
  const onKey = (role: KeyRole) => (entered: boolean) => void send({ type: 'key', role, entered })
  const discard = () => void send({ type: 'discard' })
  return (
    <div className="core-settings">
      <ModelsHead
        title="Reply Models"
        intro="The primary route handles WhatsApp replies. The fallback takes eligible failures."
        disabled={saving || applying}
        onRefresh={() => void load()}
      />
      {/* During an activation the core restarts, and a failed poll is expected. */}
      {offline && !activating && (
        <p role={changes ? undefined : 'alert'}>The readback failed. Showing the last known values.</p>
      )}
      {view && (
        <SaveState state={view.word}>
          <span>{view.message}</span> <span title={snapshot.appliedRevision ?? ''}>{view.running}</span>
        </SaveState>
      )}
      {stale && (
        <div className="core-apply" role="alert" ref={staleNotice} tabIndex={-1}>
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
                disabled={waiting}
                onClick={() => {
                  const revision = snapshot.savedRevision
                  if (send({ type: 'rebase', revision }).draft?.revision === revision) void submit('save')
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
        unavailable={snapshot.configuration === 'invalid'}
      />
      <section className="dashboard-pane core-router">
        <h2>Reply Routes</h2>
        <RouteForm
          onSubmit={() => {
            if (!stale) void submit('save')
          }}
          roles={(['main', 'fallback'] as const).map((role) => (
            <RoleEditor
              key={role}
              role={role}
              values={formRole(shown, role)}
              firstSetup={snapshot.savedRevision === null}
              savedKey={snapshot.saved?.[role]?.credentialConfigured === true}
              supportsImageInput={snapshot.supportsImageInput === true}
              watcherEnabled={watcherEnabled}
              disabled={locked}
              keyInput={role === 'main' ? mainKey : fallbackKey}
              movesKey={movesSavedKey(shown, role, typed)}
              keyCleared={Boolean(state.cleared[role])}
              onKey={onKey(role)}
              onChange={(patch) => void send({ type: 'edit', role, patch })}
            />
          ))}
        >
          {offersMedia && (
            <MediaEditor
              values={media}
              savedKey={snapshot.saved?.media?.credentialConfigured === true}
              disabled={locked}
              keyInput={mediaKey}
              onKey={onKey('media')}
              onChange={(patch) => void send({ type: 'media', patch })}
            />
          )}
          {(!complete || lost) && <p role="alert">{saveProblem(shown, snapshot, { offered })}</p>}
          {state.error && !pending && <p role="alert">{state.error}</p>}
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
      <SaveBar
        open={pending !== ''}
        title={pending}
        busy={activating}
        detail={
          // The bar is a status already, so nothing in it is an alert.
          state.error || (changes && unknown ? unknownText(state) : null)
        }
      >
        {activating ? null : changes && stale ? (
          // The notice above holds the choices of a stale draft.
          <button type="button" data-primary onClick={() => staleNotice.current?.focus()}>
            Review
          </button>
        ) : changes ? (
          <>
            <button type="button" disabled={saving || applying} onClick={discard}>
              Discard changes
            </button>
            <button type="button" data-primary disabled={waiting} onClick={() => void submit('save')}>
              {saving && <Spinner />} Save revision
            </button>
          </>
        ) : (
          <ApplyButton blocked={waiting || lost} onPress={() => void submit('apply')}>
            {applying && <Spinner />} Apply saved revision
          </ApplyButton>
        )}
      </SaveBar>
    </div>
  )
}
