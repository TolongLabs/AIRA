import type { FormEvent, ReactNode } from 'react'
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

/** One role of the route editor. An adapter passes only what its backend supports. */
export function ModelRoleFields({
  role,
  route,
  provider,
  fields,
  value,
  onChange,
  placeholder,
  id,
  disabled,
  before,
  children
}: {
  role: ReplyRole
  route: { value: string; options: { value: string; label: string; disabled?: boolean }[]; onChange(v: string): void }
  provider?: { value: string; options: { value: string; label: string }[]; hint?: string; onChange(v: string): void }
  fields: readonly RoleField[]
  value: (field: RoleField) => string
  onChange: (field: RoleField, next: string) => void
  placeholder?: (field: RoleField) => string | undefined
  id?: (field: RoleField | 'provider') => string
  disabled?: boolean
  before?: ReactNode
  children?: ReactNode
}) {
  return (
    <fieldset>
      <legend>{role === 'main' ? 'Primary' : 'Fallback'} Model</legend>
      {before}
      <label>
        Route
        <FormSelect
          label={role + ' route'}
          value={route.value}
          options={route.options}
          disabled={disabled}
          onChange={route.onChange}
        />
      </label>
      {provider && (
        <label>
          API provider
          <FormSelect
            label={role + ' API provider'}
            id={id?.('provider')}
            value={provider.value}
            options={provider.options}
            disabled={disabled}
            onChange={provider.onChange}
          />
          {provider.hint && <small>{provider.hint}</small>}
        </label>
      )}
      {fields.map((field) => (
        <label key={field}>
          {labels[field]}
          <Input
            id={id?.(field)}
            aria-label={role + ' ' + field}
            value={value(field)}
            placeholder={placeholder?.(field)}
            disabled={disabled}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => onChange(field, e.target.value)}
          />
        </label>
      ))}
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
  actions: ReactNode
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
      <div className="core-actions">{actions}</div>
    </form>
  )
}
