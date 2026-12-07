import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { buildSshArgs, launch, needsBuild, parseLaunchConfig } from './start-ssh-tunnel.mjs'

function scratchDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ear-ssh-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const baseEnv = {
  EAR_DESKTOP_SSH_HOST: 'dev@ear.example.test',
  EAR_DESKTOP_API_PORT: '8443',
}

test('CLI overrides JSON, JSON overrides env, and paths use the source directory', t => {
  const cwd = scratchDir(t)
  const jsonDir = join(cwd, 'settings')
  mkdirSync(jsonDir)
  writeFileSync(join(jsonDir, 'launch.json'), JSON.stringify({
    host: 'json.example.test',
    apiPort: 9443,
    ingestPort: 9444,
    caCert: 'json-ca.pem',
    sshConfig: 'json-ssh.conf',
    skipBuild: false,
  }))
  writeFileSync(join(jsonDir, 'json-ca.pem'), '')
  writeFileSync(join(cwd, 'cli-ssh.conf'), '')
  writeFileSync(join(cwd, 'ffmpeg.exe'), '')

  const parsed = parseLaunchConfig([
    '--config', 'settings/launch.json',
    '--host', 'cli@ear.example.test',
    '--ssh-config', 'cli-ssh.conf',
    '--skip-build',
  ], {
    ...baseEnv,
    EAR_DESKTOP_SSH_CONFIG_JSON: 'ignored.json',
    EAR_DESKTOP_SSH_CONFIG: 'ignored.conf',
    EAR_DESKTOP_CA_CERT: 'ignored.pem',
    EAR_DESKTOP_REMOTE_API_PORT: '443',
    EAR_DESKTOP_SSH_BIND_ADDRESS: '::1',
    EAR_DESKTOP_USER_DATA_DIR: 'dev profile',
    EAR_DESKTOP_FFMPEG_PATH: 'ffmpeg.exe',
  }, cwd)

  assert.deepEqual(parsed, {
    host: 'cli@ear.example.test',
    sshConfig: join(cwd, 'cli-ssh.conf'),
    bindAddress: '::1',
    apiPort: 9443,
    remoteApiPort: 443,
    ingestPort: 9444,
    remoteIngestPort: 9444,
    caCert: join(jsonDir, 'json-ca.pem'),
    userDataDir: join(cwd, 'dev profile'),
    ffmpegPath: join(cwd, 'ffmpeg.exe'),
    skipBuild: true,
  })
})

test('env selects JSON config and can supply env-relative paths', t => {
  const cwd = scratchDir(t)
  const jsonDir = join(cwd, 'settings')
  mkdirSync(jsonDir)
  writeFileSync(join(jsonDir, 'launch.json'), JSON.stringify({
    host: 'json.example.test',
    sshConfig: 'ssh.conf',
    userDataDir: 'profile',
    skipBuild: true,
  }))
  writeFileSync(join(jsonDir, 'ssh.conf'), '')
  writeFileSync(join(cwd, 'env-ca.pem'), '')

  const parsed = parseLaunchConfig([], {
    ...baseEnv,
    EAR_DESKTOP_SSH_CONFIG_JSON: 'settings/launch.json',
    EAR_DESKTOP_CA_CERT: 'env-ca.pem',
  }, cwd)

  assert.equal(parsed.host, 'json.example.test')
  assert.equal(parsed.apiPort, 8443)
  assert.equal(parsed.remoteApiPort, 8443)
  assert.equal(parsed.ingestPort, undefined)
  assert.equal(parsed.remoteIngestPort, undefined)
  assert.equal(parsed.sshConfig, join(jsonDir, 'ssh.conf'))
  assert.equal(parsed.userDataDir, join(jsonDir, 'profile'))
  assert.equal(parsed.caCert, join(cwd, 'env-ca.pem'))
  assert.equal(parsed.skipBuild, true)
})

test('rejects invalid launch options', t => {
  const cwd = scratchDir(t)
  const cases = [
    [['--host', '-oProxyCommand=whoami'], /host.*safe SSH destination/],
    [['--host', 'ear.example.test\n'], /host.*safe SSH destination/],
    [['--bind-address', 'localhost'], /bindAddress.*IP address/],
    [['--api-port', '0'], /apiPort.*1 to 65535/],
    [['--api-port', '65536'], /apiPort.*1 to 65535/],
    [['--api-port', '1.5'], /apiPort.*integer/],
    [['--ingest-port', '65536'], /ingestPort.*1 to 65535/],
    [['--ingest-port', '8443'], /ingestPort must differ from apiPort/],
    [['--remote-api-port', '1e3'], /remoteApiPort.*integer/],
    [['--remote-ingest-port', '443'], /remoteIngestPort requires ingestPort/],
    [['--ca-cert', 'absent.pem'], /caCert.*existing file/],
    [['--ssh-config', 'absent.conf'], /sshConfig.*existing file/],
    [['--ffmpeg-path', 'absent.exe'], /ffmpegPath.*existing file/],
    [['--unknown'], /Unknown CLI flag: --unknown/],
    [['--api-port', '--skip-build'], /Missing value for --api-port/],
  ]
  for (const [argv, expected] of cases) {
    assert.throws(() => parseLaunchConfig(argv, baseEnv, cwd), expected, argv.join(' '))
  }
  assert.throws(() => parseLaunchConfig([], {}, cwd), /host is required/)
  assert.throws(() => parseLaunchConfig([], {
    EAR_DESKTOP_SSH_HOST: baseEnv.EAR_DESKTOP_SSH_HOST,
  }, cwd), /apiPort.*integer/)
})

test('rejects unknown JSON keys even when CLI supplies a valid host', t => {
  const cwd = scratchDir(t)
  writeFileSync(join(cwd, 'launch.json'), JSON.stringify({ hosst: 'typo.example.test' }))
  assert.throws(
    () => parseLaunchConfig(['--config', 'launch.json', '--host', 'cli.example.test'], baseEnv, cwd),
    /Unknown JSON config key: hosst/,
  )
})

test('buildSshArgs emits exactly the requested loopback forwards', () => {
  const common = [
    '-N', '-T', '-S', 'none',
    '-o', 'LogLevel=ERROR',
    '-o', 'LogVerbose=*clientloop.c:client_loop():*',
    '-o', 'ForkAfterAuthentication=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=20',
    '-o', 'ServerAliveCountMax=3',
  ]
  const host = 'dev@ear.example.test'
  const sshConfig = join(tmpdir(), 'ssh config')
  assert.deepEqual(buildSshArgs({ host, bindAddress: '::1', sshConfig }, [
    { localPort: 8443, remotePort: 443 },
    { localPort: 9443, remotePort: 5443 },
  ]), [
    ...common,
    '-o', 'BindAddress=::1',
    '-F', sshConfig,
    '-L', '127.0.0.1:8443:127.0.0.1:443',
    '-L', '127.0.0.1:9443:127.0.0.1:5443',
    host,
  ])
  assert.deepEqual(buildSshArgs({ host }, [{ localPort: 9443, remotePort: 5443 }]), [
    ...common,
    '-L', '127.0.0.1:9443:127.0.0.1:5443',
    host,
  ])
})

test('needsBuild skips only with main.js, renderer index.html, and an exact cloud config match', t => {
  const dist = scratchDir(t)
  const mainDir = join(dist, 'main')
  const rendererDir = join(dist, 'renderer')
  mkdirSync(mainDir)
  mkdirSync(rendererDir)
  const main = join(mainDir, 'main.js')
  const indexHtml = join(rendererDir, 'index.html')
  const cloud = join(mainDir, 'ear-cloud.json')
  const expected = { origin: 'https://127.0.0.1:8443', ingestOrigin: null }

  writeFileSync(cloud, JSON.stringify(expected))
  assert.equal(needsBuild(dist, expected), true, 'missing main.js')

  writeFileSync(main, '')
  assert.equal(needsBuild(dist, expected), true, 'missing renderer/index.html')

  writeFileSync(indexHtml, '')
  writeFileSync(cloud, JSON.stringify({ ingestOrigin: null, origin: expected.origin }))
  assert.equal(needsBuild(dist, expected), false, 'matching config, reordered keys')

  writeFileSync(cloud, JSON.stringify({ ...expected, origin: 'https://127.0.0.1:9443' }))
  assert.equal(needsBuild(dist, expected), true, 'different API origin')

  writeFileSync(cloud, JSON.stringify({ ...expected, ingestOrigin: '' }))
  assert.equal(needsBuild(dist, expected), true, 'empty string is not null')

  writeFileSync(cloud, JSON.stringify({ ...expected, extra: true }))
  assert.equal(needsBuild(dist, expected), true, 'extra config key')

  writeFileSync(cloud, '{')
  assert.equal(needsBuild(dist, expected), true, 'malformed config')

  rmSync(cloud)
  assert.equal(needsBuild(dist, expected), true, 'missing config')
})

async function bind(port = 0, host = '127.0.0.1') {
  const server = createServer(socket => socket.destroy())
  const listening = once(server, 'listening')
  server.listen(port, host)
  await listening
  return server
}

function close(server) {
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

async function launchFixture(t) {
  const root = scratchDir(t)
  const api = await bind()
  const ingest = await bind()
  const config = {
    host: 'ear.example.test',
    apiPort: api.address().port,
    remoteApiPort: 443,
    ingestPort: ingest.address().port,
    remoteIngestPort: 444,
    skipBuild: true,
  }
  await Promise.all([close(api), close(ingest)])

  const calls = []
  const started = new EventEmitter()
  const signals = new EventEmitter()
  const electron = 'fake-electron'
  const fakeNpm = join(root, 'fake-npm.js')
  const options = {
    root,
    env: { npm_execpath: fakeNpm, ELECTRON_RUN_AS_NODE: '1' },
    signals,
    stopTimeoutMs: 50,
    getElectronPath: async () => electron,
    spawnChild(command, args, options) {
      const child = new EventEmitter()
      child.stderr = command === 'ssh' ? new PassThrough() : null
      child.pid = calls.length + 100
      child.finish = (code, signal = null) => {
        child.exitCode = code
        child.signalCode = signal
        child.stderr?.end()
        child.emit('exit', code, signal)
      }
      child.kills = []
      child.kill = signal => {
        child.kills.push(signal)
        queueMicrotask(() => child.finish(null, signal))
        return true
      }
      const call = { command, args, options, child }
      calls.push(call)
      started.emit(command, call)
      return child
    },
  }
  t.after(() => {
    assert.equal(signals.listenerCount('SIGINT'), 0)
    assert.equal(signals.listenerCount('SIGTERM'), 0)
  })
  return { config, options, calls, started, signals, electron, fakeNpm }
}

function matchingBuild({ config, options }) {
  const main = join(options.root, 'dist', 'main')
  const renderer = join(options.root, 'dist', 'renderer')
  mkdirSync(main, { recursive: true })
  mkdirSync(renderer, { recursive: true })
  writeFileSync(join(main, 'main.js'), '')
  writeFileSync(join(renderer, 'index.html'), '')
  writeFileSync(join(main, 'ear-cloud.json'), JSON.stringify({
    origin: 'https://127.0.0.1:' + config.apiPort,
    ingestOrigin: 'https://127.0.0.1:' + config.ingestPort,
  }))
}

for (const [portKey, host] of [['apiPort', '127.0.0.1'], ['ingestPort', '0.0.0.0']]) {
  test('rejects an occupied ' + portKey + ' before building or spawning', { timeout: 3000 }, async t => {
    const { config, options, calls } = await launchFixture(t)
    const busy = await bind(config[portKey], host)
    t.after(() => close(busy))
    await assert.rejects(launch(config, options), error => {
      assert.equal(error.cause?.code, 'EADDRINUSE')
      assert.ok(error.message.includes('127.0.0.1:' + config[portKey]))
      assert.match(error.message, /choose a different local port/)
      return true
    })
    assert.deepEqual(calls, [])
    assert.equal(busy.listening, true)
  })
}

test('cold start builds, waits for its SSH child, then cleans up on Electron exit', { timeout: 3000 }, async t => {
  const { config, options, calls, started, electron, fakeNpm } = await launchFixture(t)
  config.userDataDir = join(options.root, 'test profile')
  const building = once(started, process.execPath)
  const tunneling = once(started, 'ssh')
  const opening = once(started, electron)
  const result = launch(config, options)
  const [build] = await building
  assert.deepEqual(build.args, [fakeNpm, 'run', 'build'])
  assert.equal(build.options.cwd, options.root)
  assert.equal(build.options.env.EAR_DESKTOP_API_URL, 'https://127.0.0.1:' + config.apiPort)
  assert.equal(build.options.env.EAR_DESKTOP_INGEST_URL, 'https://127.0.0.1:' + config.ingestPort)
  build.child.finish(0)
  const [ssh] = await tunneling
  assert.ok(ssh.args.includes('127.0.0.1:' + config.apiPort + ':127.0.0.1:443'))
  assert.ok(ssh.args.includes('127.0.0.1:' + config.ingestPort + ':127.0.0.1:444'))
  ssh.child.stderr.write('debug1: Entering interactive session.\n')
  ssh.child.stderr.write('debug1: clientloop.c:client_loop():123 (pid=999): Entering interactive session.\n')
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 2)
  ssh.child.stderr.write('debug1: clientloop.c:client_loop():123 (bin=ssh.exe, pid=' + ssh.child.pid + '): Entering ')
  ssh.child.stderr.write('interactive session.\r\n')
  const [desktop] = await opening
  assert.deepEqual(desktop.args, ['.', '--user-data-dir=' + config.userDataDir])
  assert.equal(desktop.options.env.ELECTRON_RUN_AS_NODE, undefined)
  assert.equal(desktop.options.env.NO_PROXY, '127.0.0.1,localhost')
  assert.equal(desktop.options.env.no_proxy, desktop.options.env.NO_PROXY)
  desktop.child.finish(7)
  assert.equal(await result, 7)
  assert.deepEqual(ssh.child.kills, ['SIGTERM'])
  assert.equal(ssh.child.signalCode, 'SIGTERM')
  assert.deepEqual(desktop.child.kills, [])
  assert.deepEqual(build.child.kills, [])
})

test('rejects a port claimed during the build without starting SSH', { timeout: 3000 }, async t => {
  const { config, options, calls, started } = await launchFixture(t)
  const building = once(started, process.execPath)
  const result = launch(config, options)
  const [build] = await building
  const busy = await bind(config.ingestPort)
  t.after(() => close(busy))
  build.child.finish(0)
  await assert.rejects(result, /is already in use/)
  assert.deepEqual(calls.map(call => call.command), [process.execPath])
})

for (const failure of ['spawn', 'exit']) {
  test('SSH ' + failure + ' before readiness never starts Electron', { timeout: 3000 }, async t => {
    const fixture = await launchFixture(t)
    const { config, options, calls, started } = fixture
    matchingBuild(fixture)
    const tunneling = once(started, 'ssh')
    const result = launch(config, options)
    const [ssh] = await tunneling
    if (failure === 'spawn') {
      ssh.child.pid = undefined
      ssh.child.emit('error', new Error('missing ssh test binary'))
      await assert.rejects(result, /missing ssh test binary/)
    } else {
      ssh.child.finish(255)
      await assert.rejects(result, /SSH tunnel stopped \(exit code 255\)/)
    }
    assert.deepEqual(calls.map(call => call.command), ['ssh'])
    assert.deepEqual(ssh.child.kills, [])
  })
}

test('listeners that appear after preflight cannot satisfy SSH readiness', { timeout: 3000 }, async t => {
  const fixture = await launchFixture(t)
  const { config, options, calls, started } = fixture
  matchingBuild(fixture)
  options.forwardTimeoutMs = 100
  const tunneling = once(started, 'ssh')
  const result = launch(config, options)
  const [ssh] = await tunneling
  const busy = await Promise.all([bind(config.apiPort), bind(config.ingestPort)])
  t.after(() => Promise.all(busy.map(close)))
  await assert.rejects(result, /Timed out waiting for SSH forwards/)
  assert.deepEqual(calls.map(call => call.command), ['ssh'])
  assert.deepEqual(ssh.child.kills, ['SIGTERM'])
  assert.ok(busy.every(server => server.listening))
})

for (const reason of ['SSH exit', 'SIGTERM', 'Electron spawn failure']) {
  test('cleans up after ' + reason + ' once SSH is ready', { timeout: 3000 }, async t => {
    const fixture = await launchFixture(t)
    const { config, options, started, signals, electron } = fixture
    matchingBuild(fixture)
    const tunneling = once(started, 'ssh')
    const opening = once(started, electron)
    const result = launch(config, options)
    const [ssh] = await tunneling
    ssh.child.stderr.write('debug1: clientloop.c:client_loop():123 (pid=' + ssh.child.pid + '): Entering interactive session.\n')
    const [desktop] = await opening
    if (reason === 'SSH exit') {
      ssh.child.finish(255)
      await assert.rejects(result, /SSH tunnel stopped/)
      assert.deepEqual(ssh.child.kills, [])
      assert.deepEqual(desktop.child.kills, ['SIGTERM'])
    } else if (reason === 'SIGTERM') {
      signals.emit('SIGTERM')
      assert.equal(await result, 143)
      assert.deepEqual(ssh.child.kills, ['SIGTERM'])
      assert.deepEqual(desktop.child.kills, ['SIGTERM'])
    } else {
      desktop.child.pid = undefined
      desktop.child.emit('error', new Error('missing Electron test binary'))
      await assert.rejects(result, /missing Electron test binary/)
      assert.deepEqual(ssh.child.kills, ['SIGTERM'])
      assert.equal(ssh.child.signalCode, 'SIGTERM')
      assert.deepEqual(desktop.child.kills, [])
    }
  })
}

test('interrupting the build waits for the child and escalates if it ignores SIGTERM', { timeout: 3000 }, async t => {
  const { config, options, calls, started, signals } = await launchFixture(t)
  const building = once(started, process.execPath)
  const result = launch(config, options)
  const [build] = await building
  const kill = build.child.kill
  build.child.kill = signal => {
    if (signal === 'SIGKILL') return kill(signal)
    build.child.kills.push(signal)
    return true
  }
  signals.emit('SIGINT')
  assert.equal(await result, 130)
  assert.deepEqual(calls.map(call => call.command), [process.execPath])
  assert.deepEqual(build.child.kills, ['SIGTERM', 'SIGKILL'])
  assert.equal(build.child.signalCode, 'SIGKILL')
})
