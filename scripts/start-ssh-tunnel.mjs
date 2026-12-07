import { spawn } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'
import { createConnection, createServer, isIP } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repoRoot = fileURLToPath(new URL('../', import.meta.url))
const loopback = '127.0.0.1'

const options = new Map([
  ['--config', ['configPath', 'EAR_DESKTOP_SSH_CONFIG_JSON']],
  ['--host', ['host', 'EAR_DESKTOP_SSH_HOST']],
  ['--ssh-config', ['sshConfig', 'EAR_DESKTOP_SSH_CONFIG']],
  ['--bind-address', ['bindAddress', 'EAR_DESKTOP_SSH_BIND_ADDRESS']],
  ['--api-port', ['apiPort', 'EAR_DESKTOP_API_PORT']],
  ['--remote-api-port', ['remoteApiPort', 'EAR_DESKTOP_REMOTE_API_PORT']],
  ['--ingest-port', ['ingestPort', 'EAR_DESKTOP_INGEST_PORT']],
  ['--remote-ingest-port', ['remoteIngestPort', 'EAR_DESKTOP_REMOTE_INGEST_PORT']],
  ['--ca-cert', ['caCert', 'EAR_DESKTOP_CA_CERT']],
  ['--user-data-dir', ['userDataDir', 'EAR_DESKTOP_USER_DATA_DIR']],
  ['--ffmpeg-path', ['ffmpegPath', 'EAR_DESKTOP_FFMPEG_PATH']],
  ['--skip-build', ['skipBuild']],
])
const configKeys = new Set(
  [...options.values()].map(([key]) => key).filter(key => key !== 'configPath'),
)

function resolvePath(value, base, key) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error(`${key} must be a non-empty path`)
  }
  return resolve(base, value)
}

function readConfig(configPath) {
  let config
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (error) {
    throw new Error(`Cannot read JSON config ${configPath}: ${error.message}`, { cause: error })
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('SSH JSON config must be an object')
  }
  for (const key of Object.keys(config)) {
    if (!configKeys.has(key)) throw new Error(`Unknown JSON config key: ${key}`)
  }
  if (Object.hasOwn(config, 'skipBuild') && typeof config.skipBuild !== 'boolean') {
    throw new Error('skipBuild must be a boolean')
  }
  return config
}

function parsePort(value, key, required = false) {
  if (value === undefined && !required) return undefined
  const port = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${key} must be an integer from 1 to 65535`)
  }
  return port
}

export function parseLaunchConfig(argv, env, cwd) {
  const cli = new Map()
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    const option = options.get(flag)
    if (!option) throw new Error(`Unknown CLI flag: ${flag}`)
    const [key] = option
    if (cli.has(key)) throw new Error(`Duplicate CLI flag: ${flag}`)
    if (key === 'skipBuild') {
      cli.set(key, true)
      continue
    }
    const value = argv[++i]
    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${flag}`)
    }
    cli.set(key, value)
  }

  const configValue = cli.get('configPath') ?? env.EAR_DESKTOP_SSH_CONFIG_JSON
  const configPath = configValue === undefined
    ? undefined
    : resolvePath(configValue, cwd, 'configPath')
  const json = configPath === undefined ? {} : readConfig(configPath)
  const jsonDir = configPath === undefined ? cwd : dirname(configPath)

  const sources = new Map(
    [...options.values()].map(([key, envKey]) => [key, envKey]),
  )
  const select = key => {
    if (cli.has(key)) return { value: cli.get(key), base: cwd }
    if (Object.hasOwn(json, key)) return { value: json[key], base: jsonDir }
    const envKey = sources.get(key)
    return { value: envKey === undefined ? undefined : env[envKey], base: cwd }
  }
  const valueOf = key => select(key).value
  const pathOf = (key, mustBeFile = false) => {
    const { value, base } = select(key)
    if (value === undefined) return undefined
    const path = resolvePath(value, base, key)
    if (mustBeFile && !statSync(path, { throwIfNoEntry: false })?.isFile()) {
      throw new Error(`${key} must point to an existing file: ${path}`)
    }
    return path
  }

  const host = valueOf('host')
  if (typeof host !== 'string' || !/^[A-Za-z0-9._@-]{1,253}$/.test(host) || host.startsWith('-')) {
    throw new Error('host is required and must be a safe SSH destination')
  }

  const bindAddress = valueOf('bindAddress')
  if (bindAddress !== undefined && (typeof bindAddress !== 'string' || isIP(bindAddress) === 0)) {
    throw new Error('bindAddress must be an IP address')
  }

  const apiPort = parsePort(valueOf('apiPort'), 'apiPort', true)
  const remoteApiPort = parsePort(valueOf('remoteApiPort'), 'remoteApiPort') ?? apiPort
  const ingestPort = parsePort(valueOf('ingestPort'), 'ingestPort')
  const explicitRemoteIngest = parsePort(valueOf('remoteIngestPort'), 'remoteIngestPort')
  if (ingestPort === apiPort) throw new Error('ingestPort must differ from apiPort')
  if (explicitRemoteIngest !== undefined && ingestPort === undefined) {
    throw new Error('remoteIngestPort requires ingestPort')
  }

  return {
    host,
    sshConfig: pathOf('sshConfig', true),
    bindAddress,
    apiPort,
    remoteApiPort,
    ingestPort,
    remoteIngestPort: explicitRemoteIngest ?? ingestPort,
    caCert: pathOf('caCert', true),
    userDataDir: pathOf('userDataDir'),
    ffmpegPath: pathOf('ffmpegPath', true),
    skipBuild: valueOf('skipBuild') === true,
  }
}

export function buildSshArgs({ host, bindAddress, sshConfig }, forwards) {
  return [
    '-N', '-T', '-S', 'none',
    '-o', 'LogLevel=ERROR',
    '-o', 'LogVerbose=*clientloop.c:client_loop():*',
    '-o', 'ForkAfterAuthentication=no',
    '-o', 'PermitLocalCommand=no',
    '-o', 'BatchMode=yes',
    '-o', 'ExitOnForwardFailure=yes',
    '-o', 'ServerAliveInterval=20',
    '-o', 'ServerAliveCountMax=3',
    ...(bindAddress ? ['-o', `BindAddress=${bindAddress}`] : []),
    ...(sshConfig ? ['-F', sshConfig] : []),
    ...forwards.flatMap(({ localPort, remotePort }) => [
      '-L', `${loopback}:${localPort}:${loopback}:${remotePort}`,
    ]),
    host,
  ]
}

export function needsBuild(distDir, expectedCloudConfig) {
  const mainDir = join(distDir, 'main')
  try {
    if (!statSync(join(mainDir, 'main.js')).isFile()) return true
    if (!statSync(join(distDir, 'renderer', 'index.html')).isFile()) return true
    const actual = JSON.parse(readFileSync(join(mainDir, 'ear-cloud.json'), 'utf8'))
    return actual === null
      || typeof actual !== 'object'
      || Array.isArray(actual)
      || Object.keys(actual).length !== 2
      || !Object.hasOwn(actual, 'origin')
      || !Object.hasOwn(actual, 'ingestOrigin')
      || actual.origin !== expectedCloudConfig.origin
      || actual.ingestOrigin !== expectedCloudConfig.ingestOrigin
  } catch {
    return true
  }
}

function rejectListeningPort(port) {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ host: loopback, port })
    socket.once('connect', () => {
      socket.destroy()
      reject(Object.assign(new Error('A TCP listener accepted the connection'), { code: 'EADDRINUSE' }))
    })
    socket.once('error', error => {
      socket.destroy()
      if (error.code === 'ECONNREFUSED') resolve()
      else reject(error)
    })
    socket.setTimeout(500, () => {
      socket.destroy()
      reject(new Error('TCP probe timed out'))
    })
  })
}

async function assertPortsAvailable(forwards) {
  for (const { localPort } of forwards) {
    const server = createServer(socket => socket.destroy())
    try {
      // Windows can allow a specific address bind alongside a wildcard listener.
      // Check for listeners first, then bind to catch other unavailable ports.
      await rejectListeningPort(localPort)
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen({ host: loopback, port: localPort, exclusive: true }, resolve)
      })
      await new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
      })
    } catch (error) {
      const reason = error.code === 'EADDRINUSE' ? 'is already in use' : 'could not be checked'
      throw new Error(
        `Local port ${loopback}:${localPort} ${reason}; choose a different local port.`,
        { cause: error },
      )
    }
  }
}

function startChild(spawnChild, command, args, options, children) {
  const child = spawnChild(command, args, { stdio: 'inherit', ...options })
  const done = new Promise(resolve => {
    child.on('error', error => {
      // A failed spawn has no process to clean up. Errors from kill() do
      // not mean a running process has stopped; continue waiting for exit.
      if (child.pid === undefined) resolve({ error })
    })
    child.once('exit', (code, signal) => resolve({ code, signal }))
  }).then(result => {
    children.delete(child)
    return result
  })
  children.set(child, done)
  return { child, done }
}

function exitDescription({ code, signal }) {
  return signal ? `signal ${signal}` : `exit code ${code}`
}

async function withDeadline(promise, ms, onTimeout) {
  let timer
  try {
    return await Promise.race([
      promise,
      new Promise(resolve => { timer = setTimeout(() => resolve(onTimeout), ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function stopChildren(children, timeoutMs) {
  await Promise.all([...children].map(async ([child, done]) => {
    if (child.pid === undefined || child.exitCode != null || child.signalCode != null) return
    child.kill('SIGTERM')
    if (await withDeadline(done, timeoutMs, null)) return
    child.kill('SIGKILL')
    if (!await withDeadline(done, timeoutMs, null)) {
      throw new Error('A launcher child process did not stop after SIGKILL')
    }
  }))
}

function watchSshReadiness(child) {
  const lines = createInterface({ input: child.stderr, crlfDelay: Infinity })
  const ready = new Promise(resolve => {
    lines.on('line', line => {
      // OpenSSH enters the client loop after setting up local forwards.
      // ExitOnForwardFailure makes a failed bind fatal before this point.
      // ERROR suppresses server banners; LogVerbose enables this tagged
      // client message without printing the general SSH debug transcript.
      const clientLog = /^(?:debug[123]: )?(?:.*[\\/])?clientloop\.c:client_loop\(\):\d+(?: \((?:bin=.*?, )?pid=(\d+)\))?: (.*)$/
      const match = clientLog.exec(line)
      if (match?.[2] === 'Entering interactive session.'
          && (match[1] === undefined || Number(match[1]) === child.pid)) resolve()
      if (!match && !/^debug[123]:/.test(line)) console.error(line)
    })
  })
  return { ready, close: () => lines.close() }
}

function buildApp(start, env) {
  if (env.npm_execpath) {
    return start(process.execPath, [env.npm_execpath, 'run', 'build'])
  }
  if (process.platform === 'win32') {
    // npm.cmd needs a shell. The command is fixed; no config is interpolated.
    return start('npm run build', [], { shell: true })
  }
  return start('npm', ['run', 'build'])
}

export async function launch(config, {
  env: parentEnv = process.env,
  root = repoRoot,
  spawnChild = spawn,
  signals = process,
  getElectronPath = async () => (await import('electron')).default,
  forwardTimeoutMs = 10_000,
  stopTimeoutMs = 2_000,
} = {}) {
  const origin = `https://${loopback}:${config.apiPort}`
  const ingestOrigin = config.ingestPort === undefined
    ? null
    : `https://${loopback}:${config.ingestPort}`
  const forwards = [{ localPort: config.apiPort, remotePort: config.remoteApiPort }]
  if (config.ingestPort !== undefined) {
    forwards.push({ localPort: config.ingestPort, remotePort: config.remoteIngestPort })
  }

  const env = {
    ...parentEnv,
    EAR_DESKTOP_API_URL: origin,
    EAR_DESKTOP_INGEST_URL: ingestOrigin ?? '',
  }
  delete env.ELECTRON_RUN_AS_NODE
  if (config.caCert !== undefined) env.NODE_EXTRA_CA_CERTS = config.caCert
  if (config.ffmpegPath !== undefined) env.EAR_DESKTOP_FFMPEG_PATH = config.ffmpegPath

  const children = new Map()
  const start = (command, args, options) => startChild(
    spawnChild, command, args, { cwd: root, env, ...options }, children,
  )
  const shutdown = new AbortController()
  const { signal } = shutdown
  let interrupted = 0
  const onInterrupt = code => {
    interrupted ||= code
    shutdown.abort()
  }
  const onSigint = () => onInterrupt(130)
  const onSigterm = () => onInterrupt(143)
  const cancelled = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }))
  const wait = async (...promises) => {
    const result = await Promise.race([cancelled, ...promises])
    signal.throwIfAborted()
    return result
  }
  signals.on('SIGINT', onSigint)
  signals.on('SIGTERM', onSigterm)

  let readiness
  try {
    await assertPortsAvailable(forwards)
    signal.throwIfAborted()
    if (!config.skipBuild || needsBuild(join(root, 'dist'), { origin, ingestOrigin })) {
      const result = await wait(buildApp(start, env).done)
      if (result.error) throw result.error
      if (result.code !== 0) throw new Error(`npm run build failed (${exitDescription(result)})`)
    }

    const electron = await wait(getElectronPath())
    // Recheck after a potentially long build. The SSH child's own readiness
    // message, not a TCP probe, covers the remaining bind race.
    await assertPortsAvailable(forwards)
    signal.throwIfAborted()
    const ssh = start('ssh', buildSshArgs(config, forwards), { stdio: ['ignore', 'inherit', 'pipe'] })
    readiness = watchSshReadiness(ssh.child)
    const sshExit = ssh.done.then(result => {
      if (result.error) throw result.error
      throw new Error(`SSH tunnel stopped (${exitDescription(result)})`)
    })
    const timedOut = Symbol('timeout')
    if (await withDeadline(wait(readiness.ready, sshExit), forwardTimeoutMs, timedOut) === timedOut) {
      throw new Error(`Timed out waiting for SSH forwards on ports ${forwards.map(f => f.localPort).join(', ')}`)
    }
    // Output can arrive in the same turn as process exit.
    if (ssh.child.exitCode != null || ssh.child.signalCode != null) await sshExit

    const args = ['.']
    if (config.userDataDir !== undefined) args.push(`--user-data-dir=${config.userDataDir}`)
    const proxyBypass = `${loopback},localhost`
    const electronDone = start(electron, args, {
      env: { ...env, NO_PROXY: proxyBypass, no_proxy: proxyBypass },
    }).done
    const result = await wait(electronDone, sshExit)
    if (result.error) throw result.error
    return result.code ?? 1
  } catch (error) {
    if (interrupted) return interrupted
    throw error
  } finally {
    try {
      await stopChildren(children, stopTimeoutMs)
    } finally {
      readiness?.close()
      signals.removeListener('SIGINT', onSigint)
      signals.removeListener('SIGTERM', onSigterm)
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await launch(parseLaunchConfig(process.argv.slice(2), process.env, process.cwd()))
  } catch (error) {
    console.error(`EAR SSH launcher: ${error.message}`)
    process.exitCode = 1
  }
}
