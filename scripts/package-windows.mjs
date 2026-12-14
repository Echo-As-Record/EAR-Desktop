import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, copyFileSync, cpSync, createReadStream, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(import.meta.dirname, '..')
export const windowsOutputDir = join(root, 'release', 'windows')
export const componentExecutables = Object.freeze({ earlink: 'earlink-desktop.exe', mcp: 'ear-mcp.exe', ffmpeg: 'ffmpeg.exe' })
export const installerFilename = version => 'EAR-Desktop-Setup-' + version + '-x64.exe'
export const readJson = path => JSON.parse(readFileSync(path, 'utf8'))
export const ffmpegNoticePattern = /^(?:LICENSE|COPYING|NOTICE)(?:[._-][A-Za-z0-9._-]+)?$/i

export function readAsarJson(asarPath, relativePosixPath) {
  const segments = relativePosixPath.split('/')
  assert.ok(segments.every(part => part && part !== '.' && part !== '..' && !part.includes('\\')), 'Expected a relative POSIX ASAR path')
  const fd = openSync(asarPath, 'r')
  try {
    const size = fstatSync(fd).size
    const read = (length, offset) => {
      assert.ok(Number.isSafeInteger(length) && Number.isSafeInteger(offset) && length >= 0 && offset >= 0
        && length <= size - offset, 'Invalid ASAR bounds')
      const buffer = Buffer.alloc(length)
      assert.equal(readSync(fd, buffer, 0, length, offset), length, 'Truncated ASAR')
      return buffer
    }
    const pickle = read(16, 0)
    const [sizePayload, headerSize, headerPayload, jsonLength] = [0, 4, 8, 12].map(i => pickle.readUInt32LE(i))
    const fileBase = 8 + headerSize
    assert.ok(sizePayload === 4 && headerPayload === headerSize - 4 && jsonLength <= headerPayload - 4
      && jsonLength > 0 && jsonLength <= 16 * 1024 * 1024 && fileBase <= size, 'Invalid ASAR Pickle header')
    let node = JSON.parse(read(jsonLength, 16).toString('utf8'))
    for (const part of segments) {
      assert.ok(node?.files && Object.hasOwn(node.files, part), 'Missing ASAR member: ' + relativePosixPath)
      node = node.files[part]
    }
    assert.ok(node && !node.unpacked && typeof node.offset === 'string' && /^[0-9]+$/.test(node.offset),
      'Expected an embedded ASAR file: ' + relativePosixPath)
    assert.ok(Number.isSafeInteger(node.size) && node.size >= 2 && node.size <= 64 * 1024,
      'Invalid ASAR JSON member size: ' + relativePosixPath)
    return JSON.parse(read(node.size, fileBase + Number(node.offset)).toString('utf8'))
  } finally {
    closeSync(fd)
  }
}

export function parsePackageArgs(args) {
  const options = { skipBuild: false, official: false, requireEarlink: false, requireMcp: false, requireFfmpeg: false, requireApiUrl: false }
  const flags = {
    '--skip-build': 'skipBuild', '--official': 'official', '--require-earlink': 'requireEarlink',
    '--require-mcp': 'requireMcp', '--require-ffmpeg': 'requireFfmpeg', '--require-api-url': 'requireApiUrl',
  }
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--ffmpeg') {
      const value = args[++i]
      if (!value?.trim() || value.startsWith('--')) throw new Error('--ffmpeg needs a path.')
      if (options.ffmpeg !== undefined) throw new Error('--ffmpeg may only be specified once.')
      options.ffmpeg = value
    } else if (Object.hasOwn(flags, flag)) {
      options[flags[flag]] = true
    } else {
      throw new Error('Unknown packaging flag: ' + flag)
    }
  }
  if (options.official) options.requireEarlink = options.requireMcp = options.requireApiUrl = true
  if (options.skipBuild && options.requireApiUrl) throw new Error('--skip-build cannot be used with --official or --require-api-url.')
  return options
}

export function isNonEmptyFile(path, inspect = lstatSync) {
  const stat = inspect(path, { throwIfNoEntry: false })
  return stat?.isFile() === true && stat.size > 0
}

export function resolveOptionalPyInstallerDir(directory, executable, required = false) {
  const from = resolve(directory)
  const stat = lstatSync(from, { throwIfNoEntry: false })
  if (!stat) {
    if (required) throw new Error('Required helper directory is missing: ' + from)
    return undefined
  }
  if (!stat.isDirectory() || !isNonEmptyFile(join(from, executable))
      || lstatSync(join(from, '_internal'), { throwIfNoEntry: false })?.isDirectory() !== true) {
    throw new Error('Malformed helper directory: ' + from + ' (expected a non-empty ' + executable + ' and an _internal directory)')
  }
  return from
}

function isWindowsQualifiedPath(value) {
  if (/^[\\/]{2}[.?][\\/]/.test(value)) return false
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\[^\\/?*<>|.\s][^\\/?*<>|]*\\[^\\/?*<>|\s]+(?:\\|$)/.test(value)
}

export function resolveOptionalFfmpeg({ projectDir = root, ffmpeg, env = process.env, required = false,
  inspect = lstatSync, list = readdirSync } = {}) {
  const envFfmpeg = env.EAR_DESKTOP_BUNDLE_FFMPEG_PATH?.trim() || undefined
  const explicit = ffmpeg ?? envFfmpeg
  const source = explicit ?? join(projectDir, 'release', 'ffmpeg', 'win32-x64', 'ffmpeg.exe')
  // Match the runtime path rules without depending on dist.
  if (explicit !== undefined && (!isWindowsQualifiedPath(source) || win32.basename(source).toLowerCase() !== 'ffmpeg.exe')) {
    throw new Error('Explicit FFmpeg must be a Windows qualified path to ffmpeg.exe.')
  }
  if (explicit === undefined && !inspect(source, { throwIfNoEntry: false })) {
    if (required) throw new Error('Required FFmpeg is missing: ' + source)
    return undefined
  }
  if (!isNonEmptyFile(source, inspect)) throw new Error('Expected a non-empty regular FFmpeg file: ' + source)
  const path = explicit === undefined ? { dirname, join } : win32
  const parent = path.dirname(source)
  const notices = list(parent, { withFileTypes: true })
    .filter(entry => entry.isFile() && ffmpegNoticePattern.test(entry.name))
    .map(entry => entry.name).sort().map(name => path.join(parent, name))
  if (notices.length === 0) throw new Error('Bundled FFmpeg requires at least one sibling LICENSE/COPYING/NOTICE file.')
  return { source, notices }
}

export function buildWindowsConfig(baseConfig, sources, electronDist) {
  const extraResources = Object.keys(componentExecutables).filter(name => sources[name])
    .map(name => ({ from: sources[name], to: name, filter: ['**/*'] }))
  return {
    ...(electronDist && !baseConfig.electronDist ? { electronDist } : {}),
    ...baseConfig,
    extraResources,
  }
}

export function stageInstalledElectronDist(projectDir, tempDir) {
  const electronPkgPath = join(projectDir, 'node_modules', 'electron', 'package.json')
  const installedDist = join(projectDir, 'node_modules', 'electron', 'dist')
  const executable = join(installedDist, 'electron.exe')
  const versionFile = join(installedDist, 'version')
  if (!isNonEmptyFile(electronPkgPath) || !isNonEmptyFile(executable) || !isNonEmptyFile(versionFile)) {
    throw new Error('Expected an installed Windows Electron distribution in node_modules/electron/dist.')
  }
  const expectedVersion = readJson(electronPkgPath).version
  const distVersion = readFileSync(versionFile, 'utf8').trim().replace(/^v/, '')
  if (!expectedVersion || distVersion !== expectedVersion) {
    throw new Error('Installed Electron binary version (' + distVersion + ') does not match package version (' + expectedVersion + ').')
  }
  const staged = join(tempDir, 'electron-dist')
  cpSync(installedDist, staged, { recursive: true })
  rmSync(join(staged, 'resources', 'default_app.asar'), { force: true })
  rmSync(join(staged, 'version'), { force: true })
  return staged
}

export function validateBakedCloudConfig(config, { connectionOrigin, requireApiUrl = false, env = process.env }) {
  const { origin, ingestOrigin } = config ?? {}
  for (const [key, value] of Object.entries({ origin, ingestOrigin })) {
    if (value !== null && (typeof value !== 'string' || connectionOrigin(value) !== value)) {
      throw new Error('ear-cloud.json ' + key + ' must be null or a canonical HTTPS origin.')
    }
  }
  if (requireApiUrl) {
    const api = env.EAR_DESKTOP_API_URL?.trim()
    const ingest = env.EAR_DESKTOP_INGEST_URL?.trim()
    const apiOrigin = api ? connectionOrigin(api) : null
    const uploadOrigin = ingest ? connectionOrigin(ingest) : null
    if (!apiOrigin) throw new Error('EAR_DESKTOP_API_URL must be configured as an HTTPS origin.')
    if (ingest && !uploadOrigin) throw new Error('EAR_DESKTOP_INGEST_URL must be an HTTPS origin when configured.')
    if (origin !== apiOrigin || ingestOrigin !== uploadOrigin) {
      throw new Error('Baked cloud origins do not match EAR_DESKTOP_API_URL / EAR_DESKTOP_INGEST_URL.')
    }
  }
  return { origin, ingestOrigin }
}

export async function sha256File(path) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

function desktopCommit() {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch {
    return null
  }
}

function checkWindowsOutputDir() {
  const releaseDir = dirname(windowsOutputDir)
  mkdirSync(releaseDir, { recursive: true })
  const output = lstatSync(windowsOutputDir, { throwIfNoEntry: false })
  if (realpathSync(releaseDir) !== join(realpathSync(root), 'release') || (output && !output.isDirectory())) {
    throw new Error('release/windows must be inside the project and must not be a junction or symlink.')
  }
  if (!output) return
  for (const name of readdirSync(windowsOutputDir)) {
    if (name !== 'win-unpacked' && name !== 'build-manifest.json' && !/^EAR-Desktop-Setup-.*\.exe.*$/.test(name)
        && !/\.(?:yml|blockmap)$/.test(name) && !name.startsWith('.__icon-nsis')) {
      throw new Error('Refusing to replace release/windows: unrecognized entry ' + name)
    }
  }
}

async function packageWindows() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Package on Windows x64 with x64 Node.js.')
  const options = parsePackageArgs(process.argv.slice(2))
  const { version } = readJson(join(root, 'package.json'))
  const sources = {
    earlink: resolveOptionalPyInstallerDir(join(root, 'release', 'earlink', 'win32-x64', 'earlink-desktop'), componentExecutables.earlink, options.requireEarlink),
    mcp: resolveOptionalPyInstallerDir(join(root, 'release', 'mcp', 'win32-x64', 'ear-mcp'), componentExecutables.mcp, options.requireMcp),
  }
  const ffmpeg = resolveOptionalFfmpeg({ ffmpeg: options.ffmpeg, required: options.requireFfmpeg })
  const tempDir = mkdtempSync(join(tmpdir(), 'ear-desktop-win-pkg-'))
  try {
    if (ffmpeg) {
      sources.ffmpeg = join(tempDir, 'ffmpeg-bundle')
      mkdirSync(sources.ffmpeg)
      copyFileSync(ffmpeg.source, join(sources.ffmpeg, 'ffmpeg.exe'))
      for (const file of ffmpeg.notices) copyFileSync(file, join(sources.ffmpeg, win32.basename(file)))
    }

    const run = (exe, args, env = process.env) => execFileSync(exe, args, { cwd: root, stdio: 'inherit', env })
    if (!options.skipBuild) {
      rmSync(join(root, 'dist'), { recursive: true, force: true })
      const npm = process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
      run(process.execPath, [npm, 'run', 'build'])
    }
    const { connectionOrigin } = await import('../dist/main/ear-api.js')
    const cloud = validateBakedCloudConfig(readJson(join(root, 'dist', 'main', 'ear-cloud.json')), {
      connectionOrigin, requireApiUrl: options.requireApiUrl,
    })
    const baseConfig = readJson(join(root, 'electron-builder.win.json'))
    if (!baseConfig.electronDist && !isNonEmptyFile(join(root, 'node_modules', 'electron', 'dist', 'electron.exe'))) {
      run(process.execPath, [join(root, 'node_modules', 'electron', 'install.js')])
    }
    const electronDist = baseConfig.electronDist ? undefined : stageInstalledElectronDist(root, tempDir)
    const stageOut = join(tempDir, 'out')
    const config = buildWindowsConfig({
      ...baseConfig, directories: { ...baseConfig.directories, output: stageOut },
    }, sources, electronDist)
    const tempConfigPath = join(tempDir, 'electron-builder.json')
    writeFileSync(tempConfigPath, JSON.stringify(config))
    const builderEnv = (process.env.CSC_LINK || process.env.WIN_CSC_LINK || process.env.CSC_NAME || process.env.WIN_CSC_NAME)
      ? process.env
      : { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
    run(process.execPath, [join(root, 'node_modules', 'electron-builder', 'cli.js'), '--projectDir', root,
      '--config', tempConfigPath, '--win', 'nsis', '--x64', '--publish', 'never'], builderEnv)

    const installer = installerFilename(version)
    const stagedInstaller = join(stageOut, installer)
    if (!isNonEmptyFile(stagedInstaller)) throw new Error('Installer is missing or empty: ' + installer)
    assert.deepEqual(readAsarJson(join(stageOut, 'win-unpacked', 'resources', 'app.asar'), 'dist/main/ear-cloud.json'),
      cloud, 'Packaged cloud config differs from baked cloud config')
    const sha256 = await sha256File(stagedInstaller)
    const ffmpegSha256 = ffmpeg ? await sha256File(ffmpeg.source) : null
    const commits = {
      desktop: desktopCommit(), earBackend: process.env.EAR_BACKEND_COMMIT?.trim() || null,
      earlink: process.env.EARLINK_COMMIT?.trim() || null,
    }
    if (options.official) {
      for (const [name, commit] of Object.entries(commits)) {
        if (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit)) {
          throw new Error('Official packaging requires a lowercase 40-hex commit for ' + name + '.')
        }
      }
    }
    const components = Object.fromEntries(Object.keys(componentExecutables).map(name => [name, Boolean(sources[name])]))
    const manifest = { version, platform: 'win32', arch: 'x64', installer, sha256, cloud, components, commits,
      hashes: { installerSha256: sha256, ffmpegSha256 } }

    checkWindowsOutputDir()
    rmSync(windowsOutputDir, { recursive: true, force: true })
    cpSync(stageOut, windowsOutputDir, { recursive: true })
    writeFileSync(join(windowsOutputDir, installer + '.sha256'), sha256 + '  ' + installer + '\n')
    writeFileSync(join(windowsOutputDir, 'build-manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  await packageWindows()
}
