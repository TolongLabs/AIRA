import { parseArgs } from 'node:util'
import { loadConfig } from '../src/config/loader.js'
import { formatSocialResults, loadSocialCases, runSocialCheck } from '../src/live/social.js'
import { SocialPostViewer } from '../src/social/viewer.js'
import { isYtDlpAvailable } from '../src/social/yt-dlp.js'

const { values } = parseArgs({ options: { config: { type: 'string', default: 'config.yml' } } })
const { social } = loadConfig(values.config ?? 'config.yml')

// No cache, no database and no key: every run asks the platforms again, and no paid reader can start.
const viewer = new SocialPostViewer({ ...social, cacheTtlMs: 0 })
const extractor = await isYtDlpAvailable(social.ytDlpPath)
if (!extractor) process.stderr.write(`yt-dlp is missing at '${social.ytDlpPath}': its link types will fail\n`)
viewer.setYtDlpAvailable(extractor)

const results = await runSocialCheck(loadSocialCases('live/social.yml'), viewer, { mirrors: social.mirrors })
process.stdout.write(`${formatSocialResults(results)}\n`)
process.exit(results.some((row) => row.result === 'fail' || row.result === 'gone') ? 1 : 0)
