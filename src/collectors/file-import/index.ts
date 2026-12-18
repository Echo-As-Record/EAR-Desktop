import type { FileCollector } from '../../contracts/capture'

export function fileImport(inspect: FileCollector['inspect']): FileCollector {
  return {
    manifest: {
      id: 'file-import',
      name: '文件导入',
      mode: 'once',
      permission: 'file-picker',
      output: 'audio',
    },
    inspect,
    artifact: (file, path, form, taskId) => ({
      path,
      durationMs: file.durationMs,
      form,
      collectorId: 'file-import',
      taskId,
      segment: 1,
    }),
  }
}
