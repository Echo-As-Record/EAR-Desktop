import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildMacosConfig, checkMacosOutputDir, deriveMacBundleVersion, deriveMacShortVersion, dmgFilename,
  macManifestFilename, macZipFilename, parseMacPackageArgs, resolveOptionalMacPyInstallerDir,
} from './package-macos.mjs'
import {
  hasAsarMember, hasNonEmptyAsarFile, parseVerifyMacArgs, validateMacAppLayout,
  validateMacManifest, validateSymlinksWithinBundle,
} from './verify-macos-package.mjs'
import { readAsarJson } from './package-asar.mjs'

const stableVersion = '1.2.3'
const devVersion = '1.2.3-dev.42.2'
const api = 'https://ear.example.org'
const ingest = 'https://ingest.example.org'
const commits = { desktop: 'a'.repeat(40), earBackend: 'b'.repeat(40), earlink: 'c'.repeat(40) }

function withTempDir(run) {
  const directory = mkdtempSync(join(tmpdir(), 'ear-mac-package-test-'))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('parseMacPackageArgs handles defaults, official mode, and explicit requirements', () => {
  const defaults = { skipBuild: false, official: false, requireEarlink: false, requireMcp: false, requireApiUrl: false }
  assert.deepEqual(parseMacPackageArgs([]), defaults)
  assert.deepEqual(parseMacPackageArgs(['--official', '--build-version', stableVersion]), {
    ...defaults, official: true, requireEarlink: true, requireMcp: true, requireApiUrl: true, buildVersion: stableVersion,
  })
  for (const [flag, key] of [
    ['--skip-build', 'skipBuild'], ['--require-earlink', 'requireEarlink'],
    ['--require-mcp', 'requireMcp'], ['--require-api-url', 'requireApiUrl'],
  ]) {
    assert.deepEqual(parseMacPackageArgs([flag, '--build-version', devVersion]), {
      ...defaults, [key]: true, buildVersion: devVersion,
    })
  }
})

test('parseMacPackageArgs rejects incompatible flags and invalid build versions', () => {
  for (const flag of ['--official', '--require-api-url']) {
    assert.throws(() => parseMacPackageArgs(['--skip-build', flag]), /--skip-build cannot be used/)
  }
  for (const args of [[], ['01.2.3'], ['1.2.3-beta.1']]) {
    assert.throws(() => parseMacPackageArgs(['--build-version', ...args]), /needs a valid release version/)
  }
  assert.throws(() => parseMacPackageArgs(['--official', '--build-version', devVersion]), /requires a stable version/)
  assert.throws(
    () => parseMacPackageArgs(['--build-version', stableVersion, '--build-version', devVersion]),
    /may only be specified once/,
  )
  assert.throws(() => parseMacPackageArgs(['--unknown']), /Unknown packaging flag/)
})

test('macOS bundle versions and archive filenames distinguish stable and dev builds', () => {
  for (const [version, shortVersion, bundleVersion] of [
    [stableVersion, '1.2.3', '1.2.3'],
    ['1.2.3-dev.42', '1.2.3', '42.0'],
    [devVersion, '1.2.3', '42.2'],
  ]) {
    assert.equal(deriveMacShortVersion(version), shortVersion)
    assert.equal(deriveMacBundleVersion(version), bundleVersion)
    assert.equal(dmgFilename(version), `EAR-Desktop-${version}-arm64.dmg`)
    assert.equal(macZipFilename(version), `EAR-Desktop-${version}-arm64-mac.zip`)
  }
  assert.throws(() => deriveMacShortVersion('1.2.3-beta.1'), /Invalid macOS release version/)
  assert.throws(() => deriveMacBundleVersion('1.2.3-beta.1'), /Invalid macOS release version/)
})

test('resolveOptionalMacPyInstallerDir distinguishes absent, malformed, and valid helpers', () => {
  withTempDir(directory => {
    const helper = join(directory, 'ear-mcp')
    const executable = join(helper, 'ear-mcp')
    const find = required => resolveOptionalMacPyInstallerDir(helper, 'ear-mcp', required)

    assert.equal(find(false), undefined)
    assert.throws(() => find(true), /Required helper directory is missing/)
    mkdirSync(helper)
    writeFileSync(executable, 'test fixture')
    assert.throws(() => find(false), /Malformed helper directory/)
    mkdirSync(join(helper, '_internal'))
    writeFileSync(executable, '')
    assert.throws(() => find(false), /Malformed helper directory/)
    writeFileSync(executable, 'test fixture')
    assert.equal(find(false), resolve(helper))
    assert.equal(find(true), resolve(helper))
  })
})

const baseConfig = {
  appId: 'org.echoasrecord.ear-desktop',
  zip: { artifactName: 'EAR-Desktop-${version}-arm64-mac.${ext}' },
  dmg: { artifactName: 'EAR-Desktop-${version}-arm64.${ext}' },
  mac: { hardenedRuntime: true },
}
const probePath = join('dist', 'main', 'ear-meeting-probe')
const probeBinary = 'Contents/Helpers/ear-meeting-probe'

test('buildMacosConfig stages the probe and optional helpers for ad-hoc signing', () => {
  const checked = []
  const sources = { mcp: 'mcp-source', earlink: 'earlink-source' }
  const config = buildMacosConfig(baseConfig, {
    probePath, sources, electronDist: 'staged-electron', effectiveVersion: devVersion, env: {},
    checkExecutable: path => checked.push(path),
  })

  assert.deepEqual(checked, [probePath])
  assert.equal(Object.hasOwn(config, 'zip'), false)
  assert.equal(config.artifactName, 'EAR-Desktop-${version}-arm64-mac.${ext}')
  assert.deepEqual(config.dmg, baseConfig.dmg)
  assert.equal(config.electronDist, 'staged-electron')
  assert.equal(config.forceCodeSigning, true)
  assert.equal(config.publish, null)
  assert.deepEqual(config.extraMetadata, { version: devVersion })
  assert.deepEqual(config.extraFiles, [{ from: probePath, to: 'Helpers/ear-meeting-probe' }])
  assert.deepEqual(config.extraResources, [
    { from: sources.earlink, to: 'earlink' }, { from: sources.mcp, to: 'mcp' },
  ])
  assert.deepEqual(config.mac, {
    identity: '-', hardenedRuntime: false, notarize: false,
    bundleShortVersion: deriveMacShortVersion(devVersion),
    bundleVersion: deriveMacBundleVersion(devVersion),
    binaries: [probeBinary, 'Contents/Resources/earlink/earlink-desktop', 'Contents/Resources/mcp/ear-mcp'],
  })
})

test('buildMacosConfig preserves Developer ID settings and omits absent helpers', () => {
  const config = buildMacosConfig(baseConfig, {
    probePath, effectiveVersion: stableVersion, env: { CSC_LINK: 'test-certificate' },
    checkExecutable: path => assert.equal(path, probePath),
  })
  assert.deepEqual(config.extraResources, [])
  assert.deepEqual(config.mac, {
    hardenedRuntime: true,
    bundleShortVersion: deriveMacShortVersion(stableVersion),
    bundleVersion: deriveMacBundleVersion(stableVersion),
    binaries: [probeBinary],
  })
})

test('parseVerifyMacArgs handles version, channel, cloud, component, and official expectations', () => {
  assert.deepEqual(parseVerifyMacArgs([]), {})
  assert.deepEqual(parseVerifyMacArgs([
    '--expect-version', stableVersion, '--expect-channel', 'latest', '--expect-api-url', ` ${api}/ `,
    '--expect-ingest-url', ingest, '--expect-earlink', '--expect-mcp', '--official',
  ]), { version: stableVersion, channel: 'latest', origin: api, ingestOrigin: ingest, earlink: true, mcp: true, official: true })
  assert.deepEqual(parseVerifyMacArgs([
    '--expect-version', devVersion, '--expect-channel', 'dev', '--expect-no-api-url',
    '--expect-no-ingest-url', '--expect-no-earlink', '--expect-no-mcp',
  ]), { version: devVersion, channel: 'dev', origin: null, ingestOrigin: null, earlink: false, mcp: false })
})

test('parseVerifyMacArgs rejects unknown, conflicting, and invalid expectations', () => {
  assert.throws(() => parseVerifyMacArgs(['--unknown']), /Unknown verification flag/)
  for (const args of [
    ['--expect-mcp', '--expect-no-mcp'], ['--official', '--official'],
    ['--expect-no-api-url', '--expect-api-url', api],
  ]) {
    assert.throws(() => parseVerifyMacArgs(args), /Repeated or conflicting expectation/)
  }
  assert.throws(() => parseVerifyMacArgs(['--expect-version', '01.2.3']), /needs a valid release version/)
  assert.throws(() => parseVerifyMacArgs(['--expect-channel', 'stable']), /needs dev or latest/)
  for (const args of [[], ['http://ear.example.org'], [`${api}/path`]]) {
    assert.throws(() => parseVerifyMacArgs(['--expect-api-url', ...args]), /needs an HTTPS origin/)
  }
})

function macManifest(channel) {
  const latest = channel === 'latest'
  const version = latest ? stableVersion : devVersion
  const hashes = { dmgSha256: 'd'.repeat(64), zipSha256: 'e'.repeat(64) }
  return {
    version, bundleShortVersion: '1.2.3', bundleVersion: latest ? '1.2.3' : '42.2', platform: 'darwin', arch: 'arm64', channel,
    dmg: `EAR-Desktop-${version}-arm64.dmg`, zip: `EAR-Desktop-${version}-arm64-mac.zip`,
    signing: latest ? 'developer-id' : 'adhoc', sha256: hashes.dmgSha256, hashes,
    cloud: { origin: latest ? api : null, ingestOrigin: latest ? ingest : null },
    components: { meetingProbe: true, earlink: latest, mcp: latest },
    commits: latest ? { ...commits } : { desktop: commits.desktop, earBackend: null, earlink: null },
  }
}

test('validateMacManifest accepts dev and official latest manifests with matching expectations', () => {
  assert.doesNotThrow(() => validateMacManifest(macManifest('dev'), parseVerifyMacArgs([
    '--expect-version', devVersion, '--expect-channel', 'dev', '--expect-no-api-url', '--expect-no-earlink',
  ])))
  assert.doesNotThrow(() => validateMacManifest(macManifest('latest'), parseVerifyMacArgs([
    '--official', '--expect-version', stableVersion, '--expect-channel', 'latest',
    '--expect-api-url', api, '--expect-ingest-url', ingest, '--expect-earlink', '--expect-mcp',
  ])))
  assert.throws(() => validateMacManifest(macManifest('dev'), { channel: 'latest' }), /Unexpected manifest channel/)
})

test('validateMacManifest rejects dev, missing commits, and missing EarLink in official mode', () => {
  const official = parseVerifyMacArgs(['--official'])
  assert.throws(
    () => validateMacManifest({ ...macManifest('dev'), commits }, official),
    /Official package requires a stable version/,
  )
  const latest = macManifest('latest')
  assert.throws(
    () => validateMacManifest({ ...latest, commits: { ...latest.commits, earBackend: null } }, official),
    /Official package requires commit: earBackend/,
  )
  assert.throws(
    () => validateMacManifest({ ...latest, components: { ...latest.components, earlink: false } }, official),
    /Official package requires an HTTPS API origin, EarLink and MCP/,
  )
})

test('validateMacManifest rejects a mismatched DMG digest and unexpected component keys', () => {
  assert.throws(
    () => validateMacManifest({ ...macManifest('dev'), sha256: 'f'.repeat(64) }),
    /Manifest DMG digest differs/,
  )
  const shadowed = macManifest('dev')
  assert.throws(
    () => validateMacManifest({ ...shadowed, components: { ...shadowed.components, origin: api } }, { origin: api }),
    /Unexpected manifest component keys/,
  )
})

function makeAsarEntries(entries) {
  const tree = { files: {} }
  const payloads = []
  let offset = 0
  for (const [member, raw] of entries) {
    const payload = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8')
    const parts = member.split('/')
    let cursor = tree
    for (let i = 0; i < parts.length - 1; i++) {
      cursor.files[parts[i]] ??= { files: {} }
      cursor = cursor.files[parts[i]]
    }
    cursor.files[parts.at(-1)] = { size: payload.length, offset: String(offset) }
    payloads.push(payload)
    offset += payload.length
  }
  const index = Buffer.from(JSON.stringify(tree), 'utf8')
  const paddedLength = Math.ceil(index.length / 4) * 4
  const header = Buffer.alloc(16)
  header.writeUInt32LE(4, 0)
  header.writeUInt32LE(8 + paddedLength, 4)
  header.writeUInt32LE(4 + paddedLength, 8)
  header.writeUInt32LE(index.length, 12)
  return Buffer.concat([header, index, Buffer.alloc(paddedLength - index.length), ...payloads])
}

test('ASAR readers and validateMacAppLayout verify embedded entry point and reject missing main.js', () => {
  withTempDir(directory => {
    const app = join(directory, 'EAR Desktop.app')
    const resources = join(app, 'Contents', 'Resources')
    const helpers = join(app, 'Contents', 'Helpers')
    mkdirSync(resources, { recursive: true })
    mkdirSync(helpers, { recursive: true })
    writeFileSync(join(helpers, 'ear-meeting-probe'), 'macho')
    const asar = join(resources, 'app.asar')
    const pkg = { version: devVersion, main: 'dist/main/main.js' }
    const cloud = { origin: null, ingestOrigin: null }

    writeFileSync(asar, makeAsarEntries([
      ['package.json', JSON.stringify(pkg)],
      ['dist/main/ear-cloud.json', JSON.stringify(cloud)],
    ]))
    assert.equal(hasAsarMember(asar, 'package.json'), true)
    assert.equal(hasNonEmptyAsarFile(asar, 'dist/main/main.js'), false)
    assert.deepEqual(readAsarJson(asar, 'package.json'), pkg)
    assert.equal(hasAsarMember(asar, 'dist/main/ear-meeting-probe'), false)
    assert.throws(() => validateMacAppLayout(app, { version: devVersion, cloud }), /Missing or empty packaged app entry point/)

    writeFileSync(asar, makeAsarEntries([
      ['package.json', JSON.stringify(pkg)],
      ['dist/main/ear-cloud.json', JSON.stringify(cloud)],
      ['dist/main/main.js', 'console.log("ok")\n'],
    ]))
    assert.equal(hasNonEmptyAsarFile(asar, 'dist/main/main.js'), true)
    assert.doesNotThrow(() => validateMacAppLayout(app, { version: devVersion, cloud }))
  })
})

function validateMockBundle(links) {
  const root = resolve(tmpdir(), 'EAR Desktop.app')
  const entries = new Map([
    [root, { kind: 'directory' }],
    [join(root, 'Contents'), { kind: 'directory' }],
    [join(root, 'Contents', 'Versions'), { kind: 'directory' }],
    [join(root, 'Contents', 'Versions', 'A'), { kind: 'directory' }],
    [join(root, 'Contents', 'Versions', 'A', 'probe'), { kind: 'file' }],
    ...links.map(([name, target]) => [join(root, name), { kind: 'link', target }]),
  ])
  validateSymlinksWithinBundle(root, {
    stat: path => {
      const entry = entries.get(path)
      return entry && {
        isDirectory: () => entry.kind === 'directory',
        isSymbolicLink: () => entry.kind === 'link',
      }
    },
    list: directory => [...entries.keys()].filter(path => path !== directory && dirname(path) === directory).map(path => basename(path)),
    readlink: path => entries.get(path).target,
  })
}

test('validateSymlinksWithinBundle accepts a relative intra-bundle link chain', () => {
  assert.doesNotThrow(() => validateMockBundle([
    ['probe', join('Contents', 'Versions', 'Current', 'probe')],
    [join('Contents', 'Versions', 'Current'), 'A'],
  ]))
})

test('validateSymlinksWithinBundle rejects invalid links without creating filesystem symlinks', () => {
  for (const [label, links, error] of [
    ['absolute target', [['probe', resolve(tmpdir(), 'outside')]], /Symlink target must be relative/],
    ['drive-letter target', [['probe', String.raw`C:outside`]], /Symlink target must be relative/],
    ['dangling target', [['probe', join('Contents', 'missing')]], /Dangling symlink/],
    ['escaping chain', [
      ['probe', join('Contents', 'escape')],
      [join('Contents', 'escape'), join('..', '..', 'outside')],
    ], /Symlink escapes bundle/],
    ['cycle', [
      ['probe', join('Contents', 'cycle')],
      [join('Contents', 'cycle'), join('..', 'probe')],
    ], /Symlink cycle or excessive chain/],
  ]) {
    assert.throws(() => validateMockBundle(links), error, label)
  }
})

test('checkMacosOutputDir accepts known deliverables and refuses unrecognized files', () => {
  withTempDir(projectDir => {
    const output = join(projectDir, 'release', 'macos')
    assert.equal(checkMacosOutputDir(projectDir), output)
    mkdirSync(output)
    for (const name of [
      dmgFilename(devVersion), `${dmgFilename(devVersion)}.sha256`,
      macZipFilename(devVersion), `${macZipFilename(devVersion)}.sha256`, macManifestFilename,
    ]) {
      writeFileSync(join(output, name), 'test fixture')
    }
    assert.equal(checkMacosOutputDir(projectDir), output)
    writeFileSync(join(output, 'unexpected.txt'), 'do not delete')
    assert.throws(() => checkMacosOutputDir(projectDir), /unrecognized entry unexpected\.txt/)
  })
})

const releaseScript = fileURLToPath(new URL('./windows-release-assets.py', import.meta.url))

let pythonExecutable
function runPython(args, env = process.env) {
  if (!pythonExecutable) {
    pythonExecutable = ['python', 'python3'].find(executable =>
      spawnSync(executable, ['-c', 'from hashlib import file_digest'], { encoding: 'utf8' }).status === 0)
    assert.ok(pythonExecutable, 'Python 3.11+ is required (python or python3)')
  }
  const result = spawnSync(pythonExecutable, ['-B', ...args], { env, encoding: 'utf8' })
  if (result.error) throw result.error
  assert.equal(result.signal, null, 'Python terminated by a signal')
  return result
}

function digest(algorithm, contents, encoding = 'hex') {
  return createHash(algorithm).update(contents).digest(encoding)
}

function writeWindowsArtifact(directory, channel) {
  const latest = channel === 'latest'
  const version = latest ? stableVersion : devVersion
  const installer = `EAR-Desktop-Setup-${version}-x64.exe`
  const blockmap = `${installer}.blockmap`
  const checksum = `${installer}.sha256`
  const metadata = `${channel}.yml`
  const installerBytes = Buffer.from('test installer')
  const blockmapBytes = Buffer.from('test blockmap')
  const sha256 = digest('sha256', installerBytes)
  const sha512 = digest('sha512', installerBytes, 'base64')
  const checksumContents = `${sha256}  ${installer}\n`

  writeFileSync(join(directory, installer), installerBytes)
  writeFileSync(join(directory, blockmap), blockmapBytes)
  writeFileSync(join(directory, checksum), checksumContents)
  writeFileSync(join(directory, metadata), [
    `version: ${version}`, 'files:', `  - url: ${installer}`, `    sha512: ${sha512}`,
    `    size: ${installerBytes.length}`, `path: ${installer}`, `sha512: ${sha512}`,
    "releaseDate: '2026-01-01T00:00:00.000Z'", '',
  ].join('\n'))
  writeFileSync(join(directory, 'build-manifest.json'), JSON.stringify({
    version, platform: 'win32', arch: 'x64', installer, channel, updateMetadata: metadata, blockmap, sha256,
    hashes: { installerSha256: sha256, installerSha512: sha512, blockmapSha256: digest('sha256', blockmapBytes) },
    commits, components: { earlink: latest, mcp: latest }, cloud: { origin: latest ? api : null, ingestOrigin: null },
  }))
  return { checksum, checksumContents }
}

function writeMacosArtifact(directory, channel) {
  const manifest = macManifest(channel)
  for (const [name, key] of [[manifest.dmg, 'dmgSha256'], [manifest.zip, 'zipSha256']]) {
    const bytes = Buffer.from(`test archive: ${name}`)
    const sha256 = digest('sha256', bytes)
    manifest.hashes[key] = sha256
    writeFileSync(join(directory, name), bytes)
    writeFileSync(join(directory, `${name}.sha256`), `${sha256}  ${name}\n`)
  }
  manifest.sha256 = manifest.hashes.dmgSha256
  writeFileSync(join(directory, macManifestFilename), JSON.stringify(manifest))
  return { checksum: `${manifest.dmg}.sha256`, checksumContents: `${manifest.sha256}  ${manifest.dmg}\n` }
}

for (const [command, writeArtifact, checksumError, inventoryError] of [
  ['validate', writeWindowsArtifact, /Installer checksum file differs/, /Unexpected Windows artifact inventory/],
  ['validate-macos', writeMacosArtifact, /Archive checksum differs/, /Unexpected macOS artifact inventory/],
]) {
  for (const channel of ['dev', 'latest']) {
    test(`windows-release-assets.py ${command} validates ${channel} and rejects invalid artifacts`, () => {
      withTempDir(directory => {
        const { checksum, checksumContents } = writeArtifact(directory, channel)
        const env = {
          ...process.env, GITHUB_SHA: commits.desktop, GITHUB_RUN_NUMBER: '42',
          GITHUB_RUN_ATTEMPT: '2', GITHUB_REF_NAME: channel === 'dev' ? 'dev' : `v${stableVersion}`,
        }
        const args = [releaseScript, command, channel, directory]
        const valid = runPython(args, env)
        assert.equal(valid.status, 0, valid.stderr)

        function expectFailure(error, childEnv = env) {
          const result = runPython(args, childEnv)
          assert.equal(result.status, 1, result.stderr)
          assert.match(result.stderr, error)
        }

        if (channel === 'dev') {
          expectFailure(/Manifest version differs from the workflow run number or run attempt/, {
            ...env, GITHUB_RUN_ATTEMPT: '3',
          })
          const rerunValid = runPython(args, {
            ...env, GITHUB_RUN_ATTEMPT: '3', EXPECTED_BUILD_VERSION: devVersion,
          })
          assert.equal(rerunValid.status, 0, rerunValid.stderr)
        }

        const checksumPath = join(directory, checksum)
        writeFileSync(checksumPath, checksumContents.replace(/^[0-9a-f]{64}/, hash => (
          (hash[0] === '0' ? '1' : '0') + hash.slice(1)
        )))
        expectFailure(checksumError)
        writeFileSync(checksumPath, checksumContents)

        writeFileSync(join(directory, 'stray.txt'), 'not a release asset')
        expectFailure(inventoryError)
      })
    })
  }
}

test('windows-release-assets.py prunes old dev assets independently by platform', () => {
  const result = runPython(['-c', `
import importlib.util
import json
import sys

spec = importlib.util.spec_from_file_location("release_assets", sys.argv[1])
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)

current = "1.2.3-dev.42.2"
versions = [current, "1.2.3-dev.42.1", "1.2.3-dev.41.1", "1.2.3-dev.40.1"]
incomplete = "1.2.3-dev.39.1"
assets = ["build-manifest.json", release.MACOS_MANIFEST, "dev.yml"]
for version in reversed(versions):
    assets.extend(release.windows_assets(version))
    assets.extend(release.macos_assets(version))
assets.extend(release.windows_assets(incomplete)[:1])
assets.extend(release.macos_assets(incomplete)[:2])

print(json.dumps({
    "windows": release.prune_candidates(assets, current, release.WINDOWS_ASSET, release.windows_assets),
    "macos": release.prune_candidates(assets, current, release.MACOS_ASSET, release.macos_assets),
}))
`, releaseScript])
  assert.equal(result.status, 0, result.stderr)
  assert.deepEqual(JSON.parse(result.stdout), {
    windows: [
      'EAR-Desktop-Setup-1.2.3-dev.39.1-x64.exe',
      'EAR-Desktop-Setup-1.2.3-dev.40.1-x64.exe',
      'EAR-Desktop-Setup-1.2.3-dev.40.1-x64.exe.blockmap',
      'EAR-Desktop-Setup-1.2.3-dev.40.1-x64.exe.sha256',
    ],
    macos: [
      'EAR-Desktop-1.2.3-dev.39.1-arm64.dmg',
      'EAR-Desktop-1.2.3-dev.39.1-arm64.dmg.sha256',
      'EAR-Desktop-1.2.3-dev.40.1-arm64-mac.zip',
      'EAR-Desktop-1.2.3-dev.40.1-arm64-mac.zip.sha256',
      'EAR-Desktop-1.2.3-dev.40.1-arm64.dmg',
      'EAR-Desktop-1.2.3-dev.40.1-arm64.dmg.sha256',
    ],
  })
})
