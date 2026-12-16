import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import {
  componentExecutables, ffmpegNoticePattern, installerFilename, isNonEmptyFile, readAsarJson, readJson,
  releaseVersionPattern, sha256File, sha512Base64File, validateAppUpdateConfigYaml, validateBakedCloudConfig,
  validateUpdateMetadataYaml, windowsOutputDir,
} from './package-windows.mjs'

export function uuidV5(name, namespace) {
  assert.match(namespace, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i, 'Invalid UUID namespace')
  const bytes = createHash('sha1')
    .update(Buffer.from(namespace.replaceAll('-', ''), 'hex'))
    .update(name, 'utf8')
    .digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x50
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = bytes.toString('hex', 0, 16)
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

export function parseVerifyArgs(args, connectionOrigin) {
  const expected = {}
  const flags = new Map([
    ['--expect-version', ['version']],
    ['--expect-api-url', ['origin']], ['--expect-unconfigured', ['origin', null]],
    ['--expect-ingest-url', ['ingestOrigin']], ['--expect-no-ingest-url', ['ingestOrigin', null]],
    ...Object.keys(componentExecutables).flatMap(name => [
      ['--expect-' + name, [name, true]], ['--expect-no-' + name, [name, false]],
    ]), ['--test-install', ['testInstall', true]],
  ])
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    assert.ok(flags.has(flag), 'Unknown verification flag: ' + flag)
    const [key, value] = flags.get(flag)
    assert.ok(!Object.hasOwn(expected, key), 'Repeated or conflicting expectation: ' + flag)
    if (key === 'version') {
      const version = args[++i]?.trim()
      assert.ok(version && releaseVersionPattern.test(version), flag + ' needs a valid release version.')
      expected.version = version
      continue
    }
    expected[key] = value === undefined ? connectionOrigin(args[++i]?.trim()) : value
    assert.ok(value !== undefined || expected[key], flag + ' needs an HTTPS origin.')
  }
  return expected
}

async function verifyLayout(directory, manifest, connectionOrigin) {
  const resources = join(directory, 'resources')
  const asar = join(resources, 'app.asar')
  assert.ok(isNonEmptyFile(asar), 'Missing app.asar in ' + directory)
  assert.equal(readAsarJson(asar, 'package.json').version, manifest.version, 'Packaged app version differs from manifest')
  const appUpdateYml = join(resources, 'app-update.yml')
  assert.ok(isNonEmptyFile(appUpdateYml), 'Missing app-update.yml in ' + resources)
  validateAppUpdateConfigYaml(readFileSync(appUpdateYml, 'utf8'), { channel: manifest.channel })
  assert.equal(lstatSync(join(resources, 'default_app.asar'), { throwIfNoEntry: false }), undefined,
    'Unexpected default_app.asar in ' + resources)
  const cloud = readAsarJson(asar, 'dist/main/ear-cloud.json')
  assert.deepEqual(validateBakedCloudConfig(cloud, { connectionOrigin }), manifest.cloud, 'Packaged cloud config differs from manifest')
  for (const [name, file] of Object.entries(componentExecutables)) {
    const componentDir = join(resources, name)
    const stat = lstatSync(componentDir, { throwIfNoEntry: false })
    if (!manifest.components[name]) {
      assert.equal(stat, undefined, 'Unexpected packaged helper directory: ' + componentDir)
      continue
    }
    assert.ok(stat?.isDirectory(), 'Missing packaged helper directory: ' + componentDir)
    const executable = join(componentDir, file)
    assert.ok(isNonEmptyFile(executable), 'Missing or empty packaged helper: ' + executable)
    if (name === 'ffmpeg') {
      assert.ok(readdirSync(componentDir, { withFileTypes: true })
        .some(entry => entry.isFile() && ffmpegNoticePattern.test(entry.name)), 'Missing bundled FFmpeg LICENSE/COPYING/NOTICE file')
      assert.equal(await sha256File(executable), manifest.hashes?.ffmpegSha256, 'Bundled FFmpeg checksum differs from manifest')
    } else {
      const internal = join(componentDir, '_internal')
      assert.ok(lstatSync(internal, { throwIfNoEntry: false })?.isDirectory(), 'Missing helper _internal directory: ' + internal)
    }
  }
  return resources
}

async function verifyMcp(executable) {
  const env = Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]))
  env.EAR_API_URL = 'https://ear.example.org'
  const child = spawn(executable, [], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
  const closed = new Promise(done => child.once('close', done))
  const maxLineBytes = 1024 * 1024
  const buffer = Buffer.alloc(maxLineBytes)
  let timer
  try {
    await new Promise((done, fail) => {
      timer = setTimeout(() => fail(new Error('MCP did not complete initialize and tools/list within 30s')), 30_000)
      const send = (method, params = {}, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      let expectedId = 1
      let length = 0
      child.once('error', fail)
      child.stdin.on('error', fail)
      child.stdout.on('error', fail)
      child.once('close', code => fail(new Error('MCP exited before completing tools/list: ' + code)))
      child.stdout.on('data', chunk => {
        if (expectedId === null) return
        try {
          for (let start = 0; start < chunk.length;) {
            const newline = chunk.indexOf(0x0a, start)
            const end = newline === -1 ? chunk.length : newline
            assert.ok(length + end - start <= maxLineBytes, 'MCP response exceeds 1 MiB')
            length += chunk.copy(buffer, length, start, end)
            if (newline === -1) break
            const response = JSON.parse(buffer.toString('utf8', 0, length))
            length = 0
            start = newline + 1
            if (response.id !== expectedId) continue
            assert.equal(response.jsonrpc, '2.0')
            assert.ok(!response.error && response.result, 'MCP rejected request ' + expectedId)
            if (expectedId === 1) {
              assert.equal(typeof response.result.protocolVersion, 'string')
              expectedId = 2
              send('notifications/initialized')
              send('tools/list', {}, 2)
            } else {
              assert.ok(response.result.tools?.some(tool => tool.name === 'find_evidence'), 'MCP does not expose find_evidence')
              expectedId = null
              done()
              return
            }
          }
        } catch (error) {
          expectedId = null
          fail(error)
        }
      })
      child.once('spawn', () => send('initialize', {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'ear-desktop-package-verifier', version: '1' },
      }, 1))
    })
  } finally {
    clearTimeout(timer)
    child.stdin.end()
    const stop = setTimeout(() => child.kill(), 1_000)
    const shutdown = new AbortController()
    try {
      await Promise.race([closed, delay(5_000, undefined, { signal: shutdown.signal })])
    } finally {
      shutdown.abort()
      clearTimeout(stop)
      child.stdout.destroy()
      child.stdin.destroy()
      child.unref()
    }
  }
}

function verifyFfmpeg(executable) {
  const tempDir = mkdtempSync(join(tmpdir(), 'ear-ffmpeg-verify-'))
  try {
    const input = join(tempDir, 'silence.wav')
    const output = join(tempDir, 'silence.m4a')
    const wave = Buffer.alloc(44 + 3200 * 2)
    wave.write('RIFF', 0)
    wave.writeUInt32LE(wave.length - 8, 4)
    wave.write('WAVEfmt ', 8)
    wave.writeUInt32LE(16, 16)
    wave.writeUInt16LE(1, 20) // PCM
    wave.writeUInt16LE(1, 22) // mono
    wave.writeUInt32LE(16000, 24)
    wave.writeUInt32LE(32000, 28)
    wave.writeUInt16LE(2, 32)
    wave.writeUInt16LE(16, 34)
    wave.write('data', 36)
    wave.writeUInt32LE(wave.length - 44, 40)
    writeFileSync(input, wave)
    execFileSync(executable, ['-nostdin', '-hide_banner', '-loglevel', 'error', '-i', input, '-vn',
      '-c:a', 'aac', '-ac', '1', '-ar', '16000', '-b:a', '32000', '-movflags', '+faststart', output], {
      cwd: tempDir, windowsHide: true, timeout: 30_000, env: { SystemRoot: process.env.SystemRoot, TEMP: tempDir, TMP: tempDir, PATH: '' },
    })
    const m4a = readFileSync(output)
    assert.ok(m4a.length >= 16 && m4a.toString('ascii', 4, 8) === 'ftyp', 'FFmpeg did not produce an M4A ftyp box')
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

async function verifyPackagedHelpers(resources, manifest) {
  if (manifest.components.mcp) await verifyMcp(join(resources, 'mcp', componentExecutables.mcp))
  if (manifest.components.ffmpeg) verifyFfmpeg(join(resources, 'ffmpeg', componentExecutables.ffmpeg))
}

function runNsis(executable, args, cwd) {
  return new Promise((done, fail) => {
    // Quote argv[0] ourselves, leaving /D= or _?= (the final argument) unquoted.
    const child = spawn(executable, args, { argv0: '"' + executable + '"', cwd, stdio: 'ignore', windowsHide: true, windowsVerbatimArguments: true })
    let timeoutError
    let closeTimer
    const timer = setTimeout(() => {
      timeoutError = new Error('NSIS timed out after 120s: ' + executable)
      closeTimer = setTimeout(() => {
        child.unref()
        fail(timeoutError)
      }, 5_000)
      child.kill()
    }, 120_000)
    child.on('error', error => {
      if (timeoutError) return
      clearTimeout(timer)
      fail(error)
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      clearTimeout(closeTimer)
      if (timeoutError) fail(timeoutError)
      else if (code === 0) done()
      else fail(new Error('NSIS failed (' + (signal ?? code) + '): ' + executable))
    })
  })
}

function requireCleanInstallHost() {
  assert.ok(process.env.CI === 'true' || process.env.EAR_ALLOW_INSTALL_TEST === '1',
    '--test-install requires CI=true or EAR_ALLOW_INSTALL_TEST=1.')
  const { appId } = readJson(new URL('../electron-builder.win.json', import.meta.url))
  // electron-builder's default NSIS application GUID. An installer can automatically remove a previous version.
  const guid = uuidV5(appId, '50e065bc-3134-11e6-9bab-38c9862bdaf3')
  const keys = ['Software\\' + guid, 'Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\' + guid]
  const reg = join(process.env.SystemRoot, 'System32', 'reg.exe')
  for (const hive of ['HKCU', 'HKLM']) {
    for (const view of ['32', '64']) {
      for (const key of keys) {
        try {
          execFileSync(reg, ['query', hive + '\\' + key, '/reg:' + view],
            { windowsHide: true, stdio: 'ignore', timeout: 5_000 })
        } catch (error) {
          if (error.status === 1) continue
          throw error
        }
        throw new Error('--test-install requires a clean Windows runner without an existing EAR Desktop installation.')
      }
    }
  }
}

async function verifyInstall(installerPath, manifest, connectionOrigin) {
  requireCleanInstallHost()
  const tempParent = mkdtempSync(join(tmpdir(), 'ear-nsis-verify-'))
  const installerDir = join(tempParent, 'Installer With Spaces')
  const installer = join(installerDir, basename(installerPath))
  const installDir = join(tempParent, 'EAR Desktop Verify')
  const executable = join(installDir, 'EAR Desktop.exe')
  const uninstaller = join(installDir, 'Uninstall EAR Desktop.exe')
  try {
    mkdirSync(installerDir)
    copyFileSync(installerPath, installer)
    try {
      await runNsis(installer, ['/S', '/D=' + installDir], installerDir)
      assert.ok(isNonEmptyFile(executable), 'Silent install did not produce EAR Desktop.exe')
      assert.ok(isNonEmptyFile(uninstaller), 'Silent install did not produce Uninstall EAR Desktop.exe')
      const resources = await verifyLayout(installDir, manifest, connectionOrigin)
      await verifyPackagedHelpers(resources, manifest)
    } finally {
      if (isNonEmptyFile(uninstaller)) {
        await runNsis(uninstaller, ['/S', '_?=' + installDir], tempParent)
        assert.equal(lstatSync(executable, { throwIfNoEntry: false }), undefined, 'Silent uninstall left EAR Desktop.exe behind')
      }
    }
  } finally {
    rmSync(tempParent, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
}

async function verifyWindowsPackage() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('Verify the package on Windows x64 with x64 Node.js.')
  const { connectionOrigin } = await import('../dist/main/ear-api.js')
  const expected = parseVerifyArgs(process.argv.slice(2), connectionOrigin)
  const packageJson = readJson(new URL('../package.json', import.meta.url))
  const version = expected.version ?? packageJson.version
  assert.ok(typeof version === 'string' && releaseVersionPattern.test(version), 'Invalid expected release version')
  const installer = installerFilename(version)
  const installerPath = join(windowsOutputDir, installer)
  assert.ok(isNonEmptyFile(installerPath), 'Missing or empty installer: ' + installer)
  const sha256 = await sha256File(installerPath)
  assert.equal(readFileSync(installerPath + '.sha256', 'utf8'), sha256 + '  ' + installer + '\n', 'Installer checksum file differs')
  const manifest = readJson(join(windowsOutputDir, 'build-manifest.json'))
  assert.deepEqual([manifest.version, manifest.platform, manifest.arch, manifest.installer, manifest.sha256],
    [version, 'win32', 'x64', installer, sha256], 'Installer metadata differs from manifest')
  assert.equal(manifest.hashes?.installerSha256, sha256, 'Installer checksum differs from manifest hashes')
  const channel = version.includes('-dev.') ? 'dev' : 'latest'
  const updateMetadata = channel + '.yml'
  const blockmap = installer + '.blockmap'
  assert.deepEqual([manifest.channel, manifest.updateMetadata, manifest.blockmap],
    [channel, updateMetadata, blockmap], 'Unexpected update metadata filenames or channel')
  const blockmapPath = join(windowsOutputDir, blockmap)
  const ymlPath = join(windowsOutputDir, updateMetadata)
  assert.ok(isNonEmptyFile(blockmapPath), 'Missing or empty installer blockmap')
  assert.ok(isNonEmptyFile(ymlPath), 'Missing or empty update metadata')
  assert.equal(await sha256File(blockmapPath), manifest.hashes.blockmapSha256, 'Blockmap checksum differs from manifest')
  const sha512 = await sha512Base64File(installerPath)
  assert.equal(sha512, manifest.hashes.installerSha512, 'Installer SHA-512 differs from manifest')
  validateUpdateMetadataYaml(readFileSync(ymlPath, 'utf8'), {
    version, installer, size: statSync(installerPath).size, sha512,
  })
  for (const field of ['desktop', 'earBackend', 'earlink']) {
    const commit = manifest.commits?.[field]
    assert.ok(commit === null || (typeof commit === 'string' && commit.trim() === commit && commit), 'Invalid manifest commit: ' + field)
  }
  for (const key of ['origin', 'ingestOrigin']) {
    if (Object.hasOwn(expected, key)) assert.equal(manifest.cloud?.[key], expected[key], 'Unexpected cloud ' + key)
  }
  for (const name of Object.keys(componentExecutables)) {
    assert.equal(typeof manifest.components?.[name], 'boolean', 'Invalid manifest component flag: ' + name)
    if (Object.hasOwn(expected, name)) assert.equal(manifest.components[name], expected[name], 'Unexpected component state: ' + name)
  }
  const unpacked = join(windowsOutputDir, 'win-unpacked')
  assert.ok(isNonEmptyFile(join(unpacked, 'EAR Desktop.exe')), 'Missing unpacked EAR Desktop.exe')
  const resources = await verifyLayout(unpacked, manifest, connectionOrigin)
  await verifyPackagedHelpers(resources, manifest)
  if (expected.testInstall) await verifyInstall(installerPath, manifest, connectionOrigin)
  console.log('Verified ' + installer + (expected.testInstall ? ' (including silent install and uninstall)' : ''))
}

if (resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  await verifyWindowsPackage()
}
