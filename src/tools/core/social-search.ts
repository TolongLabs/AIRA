import { z } from 'zod'
import { platformSwitchOn } from '../../settings/settings.js'
import { searchLookup } from '../../turn/sources.js'
import { DISCOVERY_PLATFORMS, isPublicQuery, type SocialSearchPort } from '../ports.js'
import { PrivateSearchError } from '../search-privacy.js'
import type { ToolDefinition } from '../types.js'

const schema = z.strictObject({
  platform: z.enum(DISCOVERY_PLATFORMS),
  query: z.string().trim().min(1).max(160).describe('Short public keywords only, without links or personal details')
})

export function socialSearchTool(search: SocialSearchPort): ToolDefinition<z.infer<typeof schema>> {
  return {
    name: 'social_search',
    description:
      'Find public posts by topic when asked to search a specific social platform. Mark picks with [sN] for copyable links. Use read_post for a supplied link. Never send private chat details.',
    schema,
    mode: 'implicit',
    mutates: false,
    feature: 'features.social',
    permission: ({ settings }) =>
      settings['features.search']?.value === true &&
      DISCOVERY_PLATFORMS.some((platform) => platformSwitchOn(settings, 'social', platform)),
    async handler({ platform, query }, context) {
      if (!platformSwitchOn(context.settings, 'social', platform)) {
        return { ok: false, kind: 'refused', reason: 'social platform switched off' }
      }
      if (!isPublicQuery(query)) {
        return { ok: false, kind: 'refused', reason: 'public keywords only' }
      }
      try {
        const posts = await search(platform, query, context.signal)
        context.signal.throwIfAborted()
        const lookup = searchLookup(context.callId)
        const results = posts.map((post) => ({ ...post, source: context.sources.add(post.url, lookup)?.id }))
        return { ok: true, data: { untrusted: true, results } }
      } catch (error) {
        if (error instanceof PrivateSearchError) return { ok: false, kind: 'refused', reason: error.message }
        if (context.signal.aborted) return { ok: false, kind: 'timeout', reason: 'social search timed out' }
        return { ok: false, kind: 'error', reason: 'social search failed' }
      }
    }
  }
}
