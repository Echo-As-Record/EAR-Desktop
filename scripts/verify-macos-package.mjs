import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isNonEmptyFile, readJson, releaseVersionPattern, sha256File, validateBakedCloudConfig } from './package-windows.mjs'
import { deriveMacBundleVersion, deriveMacShortVersion, dmgFilename, macAppName, macComponentExecutables, macManifestFilename, macosOutputDir, macZipFilename } from './package-macos.mjs'
import { requireArm64Executable, validateMacAppLayout } from './package-macos-layout.mjs'

export { hasAsarMember, hasNonEmptyAsarFile } from './package-asar.mjs'
export { validateMacAppLayout, validateSymlinksWithinBundle } from './package-macos-layout.mjs'

function httpsOrigin(value) {
  const url = URL.parse(value ?? '')
  return url?.protocol === 'https:' && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash
    ? url.origin : null
}

export function parseVerifyMacArgs(args, connectionOrigin = httpsOrigin) {
  const expected = {}
  const flags = new Map([
    ['--expect-version', ['version']], ['--expect-channel', ['channel']],
    ['--expect-api-url', ['origin']], ['--expect-no-api-url', ['origin', null]],
    ['--expect-ingest-url', ['ingestOrigin']], ['--expect-no-ingest-url', ['ingestOrigin', null]],
    ...Object.keys(macComponentExecutables).flatMap(name => [
      ['--expect-' + name, [name, true]], ['--expect-no-' + name, [name, false]],
    ]), ['--official', ['official', true]],
  ])
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    assert.ok(flags.has(flag), 'Unknown verification flag: ' + flag)
    const [key, fixed] = flags.get(flag)
    assert.ok(!Object.hasOwn(expected, key), 'Repeated or conflicting expectation: ' + flag)
    if (fixed !== undefined) {
      expected[key] = fixed
      continue
    }
    const value = args[++i]?.trim()
    if (key === 'version') assert.ok(value && releaseVersionPattern.test(value), flag + ' needs a valid release version.')
    else if (key === 'channel') assert.ok(value === 'dev' || value === 'latest', flag + ' needs dev or latest.')
    else {
      expected[key] = value ? connectionOrigin(value) : null
      assert.ok(expected[key], flag + ' needs an HTTPS origin.')
      continue
    }
    expected[key] = value
  }
  return expected
}

export function validateMacManifest(manifest, expected = {}) {
  const { version, bundleShortVersion, bundleVersion, channel, dmg, zip, signing, cloud, components, commits, hashes } = manifest
  assert.equal(bundleShortVersion, deriveMacShortVersion(version), 'Invalid manifest bundleShortVersion')
  assert.equal(bundleVersion, deriveMacBundleVersion(version), 'Invalid manifest bundleVersion')
  assert.equal(channel, version.includes('-dev.') ? 'dev' : 'latest', 'Invalid manifest channel')
  assert.equal(manifest.platform, 'darwin')
  assert.equal(manifest.arch, 'arm64')
  assert.equal(dmg, dmgFilename(version))
  assert.equal(zip, macZipFilename(version))
  assert.ok(signing === 'adhoc' || signing === 'developer-id', 'Invalid manifest signing mode')
  for (const key of ['dmgSha256', 'zipSha256']) {
    assert.ok(typeof hashes?.[key] === 'string' && /^[0-9a-f]{64}$/.test(hashes[key]), 'Invalid manifest hash: ' + key)
  }
  assert.equal(manifest.sha256, hashes.dmgSha256, 'Manifest DMG digest differs')
  assert.deepEqual(cloud, validateBakedCloudConfig(cloud, { connectionOrigin: httpsOrigin }))
  assert.ok(components && typeof components === 'object' && !Array.isArray(components), 'Invalid manifest components')
  assert.deepEqual(Object.keys(components).sort(), ['earlink', 'mcp', 'meetingProbe'], 'Unexpected manifest component keys')
  assert.equal(components.meetingProbe, true, 'Manifest must include meetingProbe')
  for (const name of Object.keys(macComponentExecutables)) assert.equal(typeof components[name], 'boolean')
  for (const name of ['desktop', 'earBackend', 'earlink']) {
    assert.ok(commits?.[name] === null || (typeof commits?.[name] === 'string'
      && /^[0-9a-f]{40}$/.test(commits[name])), 'Invalid manifest commit: ' + name)
    if (expected.official) assert.ok(commits[name], 'Official package requires commit: ' + name)
  }
  if (expected.official) {
    assert.equal(channel, 'latest', 'Official package requires a stable version')
    assert.ok(cloud.origin && components.earlink && components.mcp, 'Official package requires an HTTPS API origin, EarLink and MCP')
  }
  const actual = {
    version, channel, origin: cloud.origin, ingestOrigin: cloud.ingestOrigin,
    earlink: components.earlink, mcp: components.mcp,
  }
  for (const [key, value] of Object.entries(expected)) {
    if (key !== 'official') assert.equal(actual[key], value, 'Unexpected manifest ' + key)
  }
}

async function verifyArchive(directory, name, hash) {
  const archive = join(directory, name)
  const checksum = archive + '.sha256'
  assert.ok(isNonEmptyFile(archive) && isNonEmptyFile(checksum), 'Missing or empty archive/checksum: ' + name)
  assert.deepEqual(readFileSync(checksum), Buffer.from(hash + '  ' + name + '\n'), 'Checksum file differs: ' + name)
  assert.equal(await sha256File(archive), hash, 'Archive SHA-256 differs: ' + name)
  return archive
}

function helperEnvironment() {
  // Match the allowlist in src/main/mcp.ts; never pass through developer Python settings or tokens.
  return Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'USERPROFILE', 'HOME']
    .filter(key => process.env[key]).map(key => [key, process.env[key]]))
}

async function smokeMcp(executable) {
  const child = spawn(executable, [], { cwd: dirname(executable), stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...helperEnvironment(), EAR_API_URL: 'https://ear.example.org', EAR_API_TOKEN: 'a'.repeat(43) } })
  const closed = new Promise(resolve => child.once('close', resolve))
  let timer
  try {
    await new Promise((done, fail) => {
      timer = setTimeout(() => fail(new Error('MCP did not complete initialize and tools/list within 30s')), 30_000)
      child.once('error', fail)
      child.stdin.on('error', fail)
      child.stdout.on('error', fail)
      child.once('close', code => fail(new Error('MCP closed before completing tools/list: ' + code)))
      const send = (method, params, id) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params, id }) + '\n')
      let expected = 1
      let pending = ''
      child.stdout.setEncoding('utf8')
      child.stdout.on('data', chunk => {
        if (!expected) return
        try {
          pending += chunk
          assert.ok(Buffer.byteLength(pending) <= 1024 * 1024, 'MCP response exceeds 1 MiB')
          const lines = pending.split('\n')
          pending = lines.pop()
          for (const line of lines) {
            if (!line.trim()) continue
            const message = JSON.parse(line)
            assert.equal(message.jsonrpc, '2.0')
            if (message.id === undefined && typeof message.method === 'string') continue
            assert.equal(message.id, expected)
            assert.ok(!message.error && message.result, 'MCP rejected request ' + expected)
            if (expected === 1) {
              assert.equal(typeof message.result.protocolVersion, 'string')
              assert.ok(message.result.capabilities?.tools, 'MCP did not advertise tools')
              expected = 2
              send('notifications/initialized', {})
              send('tools/list', {}, 2)
            } else {
              assert.ok(message.result.tools?.some(tool => tool.name === 'find_evidence'), 'MCP does not expose find_evidence')
              expected = 0
              done()
              return
            }
          }
        } catch (error) {
          expected = 0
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
    const stop = setTimeout(() => child.kill('SIGKILL'), 1_000)
    try { await closed } finally { clearTimeout(stop) }
  }
}

async function verifyApp(app, manifest) {
  const { resources, probe } = validateMacAppLayout(app, manifest)
  const info = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', join(app, 'Contents', 'Info.plist')], { encoding: 'utf8' }))
  for (const [key, value] of Object.entries({
    CFBundleIdentifier: 'org.echoasrecord.ear-desktop', CFBundleName: 'EAR Desktop', CFBundleDisplayName: 'EAR Desktop',
    CFBundleShortVersionString: manifest.bundleShortVersion, CFBundleVersion: manifest.bundleVersion,
  })) assert.equal(info[key], value, 'Unexpected Info.plist ' + key)
  for (const key of ['NSMicrophoneUsageDescription', 'NSAudioCaptureUsageDescription']) {
    assert.ok(typeof info[key] === 'string' && info[key].trim(), 'Missing Info.plist ' + key)
  }
  execFileSync('/usr/bin/codesign', ['--verify', '--deep', '--strict', app])
  const signDetails = execFileSync('/usr/bin/codesign', ['-dv', '--verbose=2', app], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }) || ''
  // codesign -dv writes signature metadata to stderr; capture it explicitly via spawnSync-like wrapper or bash-free execFileSync catch-free stderr:
  await new Promise((done, fail) => {
    const inspect = spawn('/usr/bin/codesign', ['-dv', '--verbose=2', app], { stdio: ['ignore', 'ignore', 'pipe'] })
    let details = signDetails
    inspect.stderr.setEncoding('utf8')
    inspect.stderr.on('data', chunk => { details += chunk })
    inspect.once('error', fail)
    inspect.once('close', code => {
      try {
        assert.equal(code, 0, 'codesign -dv failed with exit code ' + code)
        if (manifest.signing === 'adhoc') {
          assert.match(details, /^Signature=adhoc$/m, 'Expected an ad-hoc code signature')
        } else {
          assert.match(details, /^Authority=Developer ID Application:/m, 'Expected a Developer ID Application signature')
        }
        done()
      } catch (error) {
        fail(error)
      }
    })
  })
  requireArm64Executable(join(app, 'Contents', 'MacOS', 'EAR Desktop'))
  requireArm64Executable(probe)
  for (const [name, filename] of Object.entries(macComponentExecutables)) {
    const dir = join(resources, name)
    const entry = lstatSync(dir, { throwIfNoEntry: false })
    if (!manifest.components[name]) {
      assert.equal(entry, undefined, 'Unexpected bundled helper: ' + name)
      continue
    }
    assert.ok(entry?.isDirectory() && lstatSync(join(dir, '_internal'), { throwIfNoEntry: false })?.isDirectory(),
      'Missing helper _internal directory: ' + name)
    const executable = join(dir, filename)
    requireArm64Executable(executable)
    if (name === 'mcp') await smokeMcp(executable)
    else {
      // earlink_desktop.py handles argparse help before starting DesktopEndpoint or accessing its state.
      const usage = execFileSync(executable, ['--help'], { cwd: dir, env: helperEnvironment(), encoding: 'utf8', timeout: 30_000 })
      assert.match(usage, /^usage:\s+\S+/m, 'EarLink did not print usage')
    }
  }
}

function smokeRecordingEncoder(temp) {
  const rate = 16_000, samples = rate / 4, bytes = samples * 2
  const wav = Buffer.alloc(44 + bytes)
  wav.write('RIFF', 0)
  wav.writeUInt32LE(36 + bytes, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20) // PCM
  wav.writeUInt16LE(1, 22) // mono
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(bytes, 40)
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(1000 * Math.sin(2 * Math.PI * 440 * i / rate)), 44 + i * 2)
  const input = join(temp, 'synthetic.wav'), output = join(temp, 'encoded.m4a')
  writeFileSync(input, wav)
  execFileSync('/usr/bin/afconvert', ['-f', 'm4af', '-d', 'aac', '-c', '1', '-b', '32000', input, output], { timeout: 30_000 })
  assert.equal(readFileSync(output).toString('ascii', 4, 8), 'ftyp', 'afconvert did not produce an M4A container')
}

async function verifyMacosPackage() {
  assert.ok(process.platform === 'darwin' && process.arch === 'arm64', 'Verify on Apple Silicon macOS with arm64 Node.js.')
  const expected = parseVerifyMacArgs(process.argv.slice(2))
  const manifestPath = join(macosOutputDir, macManifestFilename)
  assert.ok(isNonEmptyFile(manifestPath), 'Missing or empty ' + macManifestFilename)
  const manifest = readJson(manifestPath)
  validateMacManifest(manifest, expected)
  const [dmg, zip] = await Promise.all([
    verifyArchive(macosOutputDir, manifest.dmg, manifest.hashes.dmgSha256),
    verifyArchive(macosOutputDir, manifest.zip, manifest.hashes.zipSha256),
  ])
  const temp = mkdtempSync(join(tmpdir(), 'ear-desktop-verify-mac-'))
  const extracted = join(temp, 'zip'), mount = join(temp, 'dmg')
  let mounted = false
  try {
    execFileSync('/usr/bin/ditto', ['-x', '-k', zip, extracted])
    await verifyApp(join(extracted, macAppName), manifest)
    mkdirSync(mount)
    const mountDevice = statSync(mount).dev
    try {
      execFileSync('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-noverify', '-mountpoint', mount, dmg])
      mounted = true
      await verifyApp(join(mount, macAppName), manifest)
    } finally {
      if (mounted || statSync(mount).dev !== mountDevice) {
        mounted = true // Never recursively clean up a mounted volume if detach fails.
        try { execFileSync('/usr/bin/hdiutil', ['detach', mount], { stdio: 'pipe' }) }
        catch { execFileSync('/usr/bin/hdiutil', ['detach', mount, '-force']) }
        mounted = false
      }
    }
    smokeRecordingEncoder(temp)
    console.log('Verified macOS arm64 ZIP and DMG for ' + manifest.version)
  } finally {
    if (!mounted) rmSync(temp, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyMacosPackage().catch(error => { console.error(error.message); process.exitCode = 1 })
}
