import process from 'node:process'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { prepare, root, upstream } from './paths.mjs'
import { verify } from './upstream.mjs'
import { createRun, start, listener } from './launcher.mjs'
import { connect } from '../host/client.mjs'

const mode = process.argv[2]
if (!['open', 'ui', 'node', 'upstream'].includes(mode) || process.argv.length !== 3)
  throw Error('请选择 open、ui、node 或 upstream。')
prepare()
verify()
const run = createRun()
const python = process.env.PREVIEW_PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
let server,
  runner,
  closing = false
const interrupt = () => {
  closing = true
  process.exitCode = 1
  void runner?.stop()
  void server?.stop()
}
process.once('SIGINT', interrupt)
process.once('SIGTERM', interrupt)

async function execute(exe, args, env = run.env) {
  if (closing) throw Error('实验已中止')
  runner = start(exe, args, { env, cwd: root })
  const end = await (server
    ? Promise.race([
        runner.done,
        server.done.then(() => {
          throw Error('模拟服务意外退出')
        }),
      ])
    : runner.done)
  if (end.error) throw end.error
  if (end.code !== 0) throw Error(`子进程未通过：${end.signal ?? end.code}`)
}

try {
  const probe = spawnSync(
    python,
    ['-I', '-B', '-S', '-c', 'import sys;sys.exit(sys.version_info < (3,11))'],
    { env: run.env, timeout: 5000 },
  )
  if (probe.status !== 0) throw Error('需要 Python 3.11+，可用 PREVIEW_PYTHON 指定解释器路径。')
  const entry = join(upstream, 'preview.py')
  if (mode === 'upstream') {
    for (const command of ['ui-check', 'ui-demo', 'check'])
      await execute(python, ['-B', '-S', entry, command])
    await execute(python, ['-I', '-B', '-S', 'tests/vectors.py'])
  } else {
    // Electron resolves/downloads its binary on first use. Do that before
    // starting the mock and before isolating HOME, for both window modes.
    const electron = mode === 'node' ? null : (await import('electron')).default
    server = start(python, ['-B', '-S', entry, 'serve', '--port', '0'], {
      cwd: upstream,
      env: run.env,
      stdio: ['ignore', 'pipe', 'inherit'],
    })
    const port = await listener(server)
    const { info } = await connect(port)
    if (!info.instance_id) throw Error('模拟实例身份缺失')
    console.log(`Preview 0.2 · 127.0.0.1:${port} · mock · 仅供合成测试`)
    const env = {
      ...run.env,
      LAB_PORT: String(port),
      LAB_HOME: run.profile,
      LAB_INSTANCE: info.instance_id,
    }
    if (mode === 'open') {
      await execute(electron, ['--user-data-dir=' + run.profile, join(root, 'host/main.mjs')], env)
    } else await execute(process.execPath, [`tests/${mode}.mjs`, String(port), run.profile], env)
  }
} finally {
  await runner?.stop()
  await server?.stop()
  process.off('SIGINT', interrupt)
  process.off('SIGTERM', interrupt)
  run.cleanup()
}
