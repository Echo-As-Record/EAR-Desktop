import React from 'react'
import { project } from './markdown.mjs'

// No anchors, image controls, event handlers or attributes supplied by the source.
const tags = {
  paragraph: 'p',
  strong: 'strong',
  emphasis: 'em',
  blockquote: 'blockquote',
  bullet_list: 'ul',
  item: 'li',
}

function render(node, key) {
  const children = node.children?.map(render)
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
    case 'heading':
      return React.createElement('h' + node.level, { key }, children)
    case 'ordered_list':
      return (
        <ol key={key} start={node.start}>
          {children}
        </ol>
      )
    case 'thematic_break':
      return <hr key={key} />
    case 'hard_break':
    case 'soft_break':
      return <br key={key} />
    case 'link':
      return (
        <span key={key} title="离线预览不打开外部链接">
          {children}
        </span>
      )
    default:
      if (!Object.hasOwn(tags, node.type)) throw new Error('Unsupported node')
      return React.createElement(tags[node.type], { key }, children)
  }
}

export function Markdown({ source }) {
  let body
  try {
    body = project(source).children.map(render)
  } catch {
    body = (
      <>
        <small role="alert">无法解析 Markdown 或内容超过预览限制，以下显示完整原文。</small>
        <pre>{source}</pre>
      </>
    )
  }
  return <div className="ear-markdown">{body}</div>
}
