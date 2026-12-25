import { builtinModules } from 'node:module'
import console from 'node:console'
import process from 'node:process'
import { readFileSync, readdirSync } from 'node:fs'
import { posix as path } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// Paths are relative to src. Keep this allowlist aligned with ARCHITECTURE.md.
const allowed = {
  ui: ['contracts'],
  contracts: [],
  'shell/main': ['shell/ipc', 'modules', 'infrastructure', 'collectors', 'contracts'],
  'shell/preload': ['contracts'],
  'shell/ipc': ['contracts', 'modules'],
  'modules/identity': ['contracts'],
  'modules/apps': ['contracts', 'modules/identity'],
  'modules/raw-data': ['contracts', 'modules/identity'],
  'modules/capture': ['contracts', 'modules/identity', 'modules/raw-data'],
  'modules/transfer': ['contracts', 'modules/identity', 'modules/raw-data'],
  collectors: ['contracts'],
  infrastructure: ['contracts', 'modules'],
}

const inside = (file, dir) => file.startsWith(`${dir}/`)
const layer = (file) => Object.keys(allowed).find((dir) => inside(file, dir))

export function checkImport(file, specifier) {
  const from = layer(file)
  if (!from) return false
  if (!specifier.startsWith('.')) {
    if (specifier.startsWith('/') || specifier.startsWith('#')) return false
    if (specifier === 'electron' || specifier.startsWith('electron/')) return inside(file, 'shell')
    if (/^react(-dom)?(\/|$)/.test(specifier)) return from === 'ui'
    if (specifier === 'mdast-util-from-markdown') return inside(file, 'ui/apps')
    if (specifier.startsWith('node:') || builtinModules.includes(specifier)) {
      return from === 'infrastructure' || from === 'shell/main'
    }
    return (
      (specifier === 'music-metadata' && inside(file, 'infrastructure/storage')) ||
      specifier === 'zod'
    )
  }

  const target = path.join(path.dirname(file), specifier).replace(/\.[cm]?[jt]sx?$/, '')
  const to = layer(`${target}/`)
  if (!to) return false
  if (/^contracts\/api\.generated(?:\.d)?$/.test(target)) return inside(file, 'infrastructure/http')
  if (
    from === 'shell/main' &&
    to === 'infrastructure' &&
    !/^infrastructure\/[^/]+(?:\/index)?$/.test(target)
  )
    return false
  if (to === from) {
    return to !== 'collectors' || file.split('/')[1] === target.split('/')[1]
  }
  if (inside(target, 'modules') && !/^modules\/[^/]+(?:\/index)?$/.test(target)) return false
  return allowed[from].some((dir) => inside(`${target}/`, dir))
}

export function violations(file, text) {
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest)
  const errors = []
  if (!layer(file)) errors.push(`${file}: 未登记的模块目录`)
  function visit(node) {
    let ref
    if (!inside(file, 'infrastructure/http') && file !== 'shell/main/desktop.ts') {
      const name = ts.isIdentifier(node)
        ? node.text
        : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
          ? node.argumentExpression.text
          : null
      if (
        name &&
        ['fetch', 'XMLHttpRequest', 'EventSource', 'WebSocket', 'sendBeacon'].includes(name)
      )
        errors.push(`${file}: 网络请求须经统一传输层 ${name}`)
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) ref = node.moduleSpecifier
    if (ts.isImportTypeNode(node)) ref = node.argument.literal
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      ref = node.arguments[0]
    }
    if (ref && (!ts.isStringLiteralLike(ref) || !checkImport(file, ref.text))) {
      errors.push(`${file}: 禁止依赖 ${ref.getText(tree)}`)
    }
    ts.forEachChild(node, visit)
  }
  visit(tree)
  return errors
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const entry of readdirSync('src', { recursive: true })) {
    const file = entry.replaceAll('\\', '/')
    if (!/\.[cm]?[jt]sx?$/.test(file)) continue
    for (const message of violations(file, readFileSync(`src/${file}`, 'utf8'))) {
      console.error(message)
      process.exitCode = 1
    }
  }
}
