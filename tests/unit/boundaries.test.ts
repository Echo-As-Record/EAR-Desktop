import { describe, expect, it } from 'vitest'
import { checkImport, violations } from '../../scripts/boundaries.mjs'

describe('Desktop 模块边界', () => {
  it.each([
    ['ui/main.tsx', 'node:fs'],
    ['ui/main.tsx', '../shell/main'],
    ['ui/main.tsx', 'electron/renderer'],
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
    ['collectors/mic/index.ts', './recorder'],
  ])('允许 %s → %s', (file, ref) => expect(checkImport(file, ref)).toBe(true))

  it('检查静态导入、转出、类型引用和动态导入', () => {
    const code = `import 'fs'; export * from 'electron'; type T = import('node:fs').Stats; import(name);`
    expect(violations('ui/view.ts', code)).toHaveLength(4)
  })
})
