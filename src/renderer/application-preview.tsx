import { Icon } from './icon.js'
import { HostedModule } from './applications.js'
import type { CloudModule } from '../shared/modules.js'
import type { PreviewApp } from '../shared/preview-apps.js'

declare const __EAR_PREVIEW_APPS__: PreviewApp['id'][]

export function ApplicationPreview({ app, covered, onBack }: { app: PreviewApp; covered: boolean; onBack: () => void }) {
  const module: CloudModule = { id: app.id, name: app.name, description: app.description,
    category: 'application', enabled: true, frontend: null }
  return <div className="app-page hosted-page">
    {__EAR_PREVIEW_APPS__.includes(app.id) ? <HostedModule item={module} covered={covered} preview onBack={onBack} />
      : <div className="hosted-module">
        <header className="hosted-module-bar">
          <button type="button" aria-label="返回应用工作台" onClick={onBack}><Icon name="arrow-left" /></button>
          <h1>{app.name}</h1>
        </header>
        <div className="hosted-module-target"><p>当前构建缺少「{app.name}」的离线预览资源。</p></div>
      </div>}
  </div>
}
