import type { Config } from '../../config/schema.js'
import type { TurnContext } from '../../turn/types.js'
import type { ToolPorts } from '../ports.js'
import { registryDepsOf, type ToolRegistry } from '../registry.js'
import { type AgentsTools, agentsLookupTool, agentsPrepareTool } from './agents.js'
import { helpTool, type ListOptions, listTool } from './describe.js'
import { type FeedbackToolOptions, feedbackLinkTool } from './feedback.js'
import { type IdentifyToolOptions, identifyImageTool } from './identify.js'
import { forgetTool, historySearchTool, lingoNoteTool, noteTool, recallTool } from './memory.js'
import { setMuteTool } from './mute.js'
import { type ReminderScopeFor, reminderCancelTool, reminderListTool, reminderSetTool } from './reminders.js'
import { makeReportTool } from './report.js'
import { reportPdfTool, researchStartTool } from './research.js'
import { socialSearchTool } from './social-search.js'
import { readPageTool, readPostTool, sendPhotoTool, webSearchTool } from './web.js'

export const CORE_TOOL_NAMES = [
  'recall',
  'note',
  'forget',
  'history_search',
  'lingo_note',
  'web_search',
  'read_page',
  'read_post',
  'send_photo',
  'reminder_set',
  'reminder_list',
  'reminder_cancel',
  'set_mute',
  'make_report',
  'feedback_link',
  'research_start',
  'report_pdf',
  'help',
  'list'
] as const

export type { AgentsTools } from './agents.js'

export interface CoreToolOptions {
  agents?: AgentsTools
  feedback: FeedbackToolOptions
  searchDepth?: Config['search']['depth']
  identify?: IdentifyToolOptions
  standaloneTextOnly?: boolean
  standaloneReportPermission?: (context: TurnContext) => boolean
  standalonePhotoPermission?: (context: TurnContext) => boolean
  standaloneReminderScope?: ReminderScopeFor
  /** What `/list` may claim on this install. */
  list?: ListOptions
}

const DEFAULT_OPTIONS: CoreToolOptions = {
  feedback: { formUrl: '', referenceEntryId: '', refTtlHours: 168 }
}

export function registerCoreTools(
  registry: ToolRegistry,
  ports: ToolPorts,
  options: CoreToolOptions = DEFAULT_OPTIONS
): void {
  const { storage, logger } = registryDepsOf(registry)

  registry.register(recallTool(ports))
  registry.register(noteTool(ports))
  registry.register(forgetTool(ports))
  registry.register(historySearchTool(ports))
  registry.register(lingoNoteTool(ports))
  registry.register(webSearchTool(ports, options.searchDepth))
  registry.register(readPageTool(ports))
  registry.register(readPostTool(ports))
  if (ports.socialSearch) registry.register(socialSearchTool(ports.socialSearch))
  if (!options.standaloneTextOnly) {
    registry.register(sendPhotoTool(storage, ports))
    registry.register(reminderSetTool(storage, ports, logger))
    registry.register(reminderListTool(storage))
    registry.register(reminderCancelTool(storage, ports, logger))
  } else if (options.standaloneReminderScope) {
    const scopeFor = options.standaloneReminderScope
    const permission = (context: TurnContext) => scopeFor(context) !== null
    registry.register({ ...reminderSetTool(storage, ports, logger, scopeFor), permission })
    registry.register({ ...reminderListTool(storage, scopeFor), permission })
    registry.register({ ...reminderCancelTool(storage, ports, logger, scopeFor), permission })
  }
  if (options.standaloneTextOnly && options.standalonePhotoPermission) {
    registry.register({ ...sendPhotoTool(storage, ports), permission: options.standalonePhotoPermission })
  }
  registry.register(setMuteTool(storage))
  // Both installs. The agents permission itself follows the standalone capability.
  if (options.agents) {
    registry.register(agentsLookupTool(options.agents))
    registry.register(agentsPrepareTool(options.agents))
  }
  if (!options.standaloneTextOnly) {
    registry.register(makeReportTool(storage, ports))
    registry.register(feedbackLinkTool(options.feedback))
    if (options.identify) registry.register(identifyImageTool(options.identify))
    registry.register(researchStartTool(storage))
    registry.register(reportPdfTool(ports))
  } else if (options.standaloneReportPermission) {
    registry.register({ ...makeReportTool(storage, ports), permission: options.standaloneReportPermission })
  }
  registry.register(helpTool(registry, options.list))
  registry.register(listTool(registry, options.list))
}
