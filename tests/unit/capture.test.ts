import { expect, it, vi } from 'vitest'
import { fileImport } from '../../src/collectors/file-import'
import { microphone } from '../../src/collectors/microphone'
import { CaptureHost } from '../../src/modules/capture'
import type { CollectorSettings } from '../../src/contracts/desktop'
import type { AudioArtifact } from '../../src/contracts/capture'

function setup() {
  const submit = vi
    .fn<(owner: unknown, artifact: AudioArtifact) => Promise<void>>()
    .mockResolvedValue(undefined)
  const stop = vi.fn(async () => {})
  const inspect = vi.fn(async () => ({ fileName: 'sample.m4a', durationMs: 100, size: 40 }))
  let serial = 0
  let prefs: CollectorSettings = {
    'file-import': { enabled: true },
    microphone: { enabled: true, segmentMinutes: 15 },
  }
  const form = { note: '', startedAt: '2026-12-17T14:00:00Z', timezone: null, voiceRecorder: false }
  const host = new CaptureHost(
    { submit },
    {
      'file-import': fileImport(inspect),
      microphone: microphone((taskId, minutes, publish) => ({
        write: async () => {
          expect(minutes).toBe(15)
          await publish({
            collectorId: 'microphone',
            taskId,
            segment: 1,
            path: 'synthetic.wav',
            durationMs: 100,
            form,
          })
        },
        stop,
      })),
    },
    () => String(++serial),
    {
      read: () => prefs,
      save: (v) => {
        prefs = v
      },
    },
  )
  return { host, submit, inspect, stop, form }
}

it('同一宿主注册两种采集模式，交付给相同存储且保留开始时的账号', async () => {
  const { host, submit, form } = setup()
  expect(host.state.modules.map((m) => m.mode)).toEqual(['once', 'continuous'])
  await host.select('local', 'sample.m4a')
  await host.save('local', form)
  const owner = { instanceId: 'test', userId: 1 }
  const task = host.begin(owner)
  owner.userId = 2
  await host.write(task, new Int16Array(1600))
  await host.stop(task)
  expect(submit).toHaveBeenNthCalledWith(
    1,
    'local',
    expect.objectContaining({ taskId: '1', collectorId: 'file-import' }),
  )
  expect(submit).toHaveBeenNthCalledWith(
    2,
    { instanceId: 'test', userId: 1 },
    expect.objectContaining({ taskId: '2', collectorId: 'microphone' }),
  )
})

it('停用、伪造任务、重复启动、并发关闭及错误采样都不能绕过宿主', async () => {
  const { host, submit, stop, inspect } = setup()
  expect(() => host.configure({ microphone: { enabled: true, segmentMinutes: 42 } })).toThrow()
  host.configure({
    'file-import': { enabled: false },
    microphone: { enabled: false, segmentMinutes: 5 },
  })
  expect(() => host.begin('local')).toThrow()
  await expect(host.select('local', 'sample.m4a')).rejects.toThrow()
  expect(inspect).not.toHaveBeenCalled()
  host.configure({
    'file-import': { enabled: true },
    microphone: { enabled: true, segmentMinutes: 15 },
  })
  const task = host.begin('local')
  expect(() => host.begin('local')).toThrow()
  expect(() => host.configure(host.state.settings)).toThrow()
  await expect(host.write('other', new Int16Array(1))).rejects.toThrow()
  await expect(host.stop('other')).rejects.toThrow()
  for (const data of [new Int16Array(0), new Int16Array(16001), new Float32Array(12), {}])
    await expect(host.write(task, data)).rejects.toThrow()
  await Promise.all([host.stop(task), host.shutdown()])
  expect(stop).toHaveBeenCalledOnce()
  expect(host.recording).toBe(false)
  await expect(host.write(task, new Int16Array(10))).rejects.toThrow()
  expect(submit).not.toHaveBeenCalled()
})
