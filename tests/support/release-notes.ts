import { NOTES_SECTIONS } from '../../scripts/release/notes.js'

/** Complete notes for a made-up release; `action` is the Operator Action body. */
export const releaseNotesFile = (version: string, action = 'None.') =>
  [
    `# AIRA ${version}`,
    '',
    '- **Date:** 2026-12-30',
    ...NOTES_SECTIONS.flatMap((name) => ['', `## ${name}`, '', name === 'Operator Action' ? action : 'None.']),
    ''
  ].join('\n')
