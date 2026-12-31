import { RefreshCw } from 'lucide-react'
import type { ReactNode } from 'react'
import { Button } from '@/components/ui'
import type { SaveStateView } from './standalone-model-adapter'

/** The title row of a Host Settings model page. */
export function ModelsHead({
  title,
  intro,
  disabled,
  onRefresh
}: {
  title: string
  intro: string
  disabled: boolean
  onRefresh: () => void
}) {
  return (
    <div className="core-settings-head">
      <div>
        <h2>{title}</h2>
        <p>{intro}</p>
      </div>
      <Button size="sm" disabled={disabled} onClick={onRefresh}>
        <RefreshCw size={15} /> Refresh
      </Button>
    </div>
  )
}

/** The one save state of the page, in words. The save bar holds its action and announces its changes. */
export function SaveState({ state, children }: { state: SaveStateView['word']; children: ReactNode }) {
  return (
    <div className="core-apply core-save-state" data-state={state.toLowerCase()}>
      <div>
        <strong>{state}</strong>
        {children}
      </div>
    </div>
  )
}
