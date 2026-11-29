import '@vscode/codicons/dist/codicon.css'

export function Icon({ name }: { name: string }) {
  return <span className={'app-icon codicon codicon-' + name} aria-hidden="true" />
}
