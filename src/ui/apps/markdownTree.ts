import { fromMarkdown, type CompileContext, type Extension } from 'mdast-util-from-markdown'

type ParserNode = CompileContext['stack'][number]
type Group = 'paragraph' | 'emphasis' | 'strong' | 'blockquote' | 'bullet_list' | 'item'
export type MarkdownNode =
  | { type: 'text' | 'code' | 'code_block' | 'literal_block'; value: string }
  | { type: 'thematic_break' | 'hard_break' | 'soft_break' }
  | { type: Group; children: MarkdownNode[] }
  | { type: 'heading'; level: number; children: MarkdownNode[] }
  | { type: 'ordered_list'; start: number; children: MarkdownNode[] }
  | { type: 'link'; target: string; children: MarkdownNode[] }

// HTTPS candidates exist only in the semantic tree. The renderer never opens them.
export function eligibleTarget(value: string | undefined): value is string {
  if (!value || /[\s\p{Cc}\\]/u.test(value)) return false
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!authority || /[@%]/.test(authority) || authority.endsWith(':')) return false
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password)
      return false
    if (parsed.hostname.startsWith('[')) return true
    return (
      parsed.hostname.length <= 254 &&
      parsed.hostname
        .replace(/\.$/, '')
        .split('.')
        .every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))
    )
  } catch {
    return false
  }
}

function labelText(node: ParserNode): string {
  if (node.type === 'break') return ' '
  if (node.type === 'image' || node.type === 'imageReference') return node.alt || '［图片］'
  if ('value' in node) return node.value.replace(/\n/g, ' ')
  if ('children' in node) return node.children.map(labelText).join('')
  return ''
}

// Only actual line-ending tokens are soft breaks. A decoded &#10; stays in text.
function tokenRules(soft: WeakSet<ParserNode>): Extension {
  return {
    exit: {
      lineEnding(token) {
        if (this.data.atHardBreak) {
          this.data.atHardBreak = undefined
          return
        }
        const current = this.stack.at(-1)
        if (
          !current ||
          this.data.setextHeadingSlurpLineEnding ||
          !this.config.canContainEols.includes(current.type)
        )
          return
        const parent = this.stack.at(-2)
        if (current.type === 'fragment' && parent?.type !== 'link' && parent?.type !== 'image') {
          this.enter({ type: 'text', value: '\n' }, token)
        } else {
          const line = { type: 'break' } as const
          soft.add(line)
          this.enter(line, token)
        }
        this.exit(token)
      },
      label() {
        const fragment = this.stack.at(-1)
        this.resume()
        const parent = this.stack.at(-1)
        this.data.inReference = true
        if (fragment?.type !== 'fragment') throw Error('Invalid label')
        if (parent?.type === 'link') parent.children = fragment.children
        else if (parent?.type === 'image') parent.alt = labelText(fragment)
        else throw Error('Invalid reference')
      },
    },
  }
}

// Reading is one-way. Editing/saving uses the caller's original string, never this tree.
export function project(source: string): { type: 'document'; children: MarkdownNode[] } {
  if (source.length > 262144) throw RangeError('Markdown size')
  const input = source.replace(/\r\n?/g, '\n')
  const soft = new WeakSet<ParserNode>()
  const root = fromMarkdown(input, { mdastExtensions: [tokenRules(soft)] })
  const refs = new Map<string, string>()
  const images = new WeakSet<ParserNode>()
  let budget = 20000
  function collect(node: ParserNode, depth = 0) {
    if (depth > 64 || --budget < 0) throw RangeError('Markdown complexity')
    if (node.type === 'definition' && !refs.has(node.identifier))
      refs.set(node.identifier, node.url)
    if (node.type === 'image' || node.type === 'imageReference') images.add(node)
    if ('children' in node)
      for (const child of node.children) {
        collect(child, depth + 1)
        if (images.has(child)) images.add(node)
      }
  }
  collect(root)
  function children(
    node: Extract<ParserNode, { children: unknown }>,
    inline = false,
  ): MarkdownNode[] {
    const result: MarkdownNode[] = []
    for (const child of node.children)
      for (const part of convert(child, inline)) {
        if (part.type === 'text' && !part.value) continue
        const prev = result.at(-1)
        if (part.type === 'text' && prev?.type === 'text') prev.value += part.value
        else result.push(part)
      }
    return result
  }
  function convert(node: ParserNode, inline: boolean): MarkdownNode[] {
    switch (node.type) {
      case 'definition':
        return []
      case 'heading':
        return [{ type: 'heading', level: node.depth, children: children(node, true) }]
      case 'paragraph':
        return [{ type: node.type, children: children(node, true) }]
      case 'emphasis':
      case 'strong': {
        const body = children(node, true)
        return body.length ? [{ type: node.type, children: body }] : []
      }
      case 'blockquote':
        return [{ type: 'blockquote', children: children(node) }]
      case 'listItem':
        return [{ type: 'item', children: children(node) }]
      case 'list':
        return node.ordered
          ? [{ type: 'ordered_list', start: node.start ?? 1, children: children(node) }]
          : [{ type: 'bullet_list', children: children(node) }]
      case 'thematicBreak':
        return [{ type: 'thematic_break' }]
      case 'inlineCode':
        return [{ type: 'code', value: node.value.replace(/\n/g, ' ') }]
      case 'code': {
        // A blank line in a fenced block is different from an empty fence.
        const lines = node.position ? node.position.end.line - node.position.start.line : 0
        return [{ type: 'code_block', value: node.value || lines >= 2 ? node.value + '\n' : '' }]
      }
      case 'break':
        return [{ type: soft.has(node) ? 'soft_break' : 'hard_break' }]
      case 'text':
        return [{ type: 'text', value: node.value }]
      case 'html':
        return inline
          ? [{ type: 'text', value: node.value }]
          : [{ type: 'literal_block', value: node.value.replace(/\n$/, '') }]
      case 'image':
      case 'imageReference':
        return [{ type: 'text', value: node.alt || '［图片］' }]
      case 'link':
      case 'linkReference': {
        const target = node.type === 'link' ? node.url : refs.get(node.identifier)
        const body = children(node, true)
        return !images.has(node) && eligibleTarget(target)
          ? [{ type: 'link', target, children: body }]
          : body
      }
      default: {
        const start = node.position?.start.offset,
          end = node.position?.end.offset
        if (
          start === undefined ||
          end === undefined ||
          start < 0 ||
          end <= start ||
          end > input.length
        )
          throw Error('Unknown node')
        return [{ type: inline ? 'text' : 'literal_block', value: input.slice(start, end) }]
      }
    }
  }
  return { type: 'document', children: children(root) }
}
