import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve, win32 } from 'node:path'
import { test } from 'node:test'
import { connectionOrigin } from '../dist/main/ear-api.js'
import { isWindowsQualifiedPath, resolveWindowsEncoder } from '../dist/main/recording-encoder.js'
import {
  buildWindowsConfig, DEV_FEED_URL, parsePackageArgs, readAsarJson, resolveOptionalFfmpeg,
  resolveOptionalPyInstallerDir, STABLE_FEED_URL, stageInstalledElectronDist,
  validateBakedCloudConfig, validateUpdateMetadataYaml,
} from './package-windows.mjs'
import { parseVerifyArgs, uuidV5 } from './verify-windows-package.mjs'

const api = 'https://ear.example.org'
const ingest = 'https://ingest.example.org'

function withTempDir(run) {
  const directory = mkdtempSync(join(tmpdir(), 'ear-package-test-'))
  try {
    return run(directory)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

test('isWindowsQualifiedPath accepts drive and backslash UNC paths', () => {
  for (const path of [
    String.raw`C:\tools\ffmpeg.exe`,
    'd:/tools/ffmpeg.exe',
    String.raw`\\server\share`,
    '\\\\server\\share\\',
    String.raw`\\server\share\dir\ffmpeg.exe`,
  ]) {
    assert.equal(isWindowsQualifiedPath(path), true, path)
  }
})

test('isWindowsQualifiedPath rejects device namespaces and unqualified paths', () => {
  for (const path of [
    String.raw`\\.\C:\tools\ffmpeg.exe`,
    String.raw`\\?\C:\tools\ffmpeg.exe`,
    '//server/share/ffmpeg.exe',
    '',
    'ffmpeg.exe',
    'tools/ffmpeg.exe',
    'C:ffmpeg.exe',
    String.raw`\tools\ffmpeg.exe`,
  ]) {
    assert.equal(isWindowsQualifiedPath(path), false, JSON.stringify(path))
  }
})

test('resolveWindowsEncoder honors override, bundle, and PATH precedence', {
  skip: process.platform !== 'win32',
}, () => {
  withTempDir(directory => {
    const explicit = join(directory, 'explicit', 'ffmpeg.exe')
    const resourcesPath = join(directory, 'resources')
    const bundled = join(resourcesPath, 'ffmpeg', 'ffmpeg.exe')
    const directoryCandidate = join(directory, 'not an encoder', 'ffmpeg.exe')
    const pathDirectory = join(directory, 'tools with spaces')
    const onPath = join(pathDirectory, 'ffmpeg.exe')

    for (const [parent, file] of [
      [join(directory, 'explicit'), explicit],
      [join(resourcesPath, 'ffmpeg'), bundled],
      [pathDirectory, onPath],
    ]) {
      mkdirSync(parent, { recursive: true })
      writeFileSync(file, 'test fixture')
    }
    mkdirSync(directoryCandidate, { recursive: true })

    const invalidEntries = ['', '.', 'relative tools', 'C:tools', String.raw`\tools`]
    const PATH = [
      ...invalidEntries, join(directory, 'missing tools'),
      join(directory, 'not an encoder'), ` "${pathDirectory}" `,
    ].join(win32.delimiter)
    const find = env => resolveWindowsEncoder({ env: { PATH, ...env }, resourcesPath })
    const missingOverride = join(directory, 'missing', 'ffmpeg.exe')

    assert.equal(find({ EAR_DESKTOP_FFMPEG_PATH: ` ${explicit} ` }), explicit)
    assert.equal(find({ EAR_DESKTOP_FFMPEG_PATH: missingOverride }), undefined)
    assert.equal(find({ EAR_DESKTOP_FFMPEG_PATH: String.raw`\tools\ffmpeg.exe` }), undefined)
    assert.equal(find({ EAR_DESKTOP_FFMPEG_PATH: directoryCandidate }), undefined)
    assert.equal(find({ EAR_DESKTOP_FFMPEG_PATH: ' \t ' }), bundled)
    assert.equal(find({}), bundled)

    rmSync(bundled)
    assert.equal(find({}), onPath)
    mkdirSync(bundled)
    assert.equal(find({ EAR_DESKTOP_FFMPEG_PATH: ' \t ' }), onPath)
    assert.equal(find({ EAR_DESKTOP_FFMPEG_PATH: missingOverride }), undefined)
    assert.equal(find({ PATH: invalidEntries.join(win32.delimiter) }), undefined)
  })
})

test('parsePackageArgs handles defaults, official mode, and explicit requirements', () => {
  const defaults = {
    skipBuild: false, official: false, requireEarlink: false, requireMcp: false,
    requireFfmpeg: false, requireApiUrl: false,
  }
  assert.deepEqual(parsePackageArgs([]), defaults)
  assert.deepEqual(parsePackageArgs(['--official']), {
    ...defaults, official: true, requireEarlink: true, requireMcp: true, requireApiUrl: true,
  })

  for (const [flag, key] of [
    ['--require-earlink', 'requireEarlink'],
    ['--require-mcp', 'requireMcp'],
    ['--require-ffmpeg', 'requireFfmpeg'],
    ['--require-api-url', 'requireApiUrl'],
    ['--skip-build', 'skipBuild'],
  ]) {
    assert.deepEqual(parsePackageArgs([flag]), { ...defaults, [key]: true })
  }

  const ffmpeg = String.raw`C:\tools with spaces\ffmpeg.exe`
  assert.deepEqual(parsePackageArgs(['--official', '--require-ffmpeg', '--ffmpeg', ffmpeg]), {
    ...defaults, official: true, requireEarlink: true, requireMcp: true,
    requireFfmpeg: true, requireApiUrl: true, ffmpeg,
  })
})

test('parsePackageArgs rejects incompatible flags and malformed FFmpeg options', () => {
  for (const flag of ['--official', '--require-api-url']) {
    assert.throws(() => parsePackageArgs(['--skip-build', flag]), /--skip-build cannot be used/)
  }

  const ffmpeg = String.raw`C:\tools\ffmpeg.exe`
  assert.throws(() => parsePackageArgs(['--ffmpeg', ffmpeg, '--ffmpeg', ffmpeg]), /only be specified once/)
  for (const args of [['--ffmpeg'], ['--ffmpeg', ''], ['--ffmpeg', '  '], ['--ffmpeg', '--require-ffmpeg']]) {
    assert.throws(() => parsePackageArgs(args), /--ffmpeg needs a path/)
  }
  assert.throws(() => parsePackageArgs(['--unknown']), /Unknown packaging flag/)
})

test('resolveOptionalPyInstallerDir distinguishes absent, malformed, and valid helpers', () => {
  withTempDir(directory => {
    const helper = join(directory, 'ear-mcp')
    const executable = 'ear-mcp.exe'
    const executablePath = join(helper, executable)
    assert.equal(resolveOptionalPyInstallerDir(helper, executable, false), undefined)
    assert.throws(() => resolveOptionalPyInstallerDir(helper, executable, true), /Required helper directory is missing/)

    mkdirSync(helper)
    writeFileSync(executablePath, 'test fixture')
    assert.throws(() => resolveOptionalPyInstallerDir(helper, executable, false), /Malformed helper directory/)

    mkdirSync(join(helper, '_internal'))
    writeFileSync(executablePath, '')
    assert.throws(() => resolveOptionalPyInstallerDir(helper, executable, false), /Malformed helper directory/)

    writeFileSync(executablePath, 'test fixture')
    assert.equal(resolveOptionalPyInstallerDir(helper, executable), resolve(helper))
  })
})

test('resolveOptionalFfmpeg treats blank environment overrides as unset', () => {
  withTempDir(projectDir => {
    const options = ['', '  '].map(EAR_DESKTOP_BUNDLE_FFMPEG_PATH => ({
      projectDir, env: { EAR_DESKTOP_BUNDLE_FFMPEG_PATH },
    }))
    for (const option of options) {
      assert.equal(resolveOptionalFfmpeg(option), undefined)
      assert.throws(() => resolveOptionalFfmpeg({ ...option, required: true }), /Required FFmpeg is missing/)
    }

    const parent = join(projectDir, 'release', 'ffmpeg', 'win32-x64')
    const source = join(parent, 'ffmpeg.exe')
    const notice = join(parent, 'LICENSE.txt')
    mkdirSync(parent, { recursive: true })
    writeFileSync(source, 'test fixture')
    writeFileSync(notice, 'test license')
    for (const option of options) {
      assert.deepEqual(resolveOptionalFfmpeg(option), { source, notices: [notice] })
    }
  })
})

test('resolveOptionalFfmpeg requires a non-empty executable and a sibling notice file', () => {
  withTempDir(projectDir => {
    const options = { projectDir, env: {} }
    assert.equal(resolveOptionalFfmpeg(options), undefined)
    assert.throws(() => resolveOptionalFfmpeg({ ...options, required: true }), /Required FFmpeg is missing/)

    const parent = join(projectDir, 'release', 'ffmpeg', 'win32-x64')
    const source = join(parent, 'ffmpeg.exe')
    mkdirSync(parent, { recursive: true })
    writeFileSync(source, '')
    assert.throws(() => resolveOptionalFfmpeg(options), /Expected a non-empty regular FFmpeg file/)

    writeFileSync(source, 'test fixture')
    writeFileSync(join(parent, 'README.md'), 'not a license notice')
    mkdirSync(join(parent, 'LICENSE'))
    assert.throws(() => resolveOptionalFfmpeg(options), /requires at least one sibling LICENSE\/COPYING\/NOTICE file/)
  })
})

test('resolveOptionalFfmpeg rejects invalid or missing explicit paths even when optional', () => {
  for (const ffmpeg of [
    'ffmpeg.exe',
    'C:ffmpeg.exe',
    String.raw`\tools\ffmpeg.exe`,
    String.raw`\\.\C:\tools\ffmpeg.exe`,
    String.raw`C:\tools\different.exe`,
  ]) {
    assert.throws(() => resolveOptionalFfmpeg({ ffmpeg, required: false }), /Windows qualified path to ffmpeg.exe/)
  }
  assert.throws(() => resolveOptionalFfmpeg({
    ffmpeg: String.raw`C:\tools\ffmpeg.exe`,
    required: false,
    inspect: () => undefined,
  }), /Expected a non-empty regular FFmpeg file/)
})

test('resolveOptionalFfmpeg collects only sorted sibling notice files for a Windows path', () => {
  const parent = String.raw`C:\tools with spaces`
  const source = win32.join(parent, 'ffmpeg.exe')
  const entries = [
    ['README.md', true], ['other.txt', true], ['NOTICE.txt', true], ['LICENSE.txt', true],
    ['COPYING.LGPL', true], ['LICENSE.directory', false], ['ffmpeg.exe', true],
  ]
  const result = resolveOptionalFfmpeg({
    env: { EAR_DESKTOP_BUNDLE_FFMPEG_PATH: ` ${source} ` },
    inspect: (file, options) => {
      assert.equal(file, source)
      assert.deepEqual(options, { throwIfNoEntry: false })
      return { isFile: () => true, size: 1 }
    },
    list: (directory, options) => {
      assert.equal(directory, parent)
      assert.deepEqual(options, { withFileTypes: true })
      return entries.map(([name, isFile]) => ({ name, isFile: () => isFile }))
    },
  })
  assert.deepEqual(result, {
    source,
    notices: ['COPYING.LGPL', 'LICENSE.txt', 'NOTICE.txt'].map(name => win32.join(parent, name)),
  })
})

test('buildWindowsConfig lists present helpers in fixed order', () => {
  const base = { appId: 'org.example.ear', extraResources: [] }
  const resource = (from, to) => ({ from, to, filter: ['**/*'] })
  const publish = [{
    provider: 'generic',
    url: STABLE_FEED_URL,
    channel: 'latest',
    useMultipleRangeRequest: false,
  }]
  assert.deepEqual(buildWindowsConfig(base, { ffmpeg: 'f', mcp: 'm', earlink: 'e' }), {
    ...base,
    publish,
    extraResources: [resource('e', 'earlink'), resource('m', 'mcp'), resource('f', 'ffmpeg')],
  })
  assert.deepEqual(buildWindowsConfig(base, { ffmpeg: 'f', earlink: undefined }, 'C:\\staged-electron'), {
    electronDist: 'C:\\staged-electron',
    ...base,
    publish,
    extraResources: [resource('f', 'ffmpeg')],
  })
  assert.deepEqual(buildWindowsConfig({ ...base, electronDist: 'C:\\custom' }, {}, 'C:\\staged-electron'), {
    ...base, electronDist: 'C:\\custom', publish,
  })
  assert.deepEqual(buildWindowsConfig(base, {}), { ...base, publish })
  assert.deepEqual(buildWindowsConfig(base, {}, undefined, '0.1.0'), {
    ...base,
    extraMetadata: { version: '0.1.0' },
    publish,
  })
  assert.deepEqual(buildWindowsConfig(base, {}, undefined, '0.1.1-dev.5.1'), {
    ...base,
    extraMetadata: { version: '0.1.1-dev.5.1' },
    publish: [{
      provider: 'generic',
      url: DEV_FEED_URL,
      channel: 'dev',
      useMultipleRangeRequest: false,
    }],
  })
})

test('parsePackageArgs and parseVerifyArgs enforce canonical release versions', () => {
  for (const version of ['0.1.0', '0.1.1-dev.5', '0.1.1-dev.5.1']) {
    assert.equal(parsePackageArgs(['--build-version', version]).buildVersion, version)
    assert.deepEqual(parseVerifyArgs(['--expect-version', version], connectionOrigin), { version })
  }
  for (const args of [[], ['01.1.0'], ['0.1.0-alpha.1']]) {
    assert.throws(() => parsePackageArgs(['--build-version', ...args]), /needs a valid release version/)
    assert.throws(() => parseVerifyArgs(['--expect-version', ...args], connectionOrigin), /needs a valid release version/)
  }
  assert.throws(
    () => parsePackageArgs(['--build-version', '0.1.0', '--build-version', '0.1.1']),
    /may only be specified once/,
  )
  assert.throws(
    () => parsePackageArgs(['--official', '--build-version', '0.1.1-dev.5.1']),
    /--official cannot be combined with a dev build version/,
  )
  assert.throws(
    () => parseVerifyArgs(['--expect-version', '0.1.0', '--expect-version', '0.1.1'], connectionOrigin),
    /Repeated or conflicting expectation/,
  )
})

for (const [filename, version] of [['latest.yml', '0.1.0'], ['dev.yml', '0.1.1-dev.5.1']]) {
  const installer = `EAR-Desktop-Setup-${version}-x64.exe`
  const size = 1234
  const sha512 = Buffer.alloc(64, 1).toString('base64')
  const expected = { version, installer, size, sha512 }
  const fileRecord = `  - url: ${installer}\n    sha512: ${sha512}\n    size: ${size}`
  const yaml = [
    `version: ${version}`,
    'files:',
    fileRecord,
    `path: ${installer}`,
    `sha512: ${sha512}`,
    "releaseDate: '2026-01-01T00:00:00.000Z'",
    '',
  ].join('\n')

  test(`validateUpdateMetadataYaml accepts valid ${filename} and rejects tampered records`, () => {
    assert.doesNotThrow(() => validateUpdateMetadataYaml(yaml, expected))
    const wrongHash = Buffer.alloc(64, 2).toString('base64')
    for (const [label, invalid, error] of [
      ['extra file', yaml.replace(fileRecord, `${fileRecord}\n${fileRecord}`),
        /Unexpected or duplicate update metadata field/],
      ['absolute URL', yaml.replace(`url: ${installer}`, `url: https://evil.example/${installer}`),
        /Expected exactly one matching update file record/],
      ['traversal', yaml.replace(`url: ${installer}`, `url: ../${installer}`),
        /Expected exactly one matching update file record/],
      ['wrong file SHA-512', yaml.replace(`    sha512: ${sha512}`, `    sha512: ${wrongHash}`),
        /Expected exactly one matching update file record/],
      ['wrong top-level SHA-512', yaml.replace(`\nsha512: ${sha512}`, `\nsha512: ${wrongHash}`),
        /Update metadata SHA-512 differs/],
      ['wrong size', yaml.replace(`size: ${size}`, `size: ${size + 1}`),
        /Expected exactly one matching update file record/],
    ]) {
      assert.throws(() => validateUpdateMetadataYaml(invalid, expected), error, label)
    }
  })
}

test('stageInstalledElectronDist verifies version and removes default_app.asar', () => {
  withTempDir(directory => {
    const project = join(directory, 'project')
    const dist = join(project, 'node_modules', 'electron', 'dist')
    const temp = join(directory, 'temp')
    mkdirSync(join(dist, 'resources'), { recursive: true })
    mkdirSync(temp, { recursive: true })
    writeFileSync(join(project, 'node_modules', 'electron', 'package.json'), JSON.stringify({ version: '45.5.0' }))
    writeFileSync(join(dist, 'electron.exe'), 'pe-stub')
    writeFileSync(join(dist, 'version'), 'v45.5.0\n')
    writeFileSync(join(dist, 'resources', 'default_app.asar'), 'default')

    const staged = stageInstalledElectronDist(project, temp)
    assert.equal(resolve(staged), resolve(join(temp, 'electron-dist')))
    assert.throws(() => readAsarJson(join(staged, 'resources', 'default_app.asar'), 'package.json'), /ENOENT/)

    writeFileSync(join(dist, 'version'), 'v45.4.0\n')
    assert.throws(() => stageInstalledElectronDist(project, temp), /does not match package version/)
  })
})

test('baked dialogue transport survives packaging on both platforms', () => {
  for (const dialogueTransport of ['api', 'earlink']) {
    const config = { origin: api, ingestOrigin: null, dialogueTransport }
    assert.deepEqual(validateBakedCloudConfig(config, {
      connectionOrigin, requireApiUrl: true, env: { EAR_DESKTOP_API_URL: api },
    }), config)
  }
  for (const dialogueTransport of ['earlink', 'unknown', null]) {
    assert.throws(() => validateBakedCloudConfig({
      origin: null, ingestOrigin: null, dialogueTransport,
    }, { connectionOrigin }), /dialogueTransport/)
  }
})

test('validateBakedCloudConfig accepts null or canonical HTTPS origins', () => {
  for (const config of [
    { origin: null, ingestOrigin: null },
    { origin: api, ingestOrigin: ingest },
  ]) {
    assert.deepEqual(validateBakedCloudConfig(config, { connectionOrigin }), config)
  }
  assert.throws(() => validateBakedCloudConfig({
    origin: 'http://ear.example.org', ingestOrigin: null,
  }, { connectionOrigin }), /origin must be null or a canonical HTTPS origin/)
  assert.throws(() => validateBakedCloudConfig({
    origin: api, ingestOrigin: `${ingest}/`,
  }, { connectionOrigin }), /ingestOrigin must be null or a canonical HTTPS origin/)
})

test('validateBakedCloudConfig requires exact configured API and ingest origins', () => {
  const env = { EAR_DESKTOP_API_URL: ` ${api} `, EAR_DESKTOP_INGEST_URL: ingest }
  const validate = (config, buildEnv = env) =>
    validateBakedCloudConfig(config, { connectionOrigin, requireApiUrl: true, env: buildEnv })

  assert.deepEqual(validate({ origin: api, ingestOrigin: ingest }), { origin: api, ingestOrigin: ingest })
  assert.deepEqual(validate({ origin: api, ingestOrigin: null }, { EAR_DESKTOP_API_URL: api }), {
    origin: api, ingestOrigin: null,
  })
  for (const config of [
    { origin: null, ingestOrigin: ingest },
    { origin: 'https://other.example.org', ingestOrigin: ingest },
    { origin: api, ingestOrigin: null },
    { origin: api, ingestOrigin: 'https://other.example.org' },
  ]) {
    assert.throws(() => validate(config), /Baked cloud origins do not match/)
  }
  assert.throws(() => validate({ origin: api, ingestOrigin: ingest }, {
    EAR_DESKTOP_API_URL: api,
  }), /Baked cloud origins do not match/)
  assert.throws(() => validate({ origin: api, ingestOrigin: null }, {}), /EAR_DESKTOP_API_URL must be configured/)
  assert.throws(() => validate({ origin: api, ingestOrigin: null }, {
    ...env, EAR_DESKTOP_INGEST_URL: 'http://ingest.example.org',
  }), /EAR_DESKTOP_INGEST_URL must be an HTTPS origin/)
})

test('parseVerifyArgs handles cloud, component, and install expectations', () => {
  assert.deepEqual(parseVerifyArgs([], connectionOrigin), {})
  assert.deepEqual(parseVerifyArgs([
    '--expect-api-url', ` ${api} `, '--expect-ingest-url', ingest,
    '--expect-earlink', '--expect-mcp', '--expect-no-ffmpeg', '--test-install',
  ], connectionOrigin), {
    origin: api, ingestOrigin: ingest, earlink: true, mcp: true, ffmpeg: false, testInstall: true,
  })
  assert.deepEqual(parseVerifyArgs([
    '--expect-unconfigured', '--expect-no-ingest-url', '--expect-no-earlink', '--expect-no-mcp', '--expect-ffmpeg',
  ], connectionOrigin), {
    origin: null, ingestOrigin: null, earlink: false, mcp: false, ffmpeg: true,
  })
})

test('parseVerifyArgs rejects unknown, conflicting, and invalid expectations', () => {
  assert.throws(() => parseVerifyArgs(['--unknown'], connectionOrigin), /Unknown verification flag/)
  for (const args of [
    ['--expect-mcp', '--expect-no-mcp'],
    ['--test-install', '--test-install'],
    ['--expect-unconfigured', '--expect-api-url', api],
  ]) {
    assert.throws(() => parseVerifyArgs(args, connectionOrigin), /Repeated or conflicting expectation/)
  }
  assert.throws(() => parseVerifyArgs(['--expect-api-url'], connectionOrigin), /needs an HTTPS origin/)
  assert.throws(() => parseVerifyArgs([
    '--expect-ingest-url', 'http://ingest.example.org',
  ], connectionOrigin), /needs an HTTPS origin/)
})

test('uuidV5 deterministically derives a valid NSIS application GUID', () => {
  const name = 'org.echoasrecord.ear-desktop'
  const namespace = '50e065bc-3134-11e6-9bab-38c9862bdaf3'
  const guid = uuidV5(name, namespace)
  assert.match(guid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.equal(uuidV5(name, namespace), guid)
})

test('uuidV5 matches the known DNS namespace vector', () => {
  assert.equal(uuidV5('python.org', '6ba7b810-9dad-11d1-80b4-00c04fd430c8'),
    '886313e1-3b8a-5372-9b90-0c9aee199e5d')
})

const cloudMember = 'dist/main/ear-cloud.json'
const cloudConfig = { origin: api, ingestOrigin: null }
const cloudPayload = Buffer.from(JSON.stringify(cloudConfig), 'utf8')

function makeAsar(member, payload, declaredSize = payload.length) {
  const tree = member.split('/').reduceRight(
    (child, name) => ({ files: { [name]: child } }),
    { size: declaredSize, offset: '0' },
  )
  const index = Buffer.from(JSON.stringify(tree), 'utf8')
  const paddedLength = Math.ceil(index.length / 4) * 4
  const header = Buffer.alloc(16)
  header.writeUInt32LE(4, 0)
  header.writeUInt32LE(8 + paddedLength, 4)
  header.writeUInt32LE(4 + paddedLength, 8)
  header.writeUInt32LE(index.length, 12)
  return Buffer.concat([header, index, Buffer.alloc(paddedLength - index.length), payload])
}

test('readAsarJson reads an embedded cloud config and rejects invalid member paths', () => {
  withTempDir(directory => {
    const asar = join(directory, 'app.asar')
    writeFileSync(asar, makeAsar(cloudMember, cloudPayload))

    assert.deepEqual(readAsarJson(asar, cloudMember), cloudConfig)
    assert.throws(() => readAsarJson(asar, '../dist/main/ear-cloud.json'), /relative POSIX ASAR path/)
    assert.throws(() => readAsarJson(asar, 'dist/main/../main/ear-cloud.json'), /relative POSIX ASAR path/)
    assert.throws(() => readAsarJson(asar, 'dist/main/missing.json'), /Missing ASAR member/)
  })
})

test('readAsarJson rejects a member larger than 64 KiB before attempting to read it', () => {
  withTempDir(directory => {
    const asar = join(directory, 'app.asar')
    writeFileSync(asar, makeAsar(cloudMember, Buffer.alloc(0), 64 * 1024 + 1))

    assert.throws(() => readAsarJson(asar, cloudMember), /Invalid ASAR JSON member size/)
  })
})

test('readAsarJson rejects truncated ASAR headers and member payloads', () => {
  withTempDir(directory => {
    const asar = join(directory, 'app.asar')
    const archive = makeAsar(cloudMember, cloudPayload)

    writeFileSync(asar, archive.subarray(0, 15))
    assert.throws(() => readAsarJson(asar, cloudMember), /Invalid ASAR bounds/)

    writeFileSync(asar, archive.subarray(0, archive.length - 1))
    assert.throws(() => readAsarJson(asar, cloudMember), /Invalid ASAR bounds/)
  })
})
