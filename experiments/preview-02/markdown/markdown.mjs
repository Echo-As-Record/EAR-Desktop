import { fromMarkdown } from '../.cache/markdown-parser.mjs'

// Only a candidate for the D3 semantic tree. The preview never navigates.
export function eligibleTarget(value) {
  if (typeof value !== 'string' || /[\s\p{Cc}\\]/u.test(value)) return false
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!authority || /[@%]/.test(authority) || authority.endsWith(':')) return false
  try {
    const parsed = new URL(value)
    if (parsed.protocol !== 'https:' || !parsed.hostname || parsed.username || parsed.password)
      return false
    if (parsed.hostname.startsWith('[')) return true // URL validated the IPv6 literal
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

// mdast ordinarily removes hard breaks from image labels. D3 uses one space.
function labelText(node) {
  if (node.type === 'break') return ' '
  if (node.alt !== undefined) return node.alt || '［图片］'
  if (typeof node.value === 'string') return node.value.replace(/\n/g, ' ')
  return node.children.map(labelText).join('')
}

// Hook the parser tokens, not decoded text: &#10; is not a source soft break.
const labels = {
  exit: {
    lineEnding(token) {
      if (this.data.atHardBreak) {
        this.data.atHardBreak = undefined
        return
      }
      const current = this.stack.at(-1)
      if (
        this.data.setextHeadingSlurpLineEnding ||
        !this.config.canContainEols.includes(current.type)
      )
        return
      const soft =
        current.type !== 'fragment' || ['link', 'image'].includes(this.stack.at(-2)?.type)
      this.enter({ type: soft ? 'earSoftBreak' : 'text', value: '\n' }, token)
      this.exit(token)
    },
    label() {
      const fragment = this.stack.at(-1)
      this.resume()
      const parent = this.stack.at(-1)
      this.data.inReference = true
      if (parent.type === 'link') parent.children = fragment.children
      else parent.alt = labelText(fragment)
    },
  },
}

function literal(value) {
  return { type: 'text', value }
}

function merge(nodes) {
  const result = []
  for (const n of nodes) {
    if (n.type === 'text' && !n.value) continue
    const previous = result.at(-1)
    if (previous?.type === 'text' && n.type === 'text') previous.value += n.value
    else result.push(n)
  }
  return result
}

// D3 R1 projection is read-only. A form must retain its original source for saves.
export function project(source) {
  if (typeof source !== 'string' || source.length > 262144) throw new RangeError('Markdown size')
  const input = source.replace(/\r\n?/g, '\n')
  const root = fromMarkdown(input, { mdastExtensions: [labels] })
  const refs = new Map()
  const images = new WeakSet()
  let budget = 20000
  function collect(node, depth = 0) {
    if (depth > 64 || --budget < 0) throw new RangeError('Markdown complexity')
    if (node.type === 'definition' && !refs.has(node.identifier))
      refs.set(node.identifier, node.url)
    if (node.type === 'image' || node.type === 'imageReference') images.add(node)
    for (const child of node.children ?? []) {
      collect(child, depth + 1)
      if (images.has(child)) images.add(node)
    }
  }
  collect(root)

  function projectNode(node, inline = false) {
    function group(type, phrasing, extra = {}) {
      const children = merge(node.children.flatMap((child) => projectNode(child, phrasing)))
      if (!children.length && ['emphasis', 'strong'].includes(type)) return []
      return [{ type, ...extra, children }]
    }
    switch (node.type) {
      case 'root':
        return group('document', false)
      case 'definition':
        return []
      case 'heading':
        return group('heading', true, { level: node.depth })
      case 'paragraph':
      case 'emphasis':
      case 'strong':
        return group(node.type, true)
      case 'blockquote':
        return group('blockquote', false)
      case 'listItem':
        return group('item', false)
      case 'list':
        return node.ordered
          ? group('ordered_list', false, { start: node.start })
          : group('bullet_list', false)
      case 'thematicBreak':
        return [{ type: 'thematic_break' }]
      case 'inlineCode':
        return [{ type: 'code', value: node.value.replace(/\n/g, ' ') }]
      case 'code': {
        // mdast removes the last LF; distinguish a blank line from a truly empty fence.
        const lines = node.position.end.line - node.position.start.line
        const value = node.value || lines >= 2 ? node.value + '\n' : ''
        return [{ type: 'code_block', value }]
      }
      case 'break':
        return [{ type: 'hard_break' }]
      case 'earSoftBreak':
        return [{ type: 'soft_break' }]
      case 'text':
        return [literal(node.value)]
      case 'html':
        return inline
          ? [literal(node.value)]
          : [{ type: 'literal_block', value: node.value.replace(/\n$/, '') }]
      case 'image':
      case 'imageReference':
        return [literal(node.alt || '［图片］')]
      case 'link':
      case 'linkReference': {
        const target = node.type === 'link' ? node.url : refs.get(node.identifier)
        const projected = group('link', true, { target })[0]
        return !images.has(node) && eligibleTarget(target) ? [projected] : projected.children
      }
      default: {
        const a = node.position?.start.offset
        const b = node.position?.end.offset
        if (!Number.isInteger(a) || !Number.isInteger(b) || a < 0 || b <= a || b > input.length)
          throw new Error('Unknown node')
        return [{ type: inline ? 'text' : 'literal_block', value: input.slice(a, b) }]
      }
    }
  }
  return projectNode(root)[0]
}
