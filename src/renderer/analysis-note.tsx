import Markdown from 'react-markdown'

export function AnalysisNote({ text }: { text: string }) {
  return <div className="analysis-markdown">
    <Markdown
      skipHtml
      disallowedElements={['a', 'img']}
      unwrapDisallowed
      components={{
        h1: ({ children }) => <h3>{children}</h3>,
        h2: ({ children }) => <h4>{children}</h4>,
        h3: ({ children }) => <h5>{children}</h5>,
        h4: ({ children }) => <h6>{children}</h6>,
      }}
    >
      {text}
    </Markdown>
  </div>
}
