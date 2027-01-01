import { Parser } from 'commonmark'

export interface Snippet {
  /** The headings above it, outermost first. */
  headings: string[]
  code: string
  block: boolean
}

export interface Document {
  snippets: Snippet[]
  /**
   * Commands that the text lists as `**Not in vX.Y.Z:**`, by release. A marking of `vX.Y.Z or earlier` is listed as
   * `<=vX.Y.Z`.
   */
  unreleased: Record<string, string[]>
  /** Raw HTML that holds code. The parser gives no code node for it. */
  htmlCode: string[]
}

/** Every code block and code span a reader sees, from the CommonMark syntax tree. */
export function readDocument(markdown: string): Document {
  const document: Document = { snippets: [], unreleased: {}, htmlCode: [] }
  const headings: string[] = []
  let title: string | undefined
  // The release of the marking being read. It ends with its sentence.
  let marking: string | undefined
  const walker = new Parser().parse(markdown).walker()
  for (let event = walker.next(); event; event = walker.next()) {
    const { node, entering } = event
    if (node.type === 'heading') {
      if (entering) title = ''
      else {
        headings.length = node.level - 1
        headings.push(title!)
        title = undefined
      }
    }
    if (!entering) {
      if (node.type === 'paragraph') marking = undefined
      continue
    }
    const text = node.literal ?? ''
    if (title !== undefined) title += text
    if (node.type === 'html_block' || node.type === 'html_inline') {
      if (/<(pre|code|kbd|samp)\b/i.test(text)) document.htmlCode.push(text)
    } else if (node.type === 'code_block' || node.type === 'code') {
      const code = { headings: headings.filter((heading) => heading !== undefined), code: text }
      document.snippets.push({ ...code, block: node.type === 'code_block' })
      if (marking) {
        document.unreleased[marking] ??= []
        document.unreleased[marking]!.push(text.replace(/^(\S*\/)?aira /, ''))
      }
    } else if (node.type === 'text') {
      const [, release, earlier] = /^Not in (v\d+\.\d+\.\d+)( or earlier)?:$/.exec(text) ?? []
      if (release && node.parent?.type === 'strong') marking = earlier ? `<=${release}` : release
      else if (text.includes('.')) marking = undefined
    }
  }
  return document
}

/** The arguments of every `aira` command in a snippet, whatever the path in front of the launcher. */
export function airaCommands(code: string): string[][] {
  return code
    .replace(/\\\n/g, ' ')
    .replace(/(^|\s)#.*$/gm, '')
    .split(/[\n&;|()]/)
    .flatMap((line) => {
      const words = line
        .trim()
        .split(/\s+/)
        .map((word) => word.replace(/^(["'])(.*)\1$/, '$2'))
      const at = words.findIndex((word) => /^(\S*\/)?aira$/.test(word))
      // A drawing of the folder tree names the launcher file.
      return at < 0 || /^[├└│]/.test(words[0]!) || at === words.length - 1 ? [] : [words.slice(at + 1)]
    })
}
