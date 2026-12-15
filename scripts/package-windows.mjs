import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, copyFileSync, cpSync, createReadStream, fstatSync, lstatSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync,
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
export const STABLE_FEED_URL = 'https://github.com/Echo-As-Record/EAR-Desktop/releases/latest/download'
export const DEV_FEED_URL = 'https://github.com/Echo-As-Record/EAR-Desktop/releases/download/dev-latest'
export const releaseVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-dev\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?)?$/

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
    if (flag === '--build-version') {
      const value = args[++i]
      if (!value || !releaseVersionPattern.test(value)) throw new Error('--build-version needs a valid release version.')
      if (options.buildVersion !== undefined) throw new Error('--build-version may only be specified once.')
      options.buildVersion = value
    } else if (flag === '--ffmpeg') {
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
  if (options.official && options.buildVersion?.includes('-dev.')) {
    throw new Error('--official cannot be combined with a dev build version.')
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

export function buildWindowsConfig(baseConfig, sources, electronDist, buildVersion) {
  const isDev = typeof buildVersion === 'string' && buildVersion.includes('-dev.')
  const channel = isDev ? 'dev' : 'latest'
  const feedUrl = isDev ? DEV_FEED_URL : STABLE_FEED_URL
  const extraResources = Object.keys(componentExecutables).filter(name => sources[name])
    .map(name => ({ from: sources[name], to: name, filter: ['**/*'] }))
  return {
    ...(electronDist && !baseConfig.electronDist ? { electronDist } : {}),
    ...baseConfig,
    ...(buildVersion ? { extraMetadata: { ...baseConfig.extraMetadata, version: buildVersion } } : {}),
    publish: [{ provider: 'generic', url: feedUrl, channel, useMultipleRangeRequest: false }],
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

async function hashFile(path, algorithm, encoding) {
  const hash = createHash(algorithm)
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest(encoding)
}

export const sha256File = path => hashFile(path, 'sha256', 'hex')
export const sha512Base64File = path => hashFile(path, 'sha512', 'base64')

export function validateUpdateMetadataYaml(yamlText, { version, installer, size, sha512 }) {
  assert.ok(typeof version === 'string' && releaseVersionPattern.test(version), 'Invalid update version')
  assert.equal(installer, installerFilename(version), 'Invalid update installer filename')
  assert.ok(Number.isSafeInteger(size) && size > 0, 'Invalid update installer size')
  assert.match(sha512, /^[A-Za-z0-9+/]{86}==$/, 'Invalid update SHA-512')
  assert.ok(yamlText.length <= 16 * 1024, 'Update metadata is too large')

  const lines = yamlText.replace(/\r\n/g, '\n').split('\n')
  if (lines.at(-1) === '') lines.pop()
  const fields = new Map()
  for (let i = 0; i < lines.length; i++) {
    const match = /^(version|files|path|sha512|releaseDate):(?: (.+))?$/.exec(lines[i])
    assert.ok(match && !fields.has(match[1]), 'Unexpected or duplicate update metadata field')
    const [, key, value] = match
    fields.set(key, value)
    if (key === 'files') {
      assert.equal(value, undefined, 'Expected a block-style update files list')
      assert.deepEqual(lines.slice(i + 1, i + 4), [
        `  - url: ${installer}`,
        `    sha512: ${sha512}`,
        `    size: ${size}`,
      ], 'Expected exactly one matching update file record')
      i += 3
    }
  }
  assert.equal(fields.size, 5, 'Missing update metadata fields')
  assert.equal(fields.get('version'), version, 'Update metadata version differs')
  assert.equal(fields.get('path'), installer, 'Update metadata installer path differs')
  assert.equal(fields.get('sha512'), sha512, 'Update metadata SHA-512 differs')
  const date = /^(["']?)(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\1$/.exec(fields.get('releaseDate') ?? '')
  const timestamp = date ? Date.parse(date[2]) : NaN
  assert.ok(Number.isFinite(timestamp) && new Date(timestamp).toISOString() === date[2], 'Invalid update releaseDate')
}

export function validateAppUpdateConfigYaml(yamlText, { channel }) {
  assert.ok(channel === 'dev' || channel === 'latest', 'Invalid update channel')
  assert.ok(yamlText.length <= 4 * 1024, 'app-update.yml is too large')
  const expectedUrl = channel === 'dev' ? DEV_FEED_URL : STABLE_FEED_URL
  const lines = yamlText.replace(/\r\n/g, '\n').split('\n').filter(Boolean)
  const fields = new Map()
  for (const line of lines) {
    const match = /^([A-Za-z][A-Za-z0-9]*): (.+)$/.exec(line)
    assert.ok(match && !fields.has(match[1]), 'Unexpected or duplicate app-update.yml field: ' + line)
    fields.set(match[1], match[2])
  }
  assert.equal(fields.get('provider'), 'generic', 'Unexpected app-update.yml provider')
  assert.equal(fields.get('url'), expectedUrl, 'Unexpected app-update.yml feed URL')
  assert.equal(fields.get('channel'), channel, 'Unexpected app-update.yml channel')
  assert.equal(fields.get('useMultipleRangeRequest'), 'false', 'Expected app-update.yml useMultipleRangeRequest: false')
  assert.match(fields.get('updaterCacheDirName') ?? '', /^[a-z0-9._-]+-updater$/i, 'Invalid app-update.yml cache directory')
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
  const effectiveVersion = options.buildVersion ?? version
  assert.ok(typeof effectiveVersion === 'string' && releaseVersionPattern.test(effectiveVersion), 'Invalid Windows release version')
  const isDev = effectiveVersion.includes('-dev.')
  assert.ok(!options.official || !isDev, 'Official packaging requires a stable version')
  const channel = isDev ? 'dev' : 'latest'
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
    }, sources, electronDist, effectiveVersion)
    const tempConfigPath = join(tempDir, 'electron-builder.json')
    writeFileSync(tempConfigPath, JSON.stringify(config))
    const builderEnv = (process.env.CSC_LINK || process.env.WIN_CSC_LINK || process.env.CSC_NAME || process.env.WIN_CSC_NAME)
      ? process.env
      : { ...process.env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
    run(process.execPath, [join(root, 'node_modules', 'electron-builder', 'cli.js'), '--projectDir', root,
      '--config', tempConfigPath, '--win', 'nsis', '--x64', '--publish', 'never'], builderEnv)

    const installer = installerFilename(effectiveVersion)
    const stagedInstaller = join(stageOut, installer)
    if (!isNonEmptyFile(stagedInstaller)) throw new Error('Installer is missing or empty: ' + installer)
    const resources = join(stageOut, 'win-unpacked', 'resources')
    const asarPath = join(resources, 'app.asar')
    assert.equal(readAsarJson(asarPath, 'package.json').version, effectiveVersion, 'Packaged app version differs')
    const appUpdateYml = join(resources, 'app-update.yml')
    assert.ok(isNonEmptyFile(appUpdateYml), 'Missing packaged app-update.yml')
    validateAppUpdateConfigYaml(readFileSync(appUpdateYml, 'utf8'), { channel })
    assert.deepEqual(readAsarJson(asarPath, 'dist/main/ear-cloud.json'),
      cloud, 'Packaged cloud config differs from baked cloud config')
    const blockmap = installer + '.blockmap'
    const updateMetadata = channel + '.yml'
    const blockmapPath = join(stageOut, blockmap)
    const ymlPath = join(stageOut, updateMetadata)
    assert.ok(isNonEmptyFile(blockmapPath), 'Missing or empty installer blockmap')
    assert.ok(isNonEmptyFile(ymlPath), 'Missing or empty update metadata')
    const sha256 = await sha256File(stagedInstaller)
    const sha512 = await sha512Base64File(stagedInstaller)
    const blockmapSha256 = await sha256File(blockmapPath)
    validateUpdateMetadataYaml(readFileSync(ymlPath, 'utf8'), {
      version: effectiveVersion, installer, size: statSync(stagedInstaller).size, sha512,
    })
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
    const manifest = {
      version: effectiveVersion, platform: 'win32', arch: 'x64', installer, sha256,
      channel, updateMetadata, blockmap, cloud, components, commits,
      hashes: { installerSha256: sha256, installerSha512: sha512, blockmapSha256, ffmpegSha256 },
    }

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
