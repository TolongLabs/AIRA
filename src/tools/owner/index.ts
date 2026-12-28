// The owner's market tools (docs/trd/tools.md#owner-tools), behind `features.owner`.
import type { Config } from '../../config/schema.js'
import type { ToolRegistry } from '../registry.js'
import { marketTools } from './market-tools.js'
import { createMarketsPort, type MarketsPort } from './markets.js'

export function registerOwnerTools(
  registry: ToolRegistry,
  config: Config['owner'],
  options: { markets?: MarketsPort } = {}
): void {
  const markets = options.markets ?? createMarketsPort({ timeoutMs: config.timeoutMs })
  const tools = marketTools({ markets, ...(config.marketsConfig ? { configPath: config.marketsConfig } : {}) })
  for (const tool of tools) registry.register(tool)
}
