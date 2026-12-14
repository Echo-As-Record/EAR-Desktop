import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import electron from 'electron'
import { createSyntheticApi } from './synthetic-api.mjs'

const scratch = mkdtempSync(join(tmpdir(), 'ear-desktop-https-'))
const key = join(scratch, 'key.pem')
const cert = join(scratch, 'cert.pem')
const config = join(scratch, 'openssl.cnf')
let server

try {
  await writeFile(config, '[req]\ndistinguished_name = dn\n[dn]\n')
  execFileSync('openssl', [
    'req', '-config', config, '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1',
    '-keyout', key, '-out', cert,
  ], { windowsHide: true, stdio: 'pipe', timeout: 15_000 })
  server = createSyntheticApi({ key: await readFile(key), cert: await readFile(cert) })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const env = {
    ...process.env,
    EAR_DESKTOP_API_URL: 'https://127.0.0.1:' + server.address().port,
    EAR_DESKTOP_INGEST_URL: '',
    NODE_EXTRA_CA_CERTS: cert,
  }
  const check = process.argv.includes('--check')
  const test = join(scratch, 'scripts', 'windows-https.test.mjs')
  // Keep both the build and the synthetic address outside the regular app.
  await writeFile(join(scratch, 'package.json'), JSON.stringify({
    name: 'ear-https-preview', type: 'module', main: 'dist/main/main.js',
  }))
  execFileSync(process.execPath, [join(import.meta.dirname, '../node_modules/typescript/bin/tsc'),
    '-p', 'tsconfig.main.json', '--outDir', join(scratch, 'dist')], { env, stdio: 'inherit' })
  if (check) {
    await mkdir(join(scratch, 'scripts'))
    for (const file of ['windows-https.test.mjs', 'synthetic-api.mjs']) {
      await copyFile(join(import.meta.dirname, file), join(scratch, 'scripts', file))
    }
  } else {
    execFileSync(process.execPath, [join(import.meta.dirname, '../node_modules/vite/bin/vite.js'),
      'build', '--outDir', join(scratch, 'dist', 'renderer')], { env, stdio: 'inherit' })
    await writeFile(join(scratch, 'dist/main/ear-cloud.json'), JSON.stringify({ origin: env.EAR_DESKTOP_API_URL }))
  }
  const executable = check ? process.execPath : electron
  const args = check ? ['--test', test]
    : [scratch, '--user-data-dir=' + join(scratch, 'profile')]
  const child = spawn(executable, args, {
    env, stdio: 'inherit',
  })
  const stop = () => child.kill()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  try {
    process.exitCode = await new Promise((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', code => resolve(code ?? 1))
    })
  } finally {
    process.removeListener('SIGINT', stop)
    process.removeListener('SIGTERM', stop)
  }
} finally {
  server?.close()
  // scratch is the unique directory created by mkdtempSync above.
  await rm(scratch, { recursive: true, force: true, maxRetries: 5 })
}
