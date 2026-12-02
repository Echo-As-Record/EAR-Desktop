import { existsSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import { previewApps } from './src/shared/preview-apps.js'

const upstream = resolve(process.env.EAR_PREVIEW_SOURCE_DIR ?? resolve(import.meta.dirname, '../Echo-As-Record'))
const api = join(upstream, 'services/api/src/ear_api')
const preview = join(import.meta.dirname, 'scripts/application-preview')
const shared = [
  join(preview, 'preview.js'),
  ...['workspace.js', 'web-reader.js', 'module-ui.js', 'results.css'].map(file => join(api, 'static', file)),
]
const template = join(preview, 'index.html')
const available = shared.every(existsSync) && existsSync(template)
  ? previewApps.filter(app => app.assets.every(file => existsSync(join(api, 'installed_modules', app.id, file))))
  : []

const applicationPreview: Plugin = {
  name: 'ear-application-preview',
  apply: 'build',
  generateBundle() {
    if (!available.length) return
    const emit = (name: string, source: string | Uint8Array) =>
      this.emitFile({type: 'asset', fileName: 'application-preview/' + name, source})
    for (const path of shared) emit(basename(path), readFileSync(path))
    const html = readFileSync(template, 'utf8')
    for (const app of available) {
      for (const file of app.assets) emit(file, readFileSync(join(api, 'installed_modules', app.id, file)))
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
  define: { __EAR_PREVIEW_APPS__: JSON.stringify(available.map(app => app.id)) },
  build: { outDir: '../../dist/renderer', emptyOutDir: true },
})
