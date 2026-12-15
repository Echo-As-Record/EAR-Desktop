import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, readdirSync, readlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { readAsarJson, hasAsarMember, hasNonEmptyAsarFile } from './package-asar.mjs'

const inspect = path => lstatSync(path, { throwIfNoEntry: false })

export function requireArm64Executable(path, { stat = inspect, run = execFileSync } = {}) {
  const file = stat(path)
  assert.ok(file?.isFile() && file.size > 0 && (file.mode & 0o111), 'Missing or non-executable Mach-O: ' + path)
  const archs = run('/usr/bin/lipo', ['-archs', path], { encoding: 'utf8' }).trim().split(/\s+/)
  assert.ok(archs.includes('arm64'), 'Missing arm64 slice: ' + path)
}

export function validateSymlinksWithinBundle(bundle, { stat = inspect, list = readdirSync, readlink = readlinkSync } = {}) {
  const root = resolve(bundle)
  assert.ok(stat(root)?.isDirectory(), 'Expected a real .app directory: ' + root)

  function checkLink(path) {
    let current = dirname(path)
    let parts = [relative(current, path)]
    let hops = 0
    // Expand links before processing '..' so a link chain cannot hide an escape.
    while (parts.length) {
      const part = parts.shift()
      if (!part || part === '.') continue
      if (part === '..') {
        assert.notEqual(current, root, 'Symlink escapes bundle: ' + path)
        current = dirname(current)
        continue
      }
      const next = join(current, part)
      const entry = stat(next)
      assert.ok(entry, 'Dangling symlink: ' + path)
      if (entry.isSymbolicLink()) {
        assert.ok(++hops <= 40, 'Symlink cycle or excessive chain: ' + path)
        const target = readlink(next)
        assert.ok(target && !isAbsolute(target) && !/^[A-Za-z]:/.test(target), 'Symlink target must be relative: ' + next)
        parts = target.split(sep).concat(parts)
      } else {
        assert.ok(!parts.length || entry.isDirectory(), 'Dangling symlink: ' + path)
        current = next
      }
    }
  }

  function walk(directory) {
    for (const name of list(directory)) {
      const path = join(directory, name)
      const entry = stat(path)
      assert.ok(entry, 'Bundle entry disappeared: ' + path)
      if (entry.isSymbolicLink()) checkLink(path)
      else if (entry.isDirectory()) walk(path)
    }
  }
  walk(root)
}

export function validateMacAppLayout(app, { version, cloud }) {
  validateSymlinksWithinBundle(app)
  const resources = join(app, 'Contents', 'Resources')
  const asar = join(resources, 'app.asar')
  assert.ok(inspect(asar)?.isFile(), 'Missing app.asar: ' + asar)
  const pkg = readAsarJson(asar, 'package.json')
  assert.equal(pkg.version, version, 'Packaged app version differs from manifest')
  assert.equal(pkg.main, 'dist/main/main.js', 'Unexpected packaged app entry point')
  assert.ok(hasNonEmptyAsarFile(asar, pkg.main), 'Missing or empty packaged app entry point in app.asar: ' + pkg.main)
  assert.deepEqual(readAsarJson(asar, 'dist/main/ear-cloud.json'), cloud, 'Packaged cloud config differs from manifest')
  assert.ok(!hasAsarMember(asar, 'dist/main/ear-meeting-probe'), 'Meeting probe must live outside app.asar')
  for (const name of ['default_app.asar', 'app']) {
    assert.equal(inspect(join(resources, name)), undefined, 'Unexpected Contents/Resources/' + name)
  }
  const probe = join(app, 'Contents', 'Helpers', 'ear-meeting-probe')
  assert.ok(inspect(probe)?.isFile(), 'Missing Contents/Helpers/ear-meeting-probe')
  return { resources, probe }
}
