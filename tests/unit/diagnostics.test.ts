import { DatabaseSync } from 'node:sqlite'
import { expect, it } from 'vitest'
import { Diagnostics } from '../../src/infrastructure/diagnostics'
import { ApiError, InstanceMismatch } from '../../src/infrastructure/http'
import { CopyError } from '../../src/infrastructure/storage'
import { SessionError } from '../../src/modules/identity'
import { publicFailure } from '../../src/shell/main/errors'

it('非预期异常不向界面传递底层文案、路径或栈', () => {
  const secret = 'synthetic-private-file.m4a'
  const error = publicFailure(new Error(secret))
  expect(error.code).toBe('internal')
  expect(JSON.stringify(error)).not.toContain(secret)
  expect(publicFailure(new InstanceMismatch('测试')).code).toBe('instance-mismatch')
  expect(publicFailure(new SessionError('测试')).code).toBe('session')
  expect(publicFailure(new ApiError('测试', true)).code).toBe('session')
  expect(publicFailure(new CopyError('storage-full')).code).toBe('storage-full')
})

it('诊断只持久化有限的枚举和时间，过期、超量及非法输入不保留', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(
    'CREATE TABLE diagnostics(sequence INTEGER PRIMARY KEY,at_ms INTEGER,operation TEXT,code TEXT)',
  )
  const log = new Diagnostics(db)
  try {
    log.record('login', 'invalid-credentials')
    log.record('synthetic-private-file.m4a', 'internal')
    log.record('login', 'unsafe-text' as 'internal')
    expect(db.prepare('SELECT operation,code FROM diagnostics').all()).toEqual([
      { operation: 'login', code: 'invalid-credentials' },
    ])
    db.exec('UPDATE diagnostics SET at_ms=0')
    log.record('upload', 'timeout')
    expect(db.prepare('SELECT code FROM diagnostics').all()).toEqual([{ code: 'timeout' }])
    for (let n = 0; n < 260; n++) log.record('audit', 'storage-io')
    expect(db.prepare('SELECT count(*) AS n FROM diagnostics').get()?.n).toBe(250)
  } finally {
    db.close()
  }
  expect(() => log.record('upload', 'network')).not.toThrow()
})
