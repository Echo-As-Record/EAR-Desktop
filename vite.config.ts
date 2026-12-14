import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { previewApps } from './src/shared/preview-apps.js'

const upstream = resolve(process.env.EAR_PREVIEW_SOURCE_DIR ?? resolve(import.meta.dirname, '../Echo-As-Record'))
const current = join(upstream, 'modules/core/api/src/ear_api')
const api = existsSync(join(current, 'static/workspace.js')) ? current : join(upstream, 'services/api/src/ear_api')
const assets = (id: string) => {
  const directory = join(upstream, 'modules/applications', id, 'web')
  return existsSync(directory) ? directory : join(api, 'installed_modules', id)
}
const preview = join(import.meta.dirname, 'scripts/application-preview')
const shared = [
  join(preview, 'preview.js'),
  ...['workspace.js', 'web-reader.js', 'module-ui.js', 'results.css'].map(file => join(api, 'static', file)),
]
const template = join(preview, 'index.html')
const available = shared.every(existsSync) && existsSync(template)
  ? previewApps.filter(app => app.assets.every(file => existsSync(join(assets(app.id), file))))
  : []

const applicationPreview: Plugin = {
  name: 'ear-application-preview',
  apply: 'build',
  generateBundle() {
    const emit = (name: string, source: string | Uint8Array) =>
      this.emitFile({type: 'asset', fileName: 'application-preview/' + name, source})
    for (const path of available.length ? shared : [shared[0]]) emit(basename(path), readFileSync(path))
    const html = readFileSync(template, 'utf8')
    const fallback = previewApps.filter(app => !available.includes(app))
    if (fallback.length) {
      for (const file of ['local.js', 'local.css']) emit(file, readFileSync(join(preview, file)))
      for (const app of fallback) emit(app.view + '.html', html
        .replace(/  <!-- upstream:start -->[\s\S]*?<!-- upstream:end -->/, '  <link rel="stylesheet" href="./local.css">')
        .replace('<!-- application assets -->', '<script src="./local.js" defer></script>'))
    }
    for (const app of available) {
      for (const file of app.assets) emit(file, readFileSync(join(assets(app.id), file)))
      const tags = app.assets.map(file => file.endsWith('.css')
        ? `<link rel="stylesheet" href="./${file}">`
        : `<script src="./${file}" defer></script>`)
      emit(app.view + '.html', html.replace('<!-- application assets -->', tags.join('\n')))
    }
  },
}

export default defineConfig({
  root: 'src/renderer',
  base: './',
  plugins: [applicationPreview],
  define: { __EAR_PREVIEW_APPS__: JSON.stringify(previewApps.map(app => app.id)) },
  build: { outDir: '../../dist/renderer', emptyOutDir: true },
})
