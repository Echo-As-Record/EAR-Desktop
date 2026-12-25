import { describe, expect, it } from 'vitest'
import { checkImport, violations } from '../../scripts/boundaries.mjs'

describe('Desktop 模块边界', () => {
  it.each([
    ['ui/main.tsx', 'node:fs'],
    ['ui/main.tsx', '../shell/main'],
    ['ui/main.tsx', 'electron/renderer'],
    ['ui/main.tsx', 'music-metadata'],
    ['ui/main.tsx', '../../experiments/preview-02/ui/main.jsx'],
    ['shell/main/index.ts', '../../../experiments/preview-02/host/client.mjs'],
    ['infrastructure/http/index.ts', 'ear-desktop-preview-02'],
    ['ui/main.tsx', '../contracts/api.generated'],
    ['ui/apps/AppEditor.tsx', '../../modules/apps'],
    ['modules/apps/index.ts', '../../infrastructure/http'],
    ['modules/apps/index.ts', 'electron'],
    ['modules/apps/index.ts', '../raw-data'],
    ['ui/main.tsx', 'mdast-util-from-markdown'],
    ['contracts/desktop.ts', './api.generated'],
    ['shell/main/desktop.ts', '../../infrastructure/storage/private'],
    ['modules/capture/job.ts', '../transfer/index.js'],
    ['modules/transfer/task.ts', '../identity/private.js'],
    ['modules/raw-data/save.ts', '../../infrastructure/db'],
    ['modules/identity/session.ts', 'electron'],
    ['collectors/mic/index.ts', '../import/index'],
    ['collectors/mic/index.ts', '../../modules/transfer'],
  ])('拒绝 %s → %s', (file, ref) => expect(checkImport(file, ref)).toBe(false))

  it.each([
    ['ui/main.tsx', 'react-dom/client'],
    ['ui/main.tsx', '../contracts/ipc'],
    ['modules/transfer/task.ts', '../identity/index.js'],
    ['shell/main/index.ts', 'electron'],
    ['shell/main/index.ts', '../../infrastructure/storage'],
    ['shell/main/desktop.ts', '../../modules/apps'],
    ['modules/apps/index.ts', '../identity'],
    ['ui/apps/Markdown.tsx', 'mdast-util-from-markdown'],
    ['infrastructure/http/index.ts', '../../contracts/api.generated'],
    ['collectors/mic/index.ts', './recorder'],
  ])('允许 %s → %s', (file, ref) => expect(checkImport(file, ref)).toBe(true))

  it('检查静态导入、转出、类型引用和动态导入', () => {
    const code = `import 'fs'; export * from 'electron'; type T = import('node:fs').Stats; import(name);`
    expect(violations('ui/view.ts', code)).toHaveLength(4)
  })
  it.each([
    'fetch(url)',
    'globalThis.fetch(url)',
    "window['fetch'](url)",
    'new WebSocket(url)',
    'navigator.sendBeacon(url)',
    'const {fetch: request}=globalThis',
  ])('不能在业务模块直接使用网络：%s', (code) => {
    expect(violations('modules/capture/job.ts', code)).not.toHaveLength(0)
    expect(violations('infrastructure/http/transport.ts', code)).toEqual([])
  })
})
