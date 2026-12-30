import { RefreshCw } from 'lucide-react'
import type { ReactNode } from 'react'
import type { DeploymentModel, ModelRoleStatus } from '../../../src/config/dashboard-types'
import { Button } from '@/components/ui'
import { balanceLines, formatCheckedAt, formatLastCall, modelStatusLabel } from '@/lib/model-status'
import type { useModelStatus } from './use-model-status'
import './deployment-settings.css'

function ModelCard({
  title,
  model,
  credential,
  status,
  statusUnavailable,
  statusLoaded
}: {
  title: string
  model: DeploymentModel
  credential: ReactNode
  status?: ModelRoleStatus
  statusUnavailable: boolean
  /** The status answer has arrived; a role missing from it is not configured. */
  statusLoaded: boolean
}) {
  return (
    <section className="dashboard-pane core-model">
      <div className="core-model-heading">
        <h2>{title}</h2>
        <span data-configured={model.configured}>{model.configured ? 'Configured' : 'Not configured'}</span>
      </div>
      <p className="core-model-id">{model.model}</p>
      <p>{model.connection}</p>
      <dl>
        <dt>Normal effort</dt>
        <dd>{model.effort}</dd>
        <dt>Deep effort</dt>
        <dd>{model.deepEffort}</dd>
        <dt>Endpoint origin</dt>
        <dd>{model.endpoint}</dd>
        <dt>Credential</dt>
        <dd>{credential}</dd>
      </dl>
      <div className="core-model-status">
        {/* A failed request says so, also above a status shown earlier. */}
        {statusUnavailable && (
          <p className="core-model-status-label" data-state="unavailable" role="status">
            Status unavailable
          </p>
        )}
        {status ? (
          <>
            <p role="status">
              <span className="core-model-status-label" data-state={status.check.state}>
                {modelStatusLabel(status.check.state)}
              </span>
            </p>
            {status.check.detail && status.check.detail !== modelStatusLabel(status.check.state) && (
              <p className="core-model-status-detail">{status.check.detail}</p>
            )}
            {status.check.state !== 'unsupported' && <p>{formatCheckedAt(status.check.checkedAt)}</p>}
            <p>{formatLastCall(status.lastCall)}</p>
            {status.balance && balanceLines(status.balance).map((line) => <p key={line}>{line}</p>)}
          </>
        ) : (
          // A role missing from a loaded answer has no model set; the card heading already says so.
          !statusUnavailable && !statusLoaded && <p role="status">Checking…</p>
        )}
      </div>
    </section>
  )
}

/** The Primary and Fallback cards with their status refresh. */
export function ModelCards({
  models,
  status,
  canRefresh = true,
  unavailable = false,
  credential = (model) => model.credential
}: {
  models: { main: DeploymentModel; fallback: DeploymentModel }
  status: ReturnType<typeof useModelStatus>
  canRefresh?: boolean
  /** The targets are withheld, so nothing is said about a model or a key. */
  unavailable?: boolean
  credential?: (model: DeploymentModel) => ReactNode
}) {
  return (
    <>
      <div className="core-model-grid">
        {(['main', 'fallback'] as const).map((role) => {
          const title = role === 'main' ? 'Primary Model' : 'Fallback Model'
          if (unavailable)
            return (
              <section className="dashboard-pane core-model" key={role}>
                <div className="core-model-heading">
                  <h2>{title}</h2>
                  <span data-configured={false}>Unavailable</span>
                </div>
                <p>The Stored Settings of This Model Cannot Be Read.</p>
              </section>
            )
          return (
            <ModelCard
              key={role}
              title={title}
              model={models[role]}
              credential={credential(models[role])}
              status={status.status?.roles.find((entry) => entry.role === role && entry.model === models[role].model)}
              statusUnavailable={status.failed}
              statusLoaded={Boolean(status.status)}
            />
          )
        })}
      </div>
      <div className="core-model-status-actions">
        <Button size="sm" disabled={status.loading || !canRefresh || unavailable} onClick={status.refresh}>
          <RefreshCw size={15} /> Refresh status
        </Button>
      </div>
      {status.unsent && <p role="alert">The status check was not sent. Sign in and try again.</p>}
    </>
  )
}
