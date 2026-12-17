// A member's chosen name enters the prompt and mention rewriting, so it keeps the same narrow shape the gateway's
// group prefix allows (docs/trd/prompt-engine.md#context-chaining).

const MAX_NAME_CODE_POINTS = 40
// Brackets, colons, quotes, angle brackets, control and format characters, and line or paragraph separators.
const UNSAFE = /[[\]:"<>\p{Cc}\p{Cf}\u2028\u2029]/gu

/** A display name with no characters that could forge a speaker line, a tag or a link, at most 40 code points. */
export function cleanSenderName(name: string): string {
  const flat = name.replace(UNSAFE, ' ').replace(/\s+/g, ' ').trim()
  return Array.from(flat).slice(0, MAX_NAME_CODE_POINTS).join('').trim()
}

/** The most UTF-16 units a cleaned name can take. */
export const MAX_NAME_UNITS = MAX_NAME_CODE_POINTS * 2
