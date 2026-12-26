import { createElement, type ReactNode } from 'react'
import { project, type MarkdownNode } from './markdownTree'
import './markdown.css'

const tags = {
  paragraph: 'p',
  emphasis: 'em',
  strong: 'strong',
  blockquote: 'blockquote',
  bullet_list: 'ul',
  item: 'li',
} as const

// Neither AST properties nor the original markup are spread onto DOM elements.
function render(node: MarkdownNode, key: number): ReactNode {
  switch (node.type) {
    case 'text':
      return node.value
    case 'code':
      return <code key={key}>{node.value}</code>
    case 'code_block':
      return (
        <pre key={key}>
          <code>{node.value}</code>
        </pre>
      )
    case 'literal_block':
      return <pre key={key}>{node.value}</pre>
    case 'thematic_break':
      return <hr key={key} />
    case 'hard_break':
    case 'soft_break':
      return <br key={key} />
    case 'heading':
      return createElement('h' + node.level, { key }, node.children.map(render))
    case 'ordered_list':
      return (
        <ol key={key} start={node.start}>
          {node.children.map(render)}
        </ol>
      )
    case 'link':
      return (
        <span key={key} title="不打开外部链接">
          {node.children.map(render)}
        </span>
      )
    default:
      return createElement(tags[node.type], { key }, node.children.map(render))
  }
}

export function Markdown({ source }: { source: string }) {
  let body: ReactNode
  try {
    body = project(source).children.map(render)
  } catch {
    body = (
      <>
        <small role="alert">无法解析或内容过于复杂，以下显示完整原文。</small>
        <pre>{source}</pre>
      </>
    )
  }
  return <div className="app-markdown">{body}</div>
}
