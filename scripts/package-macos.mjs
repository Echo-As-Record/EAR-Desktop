import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isNonEmptyFile, readJson, releaseVersionPattern, resolveOptionalPyInstallerDir, sha256File, validateBakedCloudConfig } from './package-windows.mjs'
import { requireArm64Executable, validateMacAppLayout } from './package-macos-layout.mjs'

const root = resolve(import.meta.dirname, '..')
export const macosOutputDir = join(root, 'release', 'macos')
export const macComponentExecutables = Object.freeze({ earlink: 'earlink-desktop', mcp: 'ear-mcp' })
export const dmgFilename = version => 'EAR-Desktop-' + version + '-arm64.dmg'
export const macZipFilename = version => 'EAR-Desktop-' + version + '-arm64-mac.zip'
export const macManifestFilename = 'build-manifest-darwin-arm64.json'
export const macAppName = 'EAR Desktop.app'

export function deriveMacShortVersion(version) {
  assert.ok(typeof version === 'string' && releaseVersionPattern.test(version), 'Invalid macOS release version')
  return version.split('-')[0]
}

export function deriveMacBundleVersion(version) {
  assert.ok(typeof version === 'string' && releaseVersionPattern.test(version), 'Invalid macOS release version')
  const [core, devSuffix] = version.split('-dev.')
  if (!devSuffix) return core
  const parts = devSuffix.split('.')
  return parts.length === 1 ? `${parts[0]}.0` : `${parts[0]}.${parts[1]}`
}

export function parseMacPackageArgs(args) {
  const options = { skipBuild: false, official: false, requireEarlink: false, requireMcp: false, requireApiUrl: false }
  const flags = {
    '--skip-build': 'skipBuild', '--official': 'official', '--require-earlink': 'requireEarlink',
    '--require-mcp': 'requireMcp', '--require-api-url': 'requireApiUrl',
  }
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]
    if (flag === '--build-version') {
      const value = args[++i]
      assert.ok(value && releaseVersionPattern.test(value), '--build-version needs a valid release version.')
      assert.equal(options.buildVersion, undefined, '--build-version may only be specified once.')
      options.buildVersion = value
    } else if (Object.hasOwn(flags, flag)) {
      options[flags[flag]] = true
    } else {
      throw new Error('Unknown packaging flag: ' + flag)
    }
  }
  if (options.official) {
    assert.ok(!options.buildVersion?.includes('-dev.'), '--official requires a stable version.')
    options.requireEarlink = options.requireMcp = options.requireApiUrl = true
  }
  assert.ok(!options.skipBuild || !options.requireApiUrl, '--skip-build cannot be used with --official or --require-api-url.')
  return options
}

export const resolveOptionalMacPyInstallerDir = resolveOptionalPyInstallerDir

export function stageInstalledMacElectronDist(projectDir, tempDir, run = execFileSync) {
  const electron = join(projectDir, 'node_modules', 'electron')
  const dist = join(electron, 'dist')
  const expected = readJson(join(electron, 'package.json')).version
  const installed = readFileSync(join(dist, 'version'), 'utf8').trim().replace(/^v/, '')
  assert.ok(expected && installed === expected, 'Installed Electron binary version differs from package version')
  const binary = join(dist, 'Electron.app', 'Contents', 'MacOS', 'Electron')
  assert.ok(isNonEmptyFile(binary), 'Missing installed Electron executable: ' + binary)
  assert.ok(run('/usr/bin/lipo', ['-archs', binary], { encoding: 'utf8' }).trim().split(/\s+/).includes('arm64'),
    'Installed Electron must contain an arm64 slice')
  const staged = join(tempDir, 'electron-dist')
  run('/usr/bin/ditto', [dist, staged])
  for (const path of ['path.txt', 'version', 'Electron.app/Contents/Resources/default_app.asar']) {
    rmSync(join(staged, path), { force: true })
  }
  return staged
}

const hasDeveloperSigning = env => Boolean(env.CSC_LINK || env.CSC_NAME)

export function buildMacosConfig(baseConfig, { probePath, sources = {}, electronDist, effectiveVersion, env = process.env,
  checkExecutable = requireArm64Executable }) {
  checkExecutable(probePath)
  const { zip, ...base } = baseConfig
  const developer = hasDeveloperSigning(env)
  const extraResources = Object.keys(macComponentExecutables).filter(name => sources[name])
    .map(name => ({ from: sources[name], to: name }))
  return {
    ...base,
    // electron-builder 26 rejects top-level 'zip'; DMG has a target-specific override.
    artifactName: zip.artifactName,
    electronDist,
    publish: null,
    forceCodeSigning: true,
    extraMetadata: { version: effectiveVersion },
    extraFiles: [{ from: probePath, to: 'Helpers/ear-meeting-probe' }],
    extraResources,
    mac: {
      ...base.mac,
      bundleShortVersion: deriveMacShortVersion(effectiveVersion),
      bundleVersion: deriveMacBundleVersion(effectiveVersion),
      binaries: ['Contents/Helpers/ear-meeting-probe', ...extraResources.map(({ to }) =>
        'Contents/Resources/' + to + '/' + macComponentExecutables[to])],
      ...(developer ? {} : { identity: '-', hardenedRuntime: false, notarize: false }),
    },
  }
}

export function checkMacosOutputDir(projectDir = root) {
  const release = join(projectDir, 'release')
  const output = join(release, 'macos')
  mkdirSync(release, { recursive: true })
  assert.ok(lstatSync(release).isDirectory() && realpathSync(release) === join(realpathSync(projectDir), 'release'),
    'release must be a real directory inside the project')
  const stat = lstatSync(output, { throwIfNoEntry: false })
  if (!stat) return output
  assert.ok(stat.isDirectory(), 'release/macos must be a real directory')
  for (const name of readdirSync(output)) {
    const match = /^EAR-Desktop-(.+)-arm64(?:\.dmg|-mac\.zip)(?:\.sha256)?$/.exec(name)
    assert.ok((name === macManifestFilename || (match && releaseVersionPattern.test(match[1])))
      && lstatSync(join(output, name)).isFile(), 'Refusing to replace release/macos: unrecognized entry ' + name)
  }
  return output
}

function buildCommits(env, official) {
  let desktop = null
  try {
    desktop = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null
  } catch { /* A local package may come from a source archive. */ }
  const commits = { desktop, earBackend: env.EAR_BACKEND_COMMIT?.trim() || null, earlink: env.EARLINK_COMMIT?.trim() || null }
  if (official) for (const [name, commit] of Object.entries(commits)) {
    assert.ok(typeof commit === 'string' && /^[0-9a-f]{40}$/.test(commit), 'Official packaging requires a lowercase 40-hex commit: ' + name)
  }
  return commits
}

export async function packageMacos(args = process.argv.slice(2), env = process.env) {
  assert.ok(process.platform === 'darwin' && process.arch === 'arm64', 'Package on Apple Silicon macOS with arm64 Node.js.')
  const options = parseMacPackageArgs(args)
  const version = options.buildVersion ?? readJson(join(root, 'package.json')).version
  const bundleShortVersion = deriveMacShortVersion(version)
  const bundleVersion = deriveMacBundleVersion(version)
  const channel = version.includes('-dev.') ? 'dev' : 'latest'
  assert.ok(!options.official || channel === 'latest', 'Official packaging requires a stable version')
  const commits = buildCommits(env, options.official)
  const sources = Object.fromEntries(Object.entries(macComponentExecutables).map(([name, file]) => [name,
    resolveOptionalMacPyInstallerDir(join(root, 'release', name, 'darwin-arm64', file), file,
      name === 'earlink' ? options.requireEarlink : options.requireMcp)]))
  checkMacosOutputDir()
  // Keep staging on the same volume as the output so the validated set can be renamed into place.
  const tempDir = mkdtempSync(join(dirname(macosOutputDir), '.macos-package-'))
  const run = (exe, argv, childEnv = env) => execFileSync(exe, argv, { cwd: root, env: childEnv, stdio: 'inherit' })
  try {
    if (!options.skipBuild) run('npm', ['run', 'build'])
    const { connectionOrigin } = await import('../dist/main/ear-api.js')
    const cloud = validateBakedCloudConfig(readJson(join(root, 'dist', 'main', 'ear-cloud.json')), {
      connectionOrigin, requireApiUrl: options.requireApiUrl, env,
    })
    const electron = join(root, 'node_modules', 'electron')
    if (!isNonEmptyFile(join(electron, 'dist', 'Electron.app', 'Contents', 'MacOS', 'Electron'))) {
      run(process.execPath, [join(electron, 'install.js')])
    }
    const electronDist = stageInstalledMacElectronDist(root, tempDir)
    const stageOut = join(tempDir, 'out')
    const base = readJson(join(root, 'electron-builder.mac.json'))
    const config = buildMacosConfig({ ...base, directories: { ...base.directories, output: stageOut } }, {
      probePath: join(root, 'dist', 'main', 'ear-meeting-probe'), sources, electronDist, effectiveVersion: version, env,
    })
    const configPath = join(tempDir, 'electron-builder.json')
    writeFileSync(configPath, JSON.stringify(config))
    const developer = hasDeveloperSigning(env)
    const builderEnv = developer ? env : { ...env, CSC_IDENTITY_AUTO_DISCOVERY: 'false' }
    run(process.execPath, [join(root, 'node_modules', 'electron-builder', 'cli.js'), '--projectDir', root,
      '--config', configPath, '--mac', 'dmg', 'zip', '--arm64', '--publish', 'never'], builderEnv)

    validateMacAppLayout(join(stageOut, 'mac-arm64', macAppName), { version, cloud })
    const dmg = dmgFilename(version), zip = macZipFilename(version)
    const deliverables = join(tempDir, 'deliverables')
    mkdirSync(deliverables)
    const [dmgSha256, zipSha256] = await Promise.all([dmg, zip].map(async name => {
      const file = join(stageOut, name)
      assert.ok(isNonEmptyFile(file), 'Missing or empty archive: ' + name)
      const hash = await sha256File(file)
      renameSync(file, join(deliverables, name))
      writeFileSync(join(deliverables, name + '.sha256'), hash + '  ' + name + '\n')
      return hash
    }))
    const manifest = {
      version, bundleShortVersion, bundleVersion, platform: 'darwin', arch: 'arm64', channel, dmg, zip, sha256: dmgSha256,
      signing: developer ? 'developer-id' : 'adhoc', cloud,
      components: { earlink: Boolean(sources.earlink), mcp: Boolean(sources.mcp), meetingProbe: true },
      commits, hashes: { dmgSha256, zipSha256 },
    }
    const output = checkMacosOutputDir()
    writeFileSync(join(deliverables, macManifestFilename), JSON.stringify(manifest, null, 2) + '\n')
    const hadPrevious = lstatSync(output, { throwIfNoEntry: false }) !== undefined
    const backup = join(dirname(output), `.macos-previous-${process.pid}-${Date.now()}`)
    if (hadPrevious) renameSync(output, backup)
    try {
      renameSync(deliverables, output)
    } catch (error) {
      if (hadPrevious && !lstatSync(output, { throwIfNoEntry: false })) {
        try { renameSync(backup, output) } catch { /* Best-effort rollback */ }
      }
      throw error
    }
    if (hadPrevious) rmSync(backup, { recursive: true, force: true })
    console.log('Packaged ' + basename(dmg) + ' and ' + zip + ' in ' + output)
  } finally {
    rmSync(tempDir, { recursive: true, force: true })
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  packageMacos().catch(error => { console.error(error.message); process.exitCode = 1 })
}
