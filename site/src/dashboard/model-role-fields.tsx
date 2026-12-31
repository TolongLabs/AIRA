import { type FormEvent, type ReactNode, useId } from 'react'
import { Input } from '@/components/ui'
import { FormSelect } from './form-select'
import type { ReplyRole } from './standalone-model-adapter'

export const providerOptions = [
  { value: 'anthropic', label: 'Anthropic' },
  { value: 'openai-compatible', label: 'OpenAI-Compatible' }
]

export type RoleField = 'model' | 'effort' | 'deepEffort' | 'baseUrl'
const labels: Record<RoleField, string> = {
  model: 'Model ID',
  effort: 'Normal effort',
  deepEffort: 'Deep effort',
  baseUrl: 'API endpoint'
}

/** Whether a field must be filled, in words, and what else its owner has to know. */
export interface Mark {
  required: boolean
  hint?: string
}

/** The accessible description of the control `id`: the word, then the hint. */
export const describedBy = (id: string, mark?: Mark) =>
  mark ? `${id}-mark${mark.hint ? ` ${id}-hint` : ''}` : undefined

export const MarkWord = ({ id, mark }: { id: string; mark?: Mark }) =>
  mark ? (
    <span className="field-mark" id={id + '-mark'}>
      {mark.required ? 'Required' : 'Optional'}
    </span>
  ) : null

export const MarkHint = ({ id, mark }: { id: string; mark?: Mark }) =>
  mark?.hint ? <small id={id + '-hint'}>{mark.hint}</small> : null

/** One role of the route editor. An adapter passes only what its backend supports. */
export function ModelRoleFields({
  role,
  route,
  provider,
  fields,
  value,
  onChange,
  placeholder,
  mark,
  id,
  disabled,
  before,
  needed,
  optional,
  extras,
  children
}: {
  role: ReplyRole
  route: { value: string; options: { value: string; label: string; disabled?: boolean }[]; onChange(v: string): void }
  provider?: { value: string; options: { value: string; label: string }[]; onChange(v: string): void }
  fields: readonly RoleField[]
  value: (field: RoleField) => string
  onChange: (field: RoleField, next: string) => void
  placeholder?: (field: RoleField) => string | undefined
  /** No marks for a role that is off. */
  mark?: (field: RoleField | 'provider') => Mark | undefined
  id?: (field: RoleField | 'provider') => string
  disabled?: boolean
  before?: ReactNode
  /** What must be filled besides `fields`. */
  needed?: ReactNode
  /** Fields that may stay empty. They come last, with `extras` among them. */
  optional?: readonly RoleField[]
  extras?: ReactNode
  children?: ReactNode
}) {
  const auto = useId()
  const idOf = (field: RoleField | 'provider') => id?.(field) ?? `${auto}-${field}`
  const input = (field: RoleField) => (
    <label key={field}>
      <span>
        {labels[field]} <MarkWord id={idOf(field)} mark={mark?.(field)} />
      </span>
      <Input
        id={idOf(field)}
        aria-label={labels[field]}
        aria-describedby={describedBy(idOf(field), mark?.(field))}
        value={value(field)}
        placeholder={placeholder?.(field)}
        disabled={disabled}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onChange(field, e.target.value)}
      />
      <MarkHint id={idOf(field)} mark={mark?.(field)} />
    </label>
  )
  return (
    <fieldset>
      <legend>{role === 'main' ? 'Primary' : 'Fallback'} Model</legend>
      {before}
      <label>
        Route
        <FormSelect
          label="Route"
          value={route.value}
          options={route.options}
          disabled={disabled}
          onChange={route.onChange}
        />
      </label>
      {provider && (
        <label>
          <span>
            API provider <MarkWord id={idOf('provider')} mark={mark?.('provider')} />
          </span>
          <FormSelect
            label="API provider"
            id={idOf('provider')}
            describedBy={describedBy(idOf('provider'), mark?.('provider'))}
            value={provider.value}
            options={provider.options}
            disabled={disabled}
            onChange={provider.onChange}
          />
          <MarkHint id={idOf('provider')} mark={mark?.('provider')} />
        </label>
      )}
      {fields.map(input)}
      {needed}
      {optional && (
        <div className="core-optional">
          {optional.map(input)}
          {extras}
        </div>
      )}
      {children}
    </fieldset>
  )
}

export function RouteForm({
  onSubmit,
  roles,
  actions,
  children
}: {
  onSubmit: () => void
  roles: ReactNode
  /** The buttons of a form that saves by itself. Without them the save bar saves. */
  actions?: ReactNode
  children?: ReactNode
}) {
  return (
    <form
      className="core-edit-form"
      onSubmit={(event: FormEvent) => {
        event.preventDefault()
        onSubmit()
      }}
    >
      <div className="core-model-grid">{roles}</div>
      {children}
      {actions ? (
        <div className="core-actions">{actions}</div>
      ) : (
        // Enter in a field submits the form.
        <button type="submit" hidden />
      )}
    </form>
  )
}
