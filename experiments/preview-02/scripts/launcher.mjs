import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import process from 'node:process'
import { runs } from './paths.mjs'

// Never pass the invoking user's environment, Electron overrides, proxy variables
// or npm/GitHub credentials to the mock, its children or the window.
export function createRun() {
  const dir = mkdtempSync(join(runs, 'lab-'))
  const profile = join(dir, 'profile'),
    home = join(dir, 'home'),
    tmp = join(dir, 'tmp')
  for (const path of [profile, home, tmp]) mkdirSync(path, { mode: 0o700 })
  const env = {
    HOME: home,
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    LANG: 'en_US.UTF-8',
    PYTHONUTF8: '1',
    PYTHONNOUSERSITE: '1',
    PYTHONDONTWRITEBYTECODE: '1',
    PATH: process.env.PATH,
  }
  for (const name of [
    'SystemRoot',
    'WINDIR',
    'COMSPEC',
    'PATHEXT',
    'DISPLAY',
    'WAYLAND_DISPLAY',
    'XDG_RUNTIME_DIR',
  ])
    if (process.env[name]) env[name] = process.env[name]
  return {
    profile,
    env,
    cleanup() {
      const actual = realpathSync(dir)
      if (
        actual !== resolve(realpathSync(runs), basename(dir)) ||
        dirname(actual) !== realpathSync(runs) ||
        !/^lab-[a-zA-Z0-9]{6}$/.test(basename(actual))
      )
        throw Error('实验目录身份不符，已保留。')
      rmSync(actual, { recursive: true, maxRetries: 3, retryDelay: 150 })
    },
  }
}

export function parseListener(line) {
  const match =
    /^MOCK only: http:\/\/127\.0\.0\.1:(\d{1,5})\/api\/preview-02 \| Ctrl\+C to stop$/.exec(line)
  if (!match || Number(match[1]) < 1024 || Number(match[1]) > 65535 || match[1][0] === '0')
    throw Error('模拟服务没有提供预期的回环地址。')
  return Number(match[1])
}

export function start(executable, args, settings) {
  const child = spawn(executable, args, { stdio: ['ignore', 'inherit', 'inherit'], ...settings })
  const done = once(child, 'exit').then(
    ([code, signal]) => ({ code, signal }),
    (error) => ({ code: null, error }),
  )
  return {
    child,
    done,
    async stop() {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
        const timer = setTimeout(() => child.kill('SIGKILL'), 3000)
        try {
          await done
        } finally {
          clearTimeout(timer)
        }
      }
    },
  }
}

export async function listener(server) {
  const lines = createInterface({ input: server.child.stdout })
  let timer
  try {
    const [line] = await Promise.race([
      once(lines, 'line'),
      server.done.then(({ error }) => {
        throw error ?? Error('模拟服务提前退出')
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(Error('模拟服务启动超时')), 12000)
      }),
    ])
    return parseListener(line)
  } finally {
    clearTimeout(timer)
    lines.close()
    server.child.stdout.resume()
  }
}
